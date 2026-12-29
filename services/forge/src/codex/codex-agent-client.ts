import { createLogger } from "@forge/backend-infrastructure/logger";
import {
	agentReplySchema,
	agentPreviewFeedbackInputSchema,
	readFinalJson,
	type AgentReply,
	type AgentRequest,
	type AgentItem,
	type AgentSettings,
	type AgentOptions,
	type AgentTurnFailure,
	type AgentPreviewFeedback,
	type AgentPreviewFeedbackInput,
} from "@forge/contracts/agents";
import type { InferenceProvider } from "@forge/contracts/settings";
import type { TicketChatThread } from "@forge/contracts/tickets";
import { z } from "zod";

import type { CodexRequestExecution, ICodexAgentConnection } from "../accounts/codex-connection.ts";
import {
	CodexConnectionError,
	CodexRequestNotSent,
	CodexRequestTimeout,
	CodexRpcError,
} from "../accounts/codex-connection.ts";
import { AgentError, TurnDispatchRejected } from "../agents/errors.ts";
import type { ManagedRole } from "../agents/types.ts";
import type { BacklogMcpOptions } from "../backlog-mcp/types.ts";
import { modelRates } from "../cost/api-pricing.ts";
import type { UsageScope } from "../cost/types.ts";
import type { PrivateMcpOptions } from "../mcp/private-http-listener.ts";
import type { CatalogProvider } from "../model-providers/types.ts";
import { codexFailureCause, type IAgentRuntimeMetrics } from "./agent-runtime-metrics.ts";
import type { ICodexUsageTracker } from "./codex-usage-client.ts";
import type {
	AgentRuntimeMetadata,
	AgentRuntimeView,
	AgentTranscriptCursor,
	AgentTranscriptUpdates,
	ExecutionReconciliation,
	TurnContextSample,
} from "./types.ts";
/** Describes numbered screenshot regions as bounded text sent with the marked JPEG. */
const previewFeedbackText = (feedback: AgentPreviewFeedback): string =>
	[
		"Web preview screenshot:",
		...feedback.regions.map((region, index) =>
			feedback.regions.length === 1 ? `Red outline: ${region.note}` : `Red marker ${index + 1}: ${region.note}`,
		),
	].join("\n");
export type ReconciliationFailure =
	| "connection-unavailable"
	| "rpc-rejected"
	| "invalid-state"
	| "workspace-unavailable";
export interface ReconciliationOptions {
	owner?: string;
	unverifiedLegacy?: boolean;
	onActiveOwner?: (owner: string) => void;
	report?: (reason: ReconciliationFailure) => void;
}
/** Every forge_backlog tool mutates the board; a code-review thread must not reach any of them. */
const reviewDisabledTools = ["create_ticket", "update_ticket", "set_ticket_priority", "create_epic", "update_epic"];
/** Snapshot of one live successful turn, attached to client subscription events at receipt. */
export interface ChatCompletionSnapshot {
	turnId: string;
	/** Marked final answer for the turn, falling back to its terminal assistant message text. */
	answer?: string;
}

function displayTitle(value?: string | null): string | undefined {
	return (
		value
			?.replace(/[\p{Cc}\p{Bidi_Control}]+/gu, " ")
			.trim()
			.slice(0, 120)
			.trim() || undefined
	);
}

export type CodexThreadRole = ManagedRole | { role: "implementation"; threadId: string };
type ChatPreview = NonNullable<TicketChatThread["preview"]>;

function appendPreview(preview: ChatPreview, item: AgentItem) {
	if (item.role === "activity") return;
	const text = item.text.replace(/[\s\p{Cc}\p{Bidi_Control}]+/gu, " ").trim();
	if (text) {
		const excerpt = text.slice(0, text.length > 240 ? 239 : 240).replace(/[\uD800-\uDBFF]$/u, "");
		preview.push({ role: item.role, text: text.length > 240 ? `${excerpt}…` : excerpt });
	}
}

const historyItemPageSchema = z.object({
	data: z.array(z.object({ turnId: z.string(), item: z.unknown() })).max(20),
	nextCursor: z.string().nullable(),
});

export interface ICodexAgentClient {
	reconcile(
		id?: string,
		path?: string,
		provider?: InferenceProvider,
		projectId?: string,
		chatId?: string,
		execution?: ReconciliationOptions,
		role?: CodexThreadRole,
	): Promise<ExecutionReconciliation>;
	executionState?(owner?: string): "current" | "terminated" | "unknown";
	/** Uses persistent Codex history. Failures throw AgentError; requests are never replayed. */
	start(
		path: string,
		provider?: InferenceProvider,
		projectId?: string,
		chatId?: string,
		recordOwner?: CodexRequestExecution["recordOwner"],
		role?: CodexThreadRole,
	): Promise<string>;
	resume(
		id: string,
		path: string,
		provider?: InferenceProvider,
		projectId?: string,
		chatId?: string,
		role?: CodexThreadRole,
	): Promise<AgentRuntimeView>;
	/** Loads stored history without starting or subscribing to a runtime thread. Throws AgentError. */
	loadHistory(id: string): Promise<AgentRuntimeView>;
	readChatPreview?(id: string): Promise<ChatPreview>;
	read(id: string): AgentRuntimeView;
	/** Non-item runtime fields; never clones transcript items. Throws AgentError. */
	readMetadata?(id: string): AgentRuntimeMetadata;
	/** Latest item edits after a transcript cursor revision. Throws AgentError when unavailable or stale. */
	readUpdates?(id: string, after: AgentTranscriptCursor): AgentTranscriptUpdates;
	/** Binds a chat to its in-memory transcript generation for incremental reads. */
	transcriptCursor?(id: string): AgentTranscriptCursor | undefined;
	contextSample?(id: string, turnId: string): TurnContextSample | undefined;
	send(
		id: string,
		path: string,
		text: string,
		settings?: AgentSettings,
		usage?: UsageScope,
		recordOwner?: CodexRequestExecution["recordOwner"],
		feedback?: AgentPreviewFeedbackInput,
		role?: ManagedRole,
	): Promise<void>;
	options(path?: string, provider?: InferenceProvider): Promise<AgentOptions>;
	files(path: string, query: string): Promise<string[]>;
	interrupt(id: string, turnId: string, owner?: string): Promise<void>;
	steer(id: string, turnId: string, text: string, path?: string): Promise<void>;
	reply(id: string, input: AgentReply): void;
	subscribe(
		listener: (id: string, schedulingUpdate?: boolean, completion?: ChatCompletionSnapshot) => void,
	): () => void;
	/** Ref-counts protection for a settled or history-only view; returns an idempotent release. */
	holdThread?(id: string): () => void;
	/** Receives a normalized title for a chat thread whose view has been evicted. */
	onUnknownTitle?(handler: (id: string, title: string) => void): void;
}
const ollamaProviderId = "forge_ollama";
/** Maximum eligible settled or history-only views retained per client before LRU eviction. */
const settledViewBudget = 32;
const observedTools = new Set([
	"commandExecution",
	"fileChange",
	"mcpToolCall",
	"dynamicToolCall",
	"collabAgentToolCall",
	"webSearch",
	"imageView",
	"imageGeneration",
]);

export class CodexAgentClient implements ICodexAgentClient {
	private readonly contextSamples = new Map<string, Map<string, TurnContextSample>>();
	private readonly log = createLogger(CodexAgentClient.name);
	private readonly views = new Map<string, AgentRuntimeView>();
	/** Latest item edits per live transcript, bounded to the most recent 1,024. */
	private readonly journals = new Map<
		string,
		{ generation: number; revision: number; entries: { id: string; revision: number }[] }
	>();
	private transcriptGeneration = 0;
	/** Tags a live view with its chat so journaling only covers installed transcripts. */
	private readonly liveViews = new WeakMap<AgentRuntimeView, string>();
	private readonly pending = new Map<string, { threadId: string; turnId: string; rpcId: string | number }>();
	private readonly listeners = new Set<
		(id: string, schedulingUpdate?: boolean, completion?: ChatCompletionSnapshot) => void
	>();
	private readonly revisions = new Map<string, number>();
	private readonly resuming = new Set<string>();
	private readonly models = new Map<string, string>();
	private readonly ollamaThreads = new Set<string>();
	private readonly chatThreads = new Set<string>();
	private readonly creations = new Map<object, number>();
	private readonly settled = new Set<string>();
	/** Last turn whose terminal failure was a confirmed Codex usage-limit rejection, per thread. */
	private readonly quotaTurns = new Map<string, string>();
	private readonly releasedWorktrees = new Set<string>();
	private readonly runtimeRequests = new Map<string, Set<Promise<unknown>>>();
	private readonly eligible = new Map<string, true>();
	private readonly holds = new Map<string, number>();
	private readonly evictionPending = new Set<string>();
	private readonly threadPaths = new Map<string, string>();
	private unknownTitle?: (id: string, title: string) => void;
	private readonly initialEpoch: number;
	constructor(
		private readonly connection: ICodexAgentConnection,
		private readonly realpath: (path: string) => Promise<string>,
		private readonly generateId: () => string,
		private readonly usageTracker?: ICodexUsageTracker,
		private readonly typescriptMcp?: { command: string; bridge: string },
		private readonly backlogMcp?: (projectId: string) => BacklogMcpOptions | undefined,
		private readonly webPreviewMcp?: (chatId: string) => PrivateMcpOptions | undefined,
		private readonly ollamaModels?: (endpoint: string) => Promise<AgentOptions["models"]>,
		private readonly runtimeMetrics?: IAgentRuntimeMetrics,
		private readonly remoteTestsMcp?: (threadId: string) => PrivateMcpOptions | undefined,
	) {
		this.initialEpoch = connection.executionEpoch();
		connection.subscribe((method, params) => this.notification(method, params));
		connection.subscribeRequests((id, method, params) => this.serverRequest(id, method, params));
	}
	executionState(owner?: string) {
		return this.connection.executionState?.(owner) ?? "unknown";
	}
	async start(
		path: string,
		provider?: InferenceProvider,
		projectId?: string,
		chatId?: string,
		recordOwner?: CodexRequestExecution["recordOwner"],
		role?: CodexThreadRole,
	): Promise<string> {
		return this.guard(async () => {
			path = await this.realpath(path);
			await this.connection.initialize();
			const creation = {};
			this.creations.set(creation, this.connection.executionEpoch());
			const result = threadResponse.parse(
				await this.runtimeRequest(
					path,
					"thread/start",
					this.runtimeOptions(path, provider, projectId, chatId, role),
					recordOwner && { recordOwner },
				),
			);
			if (result.thread.cwd !== path) throw new Error("Codex workspace identity mismatch");
			this.rememberRouting(result, provider);
			this.creations.delete(creation);
			this.install(result.thread.id, this.hydrate(result.thread));
			this.threadPaths.set(result.thread.id, path);
			this.syncEligible(result.thread.id);
			return result.thread.id;
		}, projectId !== undefined);
	}
	/** Execution metadata is independent of item/history pagination. Never replays input. */
	async reconcile(
		id?: string,
		path?: string,
		provider?: InferenceProvider,
		projectId?: string,
		chatId?: string,
		execution?: ReconciliationOptions,
		role?: CodexThreadRole,
	): Promise<ExecutionReconciliation> {
		let owner = execution?.owner;
		const unavailable = (reason: ReconciliationFailure): ExecutionReconciliation => {
			execution?.report?.(reason);
			return { state: "unavailable" };
		};
		try {
			await this.connection.initialize(); // also awaits cleanup of a lost process
			if (!id)
				return {
					state:
						[...this.creations.values()].includes(this.connection.executionEpoch())
						|| (this.creations.size === 0 && this.connection.executionEpoch() === this.initialEpoch)
							? "unavailable"
							: "inactive",
				};
			if (!path) return { state: "unavailable" };
			try {
				path = await this.realpath(path);
			} catch {
				return unavailable("workspace-unavailable");
			}
			let thread: z.infer<typeof threadSchema>;
			try {
				const result = threadResponse.parse(
					await this.runtimeRequest(
						path,
						"thread/resume",
						{
							threadId: id,
							...this.runtimeOptions(path, provider, projectId, chatId, role),
							excludeTurns: true,
						},
						execution && {
							owner,
							recordOwner: async (id) => {
								owner = id;
							},
						},
					),
				);
				if (result.thread.id !== id || result.thread.cwd !== path)
					throw new Error("Codex workspace identity mismatch");
				this.rememberRouting(result, provider);
				this.threadPaths.set(id, path);
				thread = result.thread;
			} catch (error) {
				// Verified against 0.164.0: `thread not loaded` is NOT missing.
				if (
					error instanceof CodexRpcError
					&& error.code === -32600
					&& error.message === `no rollout found for thread id ${id}`
				) {
					if (execution?.unverifiedLegacy) return unavailable("rpc-rejected");
					this.settle(id);
					return { state: "missing" };
				}
				throw error;
			}
			const title = displayTitle(thread.name) ?? displayTitle(thread.preview);
			if (thread.status.type === "idle") {
				if (execution?.unverifiedLegacy) return unavailable("invalid-state");
				this.settle(id);
				if (title) this.views.get(id)!.displayTitle = title;
				return { state: "inactive" };
			}
			if (thread.status.type !== "active") return unavailable("invalid-state");
			const page = z.object({ data: z.array(turnSchema), nextCursor: z.string().nullable() }).parse(
				await this.connection.request(
					"thread/turns/list",
					{
						threadId: id,
						limit: 20,
						sortDirection: "desc",
						itemsView: "notLoaded",
					},
					owner ? { owner } : undefined,
				),
			);
			const turn = page.data.find((turn) => turn.status === "inProgress");
			if (!turn) return unavailable("invalid-state");
			if (owner) execution?.onActiveOwner?.(owner);
			this.settled.delete(id);
			const view = this.views.get(id) ?? this.hydrate(thread);
			if (title) view.displayTitle = title;
			view.status = view.requests.length ? "waiting" : "running";
			view.turnId = turn.id;
			delete view.turnFailure;
			this.install(id, view);
			this.syncEligible(id);
			return { state: "active", turnId: turn.id };
		} catch (err) {
			if (!execution?.report)
				this.log.warn(projectId === undefined ? { err } : {}, "Could not establish Codex execution state");
			return unavailable(
				err instanceof CodexRpcError
					? "rpc-rejected"
					: err instanceof CodexConnectionError
						? "connection-unavailable"
						: "invalid-state",
			);
		}
	}
	private settle(id: string): void {
		const view = this.views.get(id) ?? { status: "interrupted", items: [], requests: [], truncated: false };
		view.status = "interrupted";
		view.requests = [];
		delete view.plan;
		delete view.turnFailure;
		this.quotaTurns.delete(id);
		for (const [key, request] of this.pending) if (request.threadId === id) this.pending.delete(key);
		this.install(id, view);
		this.settled.add(id);
		this.syncEligible(id);
	}
	async resume(
		id: string,
		path: string,
		provider?: InferenceProvider,
		projectId?: string,
		chatId?: string,
		role?: CodexThreadRole,
	): Promise<AgentRuntimeView> {
		this.resuming.add(id);
		return this.guard(async () => {
			const revision = this.revisions.get(id);
			const previousTitle = this.views.get(id)?.displayTitle;
			const before = new Map(this.views.get(id)?.items.map((item) => [item.id, item]));
			if (!this.views.has(id))
				this.views.set(id, { status: "uncertain", items: [], requests: [], truncated: false });
			path = await this.realpath(path);
			await this.connection.initialize();
			const result = threadResponse.parse(
				await this.runtimeRequest(path, "thread/resume", {
					threadId: id,
					...this.runtimeOptions(path, provider, projectId, chatId, role),
					excludeTurns: true,
				}),
			);
			if (result.thread.id !== id || result.thread.cwd !== path)
				throw new Error("Codex workspace identity mismatch");
			this.rememberRouting(result, provider);
			const view = await this.history(result.thread);
			const live = this.views.get(id)!;
			view.displayTitle =
				live.displayTitle !== previousTitle
					? (live.displayTitle ?? view.displayTitle)
					: (view.displayTitle ?? live.displayTitle);
			if (this.settled.has(id)) {
				view.status = live.status;
				if (view.turnId !== live.turnId) delete view.finalAnswer;
				view.turnId = live.turnId;
				view.turnFailure = live.turnFailure;
				if (live.status !== "completed") delete view.plan;
			}
			view.requests = live.requests;
			view.contextWindow = live.contextWindow;
			if (this.revisions.get(id) !== revision) {
				view.status = live.status;
				if (view.turnId !== live.turnId) {
					delete view.plan;
					delete view.finalAnswer;
				}
				view.turnId = live.turnId;
				view.turnFailure = live.turnFailure;
				if (live.plan !== undefined) view.plan = live.plan;
				if (live.finalAnswer !== undefined) view.finalAnswer = live.finalAnswer;
				if (live.terminalItem?.turnId === live.turnId) view.terminalItem = live.terminalItem;
				view.truncated ||= live.truncated;
				for (const item of live.items) {
					const previous = before.get(item.id);
					if (previous?.text !== item.text || previous.finalAnswer !== item.finalAnswer) this.put(view, item);
				}
			}
			if (
				!this.settled.has(id)
				&& (["systemError", "notLoaded"].includes(result.thread.status.type) || view.status === "uncertain")
			) {
				view.status = "uncertain";
				view.requests = [];
				for (const [key, request] of this.pending) if (request.threadId === id) this.pending.delete(key);
			} else if (view.requests.length) view.status = "waiting";
			this.install(id, view);
			this.syncEligible(id);
			return this.read(id);
		}, projectId !== undefined).finally(() => this.resuming.delete(id));
	}
	async loadHistory(id: string): Promise<AgentRuntimeView> {
		return this.guard(async () => {
			const previousTitle = this.views.get(id)?.displayTitle;
			await this.connection.initialize();
			const thread = await this.readThread(id);
			const view = await this.history(thread);
			const liveTitle = this.views.get(id)?.displayTitle;
			view.displayTitle =
				liveTitle !== previousTitle ? (liveTitle ?? view.displayTitle) : (view.displayTitle ?? liveTitle);
			if (this.settled.has(id)) {
				const settled = this.views.get(id)!;
				view.status = settled.status;
				view.turnId = settled.turnId;
				view.turnFailure = settled.turnFailure;
				if (settled.status !== "completed") delete view.plan;
			}
			view.contextWindow = this.views.get(id)?.contextWindow;
			this.install(id, view);
			// A reopened settled history restores the stale-event fence until a new dispatch clears it.
			if (["completed", "failed", "interrupted"].includes(view.status)) this.settled.add(id);
			this.syncEligible(id);
			return this.read(id);
		});
	}
	private async readThread(id: string): Promise<z.infer<typeof threadSchema>> {
		const { thread } = threadResponse.parse(
			await this.connection.request("thread/read", { threadId: id, includeTurns: false }),
		);
		if (thread.id !== id) throw new Error("Codex thread identity mismatch");
		return thread;
	}
	/** Reads only recent conversation text and leaves the runtime transcript cache untouched. */
	async readChatPreview(id: string): Promise<ChatPreview> {
		const preview: ChatPreview = [];
		const live = this.views.get(id);
		if (live) {
			for (let index = live.items.length - 1; index >= 0 && preview.length < 3; index--)
				appendPreview(preview, live.items[index]!);
			return preview.reverse();
		}
		return this.guard(async () => {
			await this.connection.initialize();
			let cursor: string | undefined;
			for (let pages = 0; pages < 3; pages++) {
				const page = await this.historyItemPage(id, cursor);
				for (const entry of page.data) {
					const raw = z.object({ type: z.string() }).parse(entry.item);
					if (!["userMessage", "agentMessage", "plan"].includes(raw.type)) continue;
					const view: AgentRuntimeView = { status: "idle", items: [], requests: [], truncated: false };
					this.item(view, entry.item);
					appendPreview(preview, view.items[0]!);
					if (preview.length === 3) return preview.reverse();
				}
				if (page.nextCursor === null || page.nextCursor === cursor) break;
				cursor = page.nextCursor;
			}
			return preview.reverse();
		});
	}
	private async refreshChatTitle(id: string, view: AgentRuntimeView): Promise<void> {
		const previous = view.displayTitle;
		try {
			const thread = await this.readThread(id);
			const live = this.views.get(id);
			if (live?.displayTitle !== previous || !live) return;
			const title = displayTitle(thread.name) ?? displayTitle(thread.preview);
			if (!title || title === previous) return;
			live.displayTitle = title;
			this.notifyListeners(id);
		} catch (err) {
			this.log.debug({ err }, "Could not read Codex chat title");
		}
	}
	read(id: string): AgentRuntimeView {
		const view = this.views.get(id);
		if (!view) throw new AgentError("agent-unavailable");
		this.touchEligible(id);
		return structuredClone(view);
	}
	readMetadata(id: string): AgentRuntimeMetadata {
		const view = this.views.get(id);
		if (!view) throw new AgentError("agent-unavailable");
		return {
			status: view.status,
			...(view.turnId !== undefined && { turnId: view.turnId }),
			requests: structuredClone(view.requests),
			truncated: view.truncated,
			...(view.contextWindow !== undefined && { contextWindow: view.contextWindow }),
			...(view.turnFailure !== undefined && { turnFailure: view.turnFailure }),
			...(view.displayTitle !== undefined && { displayTitle: view.displayTitle }),
		};
	}
	transcriptCursor(id: string): AgentTranscriptCursor | undefined {
		const journal = this.journals.get(id);
		return journal ? { generation: journal.generation, revision: journal.revision } : undefined;
	}
	readUpdates(id: string, after: AgentTranscriptCursor): AgentTranscriptUpdates {
		const view = this.views.get(id);
		const journal = this.journals.get(id);
		if (!view || !journal) throw new AgentError("agent-unavailable");
		if (after.generation !== journal.generation || after.revision > journal.revision)
			throw new AgentError("agent-unavailable");
		const first = journal.entries[0]!;
		if (journal.entries.length && after.revision < first.revision - 1) throw new AgentError("agent-unavailable");
		// Entries carry strictly increasing revisions; find the first one after the cursor.
		let low = 0;
		let high = journal.entries.length;
		while (low < high) {
			const middle = (low + high) >> 1;
			if (journal.entries[middle]!.revision <= after.revision) low = middle + 1;
			else high = middle;
		}
		const touched = new Set<string>();
		for (let index = low; index < journal.entries.length; index++) touched.add(journal.entries[index]!.id);
		const positions = new Map<string, number>();
		for (let index = 0; index < view.items.length; index++)
			if (!positions.has(view.items[index]!.id)) positions.set(view.items[index]!.id, index);
		const removed: string[] = [];
		const upserts: { item: AgentItem; index: number }[] = [];
		for (const itemId of touched) {
			const index = positions.get(itemId);
			if (index === undefined) removed.push(itemId);
			else upserts.push({ item: structuredClone(view.items[index]!), index });
		}
		upserts.sort((left, right) => left.index - right.index);
		return { revision: journal.revision, removed, upserts };
	}
	/** Tags a live transcript view and starts a fresh journal generation when the transcript is replaced. */
	private install(id: string, view: AgentRuntimeView): void {
		if (this.views.get(id) !== view || this.liveViews.get(view) !== id) {
			this.liveViews.set(view, id);
			this.journals.set(id, { generation: ++this.transcriptGeneration, revision: 0, entries: [] });
		}
		this.views.set(id, view);
	}
	private recordEdit(view: AgentRuntimeView, itemId: string): void {
		const id = this.liveViews.get(view);
		if (id === undefined || this.views.get(id) !== view) return;
		const journal = this.journals.get(id);
		if (!journal) return;
		journal.entries.push({ id: itemId, revision: ++journal.revision });
		while (journal.entries.length > 1024) journal.entries.shift();
	}
	contextSample(id: string, turnId: string): TurnContextSample | undefined {
		const sample = this.contextSamples.get(id)?.get(turnId);
		return sample && { ...sample };
	}
	/** Ref-counts protection for one view; the final release rechecks eligibility or performs a marked eviction. */
	holdThread(id: string): () => void {
		let held = true;
		const release = () => {
			if (!held) return;
			held = false;
			const count = (this.holds.get(id) ?? 0) - 1;
			if (count > 0) {
				this.holds.set(id, count);
				return;
			}
			this.holds.delete(id);
			if (this.evictionPending.delete(id)) this.evictThread(id);
			else this.syncEligible(id);
		};
		this.holds.set(id, (this.holds.get(id) ?? 0) + 1);
		this.eligible.delete(id);
		return release;
	}
	onUnknownTitle(handler: (id: string, title: string) => void): void {
		this.unknownTitle = handler;
	}
	cacheStats(): { views: number; journals: number; eligible: number; protected: number } {
		return {
			views: this.views.size,
			journals: this.journals.size,
			eligible: this.eligible.size,
			protected: this.holds.size,
		};
	}
	/** Marks an eligible view as recently used so LRU pressure evicts the least recent first. */
	private touchEligible(id: string): void {
		if (!this.eligible.has(id)) return;
		this.eligible.delete(id);
		this.eligible.set(id, true);
	}
	/** Rechecks whether one view may stay in the bounded eligible set, evicting least-recent entries past the budget. */
	private syncEligible(id: string): void {
		const view = this.views.get(id);
		if (view && !this.holds.has(id) && ["completed", "failed", "interrupted", "idle"].includes(view.status)) {
			// Map insertion order is the LRU order; re-setting moves the entry to the most-recent end.
			this.eligible.delete(id);
			this.eligible.set(id, true);
			while (this.eligible.size > settledViewBudget) {
				const victim = this.eligible.keys().next().value!;
				this.eligible.delete(victim);
				this.evictThread(victim);
			}
		} else this.eligible.delete(id);
	}
	/** Evicts a released checkout's settled view at once, deferring live or held views until their protection ends. */
	private evictReleasedThread(id: string): void {
		if (this.holds.has(id)) {
			this.evictionPending.add(id);
			return;
		}
		const view = this.views.get(id);
		if (!view || ["completed", "failed", "interrupted", "idle"].includes(view.status)) this.evictThread(id);
	}
	/** Removes one view and every per-view entry keyed to its thread, leaving admission guards untouched. */
	private evictThread(id: string): void {
		this.views.delete(id);
		this.journals.delete(id);
		this.revisions.delete(id);
		this.settled.delete(id);
		this.contextSamples.delete(id);
		this.models.delete(id);
		this.ollamaThreads.delete(id);
		this.chatThreads.delete(id);
		this.eligible.delete(id);
		this.threadPaths.delete(id);
		this.evictionPending.delete(id);
		for (const [key, request] of this.pending) if (request.threadId === id) this.pending.delete(key);
	}
	async options(path?: string, provider?: CatalogProvider): Promise<AgentOptions> {
		return this.guard(async () => {
			if (provider?.kind === "ollama") {
				if (path) await this.connection.initialize();
				const skills = path ? await this.skills(path) : [];
				const { endpoint, model } = provider;
				const live = await this.liveOllamaModels(endpoint);
				const models = live ?? (model ? [{ id: model, name: model, isDefault: true }] : undefined);
				if (!models) throw new AgentError("agent-unavailable");
				return {
					models,
					skills: skills.map(({ name, description }) => ({ name, description })),
					defaultModel: model,
					supportsAutoReview: false,
				};
			}
			await this.connection.initialize();
			const models: AgentOptions["models"] = [];
			let cursor: string | undefined;
			let pages = 0;
			do {
				const page = z
					.object({
						data: z.array(
							z.object({
								model: z.string().min(1).max(256),
								displayName: z.string().max(256),
								isDefault: z.boolean(),
								supportedReasoningEfforts: z
									.array(z.object({ reasoningEffort: z.string().min(1), description: z.string() }))
									.optional(),
								defaultReasoningEffort: z.string().min(1).optional(),
							}),
						),
						nextCursor: z.string().nullable(),
					})
					.parse(await this.connection.request("model/list", { limit: 100, ...(cursor ? { cursor } : {}) }));
				models.push(
					...page.data.map((model) => ({
						id: model.model,
						name: model.displayName,
						isDefault: model.isDefault,
						...(modelRates(model.model) ? {} : { apiPricingUnavailable: true as const }),
						supportedReasoningEfforts: model.supportedReasoningEfforts,
						defaultReasoningEffort: model.defaultReasoningEffort,
					})),
				);
				if (
					models.length > 500
					|| (++pages >= 5 && page.nextCursor)
					|| (page.nextCursor && page.nextCursor === cursor)
				)
					throw new Error("Invalid model pagination");
				cursor = page.nextCursor ?? undefined;
			} while (cursor);
			const skills = path ? await this.skills(path) : [];
			return { models, skills: skills.map(({ name, description }) => ({ name, description })) };
		});
	}
	private async liveOllamaModels(endpoint: string) {
		if (!this.ollamaModels) return undefined;
		try {
			return await this.ollamaModels(endpoint);
		} catch (err) {
			this.log.debug({ err }, "Could not read the Ollama model list");
			return undefined;
		}
	}
	async files(path: string, query: string): Promise<string[]> {
		return this.guard(async () => {
			path = await this.realpath(path);
			await this.connection.initialize();
			const result = z
				.object({ files: z.array(z.object({ root: z.string(), path: z.string().min(1).max(4096) })) })
				.parse(
					await this.connection.request("fuzzyFileSearch", { query, roots: [path], cancellationToken: null }),
				);
			return [
				...new Set(
					result.files
						.filter(
							(file) =>
								file.root === path
								&& !file.path.startsWith("/")
								&& !file.path.includes("\\")
								&& !file.path.split("/").some((part) => part === ".." || part === "."),
						)
						.map((file) => file.path),
				),
			].slice(0, 100);
		});
	}
	async send(
		id: string,
		path: string,
		text: string,
		settings?: AgentSettings,
		usage?: UsageScope,
		recordOwner?: CodexRequestExecution["recordOwner"],
		feedbackInput?: AgentPreviewFeedbackInput,
		role?: ManagedRole,
	): Promise<void> {
		// The hold keeps an in-flight dispatch view out of eviction until the response settles.
		const release = this.holdThread(id);
		try {
			await this.guard(async () => {
				const view = this.views.get(id);
				if (!view || ["running", "waiting", "uncertain"].includes(view.status))
					throw new AgentError("agent-conflict");
				let feedback: AgentPreviewFeedback[] = [];
				if (feedbackInput !== undefined) {
					const parsed = agentPreviewFeedbackInputSchema.safeParse(feedbackInput);
					if (!parsed.success) throw new AgentError("invalid-request");
					feedback = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
				}
				const ollama = this.ollamaThreads.has(id);
				if (
					ollama
					&& (settings?.permissions === "approve-for-me"
						|| settings?.reasoningEffort
						|| (settings?.model && settings.model !== this.models.get(id)))
				)
					throw new AgentError("unsupported-settings");
				const selectedSkills = /(?:^|\s)\$[\w-]+/.test(text)
					? (await this.skills(path)).filter((skill) => text.split(/\s+/).includes(`$${skill.name}`))
					: [];
				const model = settings?.model ?? this.models.get(id);
				if (usage?.phase === "chat") this.chatThreads.add(id);
				if (usage?.phase === "planning" && !model) throw new AgentError("agent-unavailable");
				const prior = usage?.phase !== "chat" && usage ? { ...view } : undefined;
				const wasSettled = this.settled.has(id);
				view.status = "running";
				this.settled.delete(id);
				delete view.turnId;
				delete view.plan;
				delete view.finalAnswer;
				delete view.terminalItem;
				delete view.turnFailure;
				this.quotaTurns.delete(id);
				const metricsScope =
					usage
					&& ({
						providerId: usage.providerId,
						phase: usage.phase,
						providerKind: ollama ? "ollama" : "openai",
					} as const);
				if (metricsScope) this.runtimeMetrics?.begin(id, metricsScope);
				try {
					if (usage)
						await this.usageTracker?.track(
							id,
							{ ...usage, providerKind: ollama ? "ollama" : "openai" },
							model,
						);
					const result = z.object({ turn: turnSchema }).parse(
						await this.runtimeRequest(
							path,
							"turn/start",
							{
								threadId: id,
								cwd: path,
								...(usage?.phase === "planning"
									? {
											collaborationMode: {
												mode: "plan",
												settings: {
													model,
													...(!ollama
														? { reasoning_effort: settings?.reasoningEffort ?? null }
														: {}),
													developer_instructions: null,
												},
											},
										}
									: {}),
								...(settings || role === "code-review"
									? {
											...(settings && model ? { model } : {}),
											...(settings && !ollama
												? { effort: settings.reasoningEffort ?? null }
												: {}),
											approvalPolicy:
												role === "code-review" || settings?.permissions === "full-access"
													? "never"
													: "on-request",
											...(settings
												? {
														approvalsReviewer:
															settings.permissions === "approve-for-me"
																? "auto_review"
																: "user",
													}
												: {}),
										}
									: {}),
								input: [
									...(text ? [{ type: "text", text, text_elements: [] }] : []),
									...selectedSkills.map(({ name, path }) => ({ type: "skill", name, path })),
									...feedback.flatMap((capture) => [
										{ type: "text", text: previewFeedbackText(capture), text_elements: [] },
										{ type: "image", url: `data:image/jpeg;base64,${capture.image}` },
									]),
								],
							},
							recordOwner && { recordOwner },
						),
					);
					if (usage) await this.usageTracker?.bind?.(id, result.turn.id);
					// Completion notifications can precede the RPC response. Do not resurrect a finished turn.
					if (!view.turnId) {
						view.turnId = result.turn.id;
						view.status = this.status(result.turn.status);
						if (view.status === "failed") {
							view.turnFailure = this.turnFailure(result.turn.error);
							if (view.turnFailure === "usage-limit") this.quotaTurns.set(id, result.turn.id);
						}
					}
					this.recordTerminalMetrics(id, result.turn);
					if (this.chatThreads.has(id) && !view.displayTitle) void this.refreshChatTitle(id, view);
				} catch (cause) {
					if (metricsScope && this.runtimeMetrics && !view.turnId) {
						const reason =
							cause instanceof CodexConnectionError
								? cause.cause instanceof CodexRequestTimeout
									? "timeout"
									: "connection"
								: cause instanceof CodexRpcError
									? codexFailureCause(
											z.object({ codexErrorInfo: z.unknown() }).safeParse(cause.data).data
												?.codexErrorInfo,
										)
									: "unknown";
						this.runtimeMetrics.dispatchFailure(metricsScope, reason);
						this.runtimeMetrics.detach(id);
					}
					// A structured usage-limit rejection proves no turn started; keep the failure visible.
					const rejected =
						cause instanceof CodexRpcError
							? z.object({ codexErrorInfo: z.unknown() }).safeParse(cause.data).data?.codexErrorInfo
							: undefined;
					if (!view.turnId && rejected === "usageLimitExceeded") {
						view.status = "failed";
						view.turnFailure = "usage-limit";
						this.settled.add(id);
						this.syncEligible(id);
					} else if (
						prior
						&& !view.turnId
						&& (cause instanceof TurnDispatchRejected
							|| cause instanceof CodexRequestNotSent
							|| (cause instanceof CodexRpcError && [-32601, -32602].includes(cause.code)))
					) {
						Object.assign(view, prior);
						if (wasSettled) this.settled.add(id);
						this.syncEligible(id);
						this.emit(id);
						throw cause instanceof TurnDispatchRejected
							? cause
							: new TurnDispatchRejected(
									cause instanceof CodexRequestNotSent
										? "The Codex connection became unavailable before Forge could send the turn."
										: cause.code === -32601
											? "Codex rejected the dispatch because it does not support starting turns."
											: "Codex rejected the turn start parameters.",
									{ cause },
								);
					} else view.status = "uncertain";
					this.emit(id);
					throw cause;
				}
			});
		} finally {
			release();
		}
	}
	async steer(id: string, turnId: string, text: string, path?: string): Promise<void> {
		await this.guard(async () => {
			const view = this.views.get(id);
			if (!view || view.status !== "running" || view.turnId !== turnId || view.requests.length)
				throw new AgentError("agent-conflict");
			const skills =
				path && /(?:^|\s)\$[\w-]+/.test(text)
					? (await this.skills(path)).filter((skill) => text.split(/\s+/).includes(`$${skill.name}`))
					: [];
			const result = z.object({ turnId: z.string() }).parse(
				await this.connection.request("turn/steer", {
					threadId: id,
					expectedTurnId: turnId,
					input: [
						{ type: "text", text, text_elements: [] },
						...skills.map(({ name, path }) => ({ type: "skill", name, path })),
					],
				}),
			);
			if (result.turnId !== turnId) throw new AgentError("agent-conflict");
		});
	}
	async interrupt(id: string, turnId: string, owner?: string): Promise<void> {
		await this.guard(async () => {
			await this.connection.request("turn/interrupt", { threadId: id, turnId }, ...(owner ? [{ owner }] : []));
		}, owner !== undefined);
	}
	reply(id: string, input: AgentReply): void {
		const parsed = agentReplySchema.safeParse(input);
		if (!parsed.success) throw new AgentError("invalid-request");
		const pending = this.pending.get(input.requestId);
		const view = this.views.get(id);
		const request = view?.requests.find((value) => value.id === input.requestId);
		if (!pending || pending.threadId !== id || !view || !request || pending.turnId !== view.turnId)
			throw new AgentError("agent-conflict");
		let result: unknown;
		if (request.kind === "input") {
			if (
				input.decision
				|| !input.answers
				|| Object.keys(input.answers).length !== request.questions.length
				|| request.questions.some((question) => !input.answers?.[question.id])
			)
				throw new AgentError("invalid-request");
			result = {
				answers: Object.fromEntries(
					request.questions.map((question) => [question.id, { answers: [input.answers![question.id]] }]),
				),
			};
		} else {
			if (!input.decision || input.answers) throw new AgentError("invalid-request");
			result = { decision: input.decision };
		}
		try {
			this.connection.respond(pending.rpcId, result);
		} catch (cause) {
			throw new AgentError("agent-unavailable", { cause });
		}
		this.pending.delete(input.requestId);
		this.runtimeMetrics?.resolved(id, input.requestId);
		view.requests = view.requests.filter((value) => value.id !== input.requestId);
		view.status = view.requests.length ? "waiting" : "running";
		this.emit(id, true);
	}
	subscribe(
		listener: (id: string, schedulingUpdate?: boolean, completion?: ChatCompletionSnapshot) => void,
	): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	private async skills(path: string): Promise<{ name: string; description: string; path: string }[]> {
		path = await this.realpath(path);
		const result = z
			.object({
				data: z.array(
					z.object({
						cwd: z.string(),
						skills: z.array(
							z.object({
								name: z.string().min(1).max(256),
								description: z.string().max(4000),
								path: z.string().min(1),
								enabled: z.boolean(),
							}),
						),
						errors: z.array(z.unknown()),
					}),
				),
			})
			.parse(await this.connection.request("skills/list", { cwds: [path] }));
		const entry = result.data.find((entry) => entry.cwd === path);
		if (!entry || entry.errors.length || entry.skills.length > 500) throw new Error("Skills unavailable");
		return entry.skills.filter((skill) => skill.enabled);
	}
	private runtimeOptions(
		path: string,
		provider?: InferenceProvider,
		projectId?: string,
		chatId?: string,
		role?: CodexThreadRole,
	) {
		const backlog = projectId ? this.backlogMcp?.(projectId) : undefined;
		const preview = projectId && chatId ? this.webPreviewMcp?.(chatId) : undefined;
		const remoteTests = projectId && typeof role === "object" ? this.remoteTestsMcp?.(role.threadId) : undefined;
		return {
			cwd: path,
			...(role === "code-review"
				? { sandbox: "read-only" as const, approvalPolicy: "never" as const }
				: { sandbox: "danger-full-access" as const, approvalPolicy: "on-request" as const }),
			...(provider?.kind === "ollama" ? { model: provider.model, modelProvider: ollamaProviderId } : {}),
			config: {
				features: { multi_agent: false },
				...(backlog
					? {
							"mcp_servers.forge_backlog": {
								...backlog,
								default_tools_approval_mode: "approve",
								...(role === "code-review" ? { disabled_tools: reviewDisabledTools } : {}),
							},
						}
					: {}),
				...(preview
					? { "mcp_servers.forge_web_preview": { ...preview, default_tools_approval_mode: "approve" } }
					: {}),
				...(remoteTests
					? { "mcp_servers.forge_remote_tests": { ...remoteTests, default_tools_approval_mode: "approve" } }
					: {}),
				...(provider?.compactionThresholdTokens !== undefined
					? { model_auto_compact_token_limit: provider.compactionThresholdTokens }
					: {}),
				...(this.typescriptMcp
					? {
							"mcp_servers.forge_typescript": {
								command: this.typescriptMcp.command,
								args: [this.typescriptMcp.bridge, path],
								cwd: path,
								enabled: true,
								required: false,
								startup_timeout_sec: 30,
								// The bridge enforces 30 seconds; leave transport time to deliver its structured timeout.
								tool_timeout_sec: 35,
							},
						}
					: {}),
				...(role === "code-review" ? { web_search: "disabled" } : {}),
				...(provider?.kind === "ollama"
					? {
							web_search: "disabled",
							model_providers: {
								[ollamaProviderId]: {
									name: "Ollama",
									base_url: provider.endpoint,
									wire_api: "responses",
									requires_openai_auth: false,
								},
							},
						}
					: {}),
			},
		};
	}
	/** Prevents a new start/resume/turn from racing a verified worktree's removal. */
	async releaseWorktree(path: string, release: () => Promise<void>): Promise<void> {
		this.releasedWorktrees.add(path);
		await Promise.allSettled([...(this.runtimeRequests.get(path) ?? [])]);
		await release();
		// A successful release evicts eligible views for that checkout; held views are marked for eviction.
		let canonical = path;
		try {
			canonical = await this.realpath(path);
		} catch {}
		for (const [id, viewPath] of [...this.threadPaths]) {
			if (viewPath !== path && viewPath !== canonical) continue;
			this.evictReleasedThread(id);
		}
	}
	async withWorktreeReleased(
		path: string,
		release: () => Promise<void>,
		operation: () => Promise<void>,
	): Promise<void> {
		const alreadyReleased = this.releasedWorktrees.has(path);
		try {
			await this.releaseWorktree(path, release);
			await operation();
		} finally {
			if (!alreadyReleased) this.releasedWorktrees.delete(path);
		}
	}
	private async runtimeRequest(
		path: string,
		method: string,
		params: unknown,
		execution?: CodexRequestExecution,
	): Promise<unknown> {
		if (this.releasedWorktrees.has(path)) {
			if (method === "turn/start") throw new TurnDispatchRejected("The worktree was released before dispatch.");
			throw new AgentError("agent-unavailable");
		}
		const pending = this.runtimeRequests.get(path) ?? new Set<Promise<unknown>>();
		this.runtimeRequests.set(path, pending);
		const request = execution
			? this.connection.request(method, params, execution)
			: this.connection.request(method, params);
		pending.add(request);
		try {
			return await request;
		} finally {
			pending.delete(request);
			if (!pending.size) this.runtimeRequests.delete(path);
		}
	}
	private rememberRouting(result: z.infer<typeof threadResponse>, provider?: InferenceProvider): void {
		const { id, modelProvider } = result.thread;
		if (provider?.kind === "ollama") {
			if (
				modelProvider !== ollamaProviderId
				|| result.modelProvider !== ollamaProviderId
				|| result.model !== provider.model
			)
				throw new Error("Codex inference provider mismatch");
			this.ollamaThreads.add(id);
		}
		if (result.model) this.models.set(id, result.model);
		else this.models.delete(id);
	}
	private hydrate(thread: z.infer<typeof threadSchema>): AgentRuntimeView {
		const last = thread.turns.at(-1);
		const view: AgentRuntimeView = {
			displayTitle: displayTitle(thread.name) ?? displayTitle(thread.preview),
			status: ["systemError", "notLoaded"].includes(thread.status.type)
				? "uncertain"
				: thread.status.type === "active"
					? "running"
					: last
						? this.status(last.status)
						: "idle",
			...(last ? { turnId: last.id } : {}),
			items: [],
			requests: [],
			truncated: false,
		};
		if (view.status === "failed") view.turnFailure = this.turnFailure(last?.error);
		for (const turn of thread.turns) {
			const capture = turn.id === last?.id && turn.status === "completed";
			for (const item of turn.items)
				this.item(view, item, capture, turn.status === "completed", capture ? turn.id : undefined);
			if (capture) this.markTerminalJson(view, turn.id);
			this.finishTools(view, this.status(turn.status));
		}
		return view;
	}
	private async history(thread: z.infer<typeof threadSchema>): Promise<AgentRuntimeView> {
		const page = z.object({ data: z.array(turnSchema).max(20), nextCursor: z.string().nullable() }).parse(
			await this.connection.request("thread/turns/list", {
				threadId: thread.id,
				limit: 20,
				sortDirection: "desc",
				itemsView: "notLoaded",
			}),
		);
		// Read newest items first so a noisy earlier command cannot evict the final result.
		const history = page.data.reverse();
		const turns = new Map(history.map((turn) => [turn.id, turn.status]));
		const view = this.hydrate({ ...thread, turns: history.map((turn) => ({ ...turn, items: [] })) });
		view.truncated ||= page.nextCursor !== null;
		if (!turns.size) return view;
		const newest: AgentItem[] = [];
		const cursors = new Set<string>();
		const ids = new Set<string>();
		const seenTurns = new Set<string>();
		let cursor: string | undefined;
		let characters = 0;
		for (let pages = 0; pages < 25; pages++) {
			const page = await this.historyItemPage(thread.id, cursor);
			for (const entry of page.data) {
				const status = turns.get(entry.turnId);
				if (!status) {
					view.truncated = true;
					view.items = newest.reverse();
					return view;
				}
				const itemView: AgentRuntimeView = { status: view.status, items: [], requests: [], truncated: false };
				const completed = status === "completed";
				const capture = entry.turnId === view.turnId && completed;
				// History is newest first, so only the first item from each turn is terminal.
				const terminal = completed && !seenTurns.has(entry.turnId);
				seenTurns.add(entry.turnId);
				this.item(itemView, entry.item, capture, completed, terminal ? entry.turnId : undefined);
				if (itemView.plan !== undefined) view.plan ??= itemView.plan;
				if (itemView.finalAnswer !== undefined) view.finalAnswer ??= itemView.finalAnswer;
				if (capture && terminal) view.terminalItem = itemView.terminalItem;
				if (terminal) this.markTerminalJson(itemView, entry.turnId);
				this.finishTools(itemView, this.status(status));
				view.truncated ||= itemView.truncated;
				const item = itemView.items[0]!;
				if (ids.has(item.id)) throw new Error("Duplicate Codex history item");
				if (newest.length >= 500 || characters + item.text.length > 240000) {
					view.truncated = true;
					view.items = newest.reverse();
					return view;
				}
				ids.add(item.id);
				newest.push(item);
				characters += item.text.length;
			}
			if (page.nextCursor === null) {
				view.items = newest.reverse();
				return view;
			}
			if (cursors.has(page.nextCursor)) throw new Error("Invalid Codex item pagination");
			cursors.add(page.nextCursor);
			cursor = page.nextCursor;
		}
		view.truncated = true;
		view.items = newest.reverse();
		return view;
	}
	private async historyItemPage(id: string, cursor?: string) {
		return historyItemPageSchema.parse(
			await this.connection.request("thread/items/list", {
				threadId: id,
				limit: 20,
				sortDirection: "desc",
				...(cursor ? { cursor } : {}),
			}),
		);
	}
	private finishTools(view: AgentRuntimeView, status: AgentRuntimeView["status"]): void {
		if (status !== "completed" && status !== "failed" && status !== "interrupted") return;
		for (const item of view.items)
			if (item.status === "running") {
				item.status = status;
				this.recordEdit(view, item.id);
			}
	}
	private status(status: string): AgentRuntimeView["status"] {
		return status === "inProgress"
			? "running"
			: status === "completed"
				? "completed"
				: status === "interrupted"
					? "interrupted"
					: "failed";
	}
	private item(
		view: AgentRuntimeView,
		raw: unknown,
		capturePlan = false,
		completed = capturePlan,
		terminalTurnId?: string,
	) {
		const item = z
			.object({
				id: z.string().min(1).max(256),
				type: z.string(),
				text: z.string().optional(),
				phase: z.string().nullish(),
				command: z.string().optional(),
				aggregatedOutput: z.string().nullish(),
				status: z.string().optional(),
				server: z.string().optional(),
				tool: z.string().optional(),
				error: z.object({ message: z.string() }).nullish(),
				result: z.unknown().optional(),
				exitCode: z.unknown().optional(),
				success: z.unknown().optional(),
				content: z.array(z.object({ type: z.string(), text: z.string().optional() })).optional(),
			})
			.parse(raw);
		const tooling =
			item.type === "mcpToolCall" && item.server === "forge_typescript"
				? z
						.object({
							structuredContent: z.object({
								status: z.enum(["unavailable", "timeout", "unsupported", "invalid_input", "changed"]),
								message: z.string(),
							}),
						})
						.safeParse(item.result)
				: undefined;
		const toolFailure =
			item.error?.message
			?? (tooling?.success ? tooling.data.structuredContent.message : undefined)
			?? (item.type === "mcpToolCall" && item.server === "forge_backlog"
				? backlogFailure(item.result)
				: undefined);
		if (item.type === "mcpToolCall" && toolFailure) item.status = "failed";
		if (capturePlan && item.type === "plan" && item.text?.trim() && item.text.length <= 32000)
			view.plan = item.text.trim();
		if (capturePlan && item.type === "agentMessage" && item.phase === "final_answer" && item.text !== undefined)
			view.finalAnswer = item.text;
		const role: AgentItem["role"] =
			item.type === "userMessage"
				? "user"
				: ["agentMessage", "plan"].includes(item.type)
					? "assistant"
					: "activity";
		const text =
			item.type === "userMessage"
				? (item.content ?? []).map((part) => part.text ?? `[${part.type}]`).join("\n")
				: (item.text
					?? (item.type === "commandExecution"
						? `${item.command ?? "Command"}\n${item.aggregatedOutput ?? item.status ?? ""}`
						: item.type === "mcpToolCall"
							? `${item.server ?? "MCP"}/${item.tool ?? "tool"}: ${item.status ?? "running"}${toolFailure ? `\n${toolFailure.slice(0, 1000)}` : ""}`
							: `${item.type}${item.status ? `: ${item.status}` : ""}`));
		this.put(view, {
			id: item.id,
			role,
			...(completed
			&& item.type === "agentMessage"
			&& item.phase === "final_answer"
			&& item.text !== undefined
			&& item.text.length <= 32000
				? { finalAnswer: true as const }
				: {}),
			...(item.type === "plan" ? { kind: "plan" as const } : {}),
			text,
			...(role === "activity"
				? {
						title: (
							item.command
							?? (item.type === "mcpToolCall"
								? `${item.server}/${item.tool}`
								: item.type.replace(/([a-z])([A-Z])/g, "$1 $2"))
						).slice(0, 256),
						...(item.status
							? {
									status:
										item.status === "inProgress"
											? ("running" as const)
											: item.status === "failed" || item.status === "declined"
												? ("failed" as const)
												: item.status === "interrupted"
													? ("interrupted" as const)
													: ("completed" as const),
								}
							: {}),
					}
				: {}),
		});
		if (terminalTurnId && view.items.at(-1)?.id === item.id) {
			const text = item.type === "agentMessage" && completed ? item.text : undefined;
			view.terminalItem = {
				turnId: terminalTurnId,
				itemId: item.id,
				...(text && text.length <= 32000 ? { text } : {}),
			};
		}
		const result = z.object({ isError: z.literal(true) }).safeParse(item.result);
		return {
			id: item.id,
			type: item.type,
			failed:
				item.status === "failed"
				|| (typeof item.exitCode === "number" && item.exitCode !== 0)
				|| item.success === false
				|| result.success,
			timeout: tooling?.success && tooling.data.structuredContent.status === "timeout",
		};
	}
	private markTerminalJson(view: AgentRuntimeView, turnId: string): void {
		const terminal = view.terminalItem;
		if (terminal?.turnId !== turnId || !terminal.text) return;
		const item = view.items.find((candidate) => candidate.id === terminal.itemId);
		if (!item || item.finalAnswer || item.text !== terminal.text) return;
		const json = readFinalJson(item.text);
		if (json && json !== "non-object") this.put(view, { ...item, finalAnswer: true });
	}
	private put(view: AgentRuntimeView, item: AgentItem): void {
		if (item.text.length > 32000) {
			item.text = item.text.slice(0, 32000);
			view.truncated = true;
		}
		const index = view.items.findIndex((value) => value.id === item.id);
		if (index >= 0) view.items[index] = item;
		else view.items.push(item);
		// Bound the full browser snapshot as well as individual output.
		while (view.items.length > 500 || view.items.reduce((size, value) => size + value.text.length, 0) > 240000) {
			view.items.shift();
			view.truncated = true;
		}
		this.recordEdit(view, item.id);
	}
	private notification(method: string, params: unknown): void {
		if (method === "connection/lost") {
			this.runtimeMetrics?.detach();
			this.pending.clear();
			for (const [id, view] of this.views) {
				if (this.settled.has(id)) continue;
				if (!this.resuming.has(id) && ["idle", "completed", "failed", "interrupted"].includes(view.status))
					continue;
				view.status = "uncertain";
				view.requests = [];
				this.eligible.delete(id);
				this.emit(id);
			}
			return;
		}
		const envelope = z.object({ threadId: z.string() }).safeParse(params);
		if (!envelope.success) return;
		const id = envelope.data.threadId;
		const view = this.views.get(id);
		if (!view) {
			// Only a normalized title survives eviction; other events cannot recreate a view.
			if (method === "thread/name/updated") {
				const name = z.object({ threadName: z.string().nullish() }).safeParse(params);
				const title = name.success && displayTitle(name.data.threadName);
				if (title) this.unknownTitle?.(id, title);
			}
			return;
		}
		if (method === "thread/name/updated") {
			const name = z.object({ threadName: z.string().nullish() }).safeParse(params);
			const title = name.success && displayTitle(name.data.threadName);
			if (title && title !== view.displayTitle) {
				view.displayTitle = title;
				this.notifyListeners(id);
			}
			return;
		}
		if (this.settled.has(id) && method !== "thread/tokenUsage/updated") return;
		let completion: ChatCompletionSnapshot | undefined;
		try {
			if (method === "thread/tokenUsage/updated") {
				const sample = contextUpdate.safeParse(params);
				if (!sample.success) return;
				if (this.settled.has(id) && sample.data.turnId !== view.turnId) return;
				const { last, modelContextWindow } = sample.data.tokenUsage;
				const samples = this.contextSamples.get(id) ?? new Map();
				const previous = samples.get(sample.data.turnId);
				const peak = Math.max(last.totalTokens, previous?.peak ?? 0);
				const max = modelContextWindow ?? undefined;
				samples.set(sample.data.turnId, {
					used: last.totalTokens,
					peak,
					max,
					crossed: !!previous?.crossed || (max !== undefined && peak >= Math.ceil(max * 0.75)),
				});
				if (samples.size > 100) samples.delete(samples.keys().next().value!);
				this.contextSamples.set(id, samples);
				if (view.turnId && view.turnId !== sample.data.turnId) return;
				if (max !== undefined) view.contextWindow = { used: last.totalTokens, max };
			} else if (method === "thread/status/changed") {
				const { status } = z.object({ status: threadStatusSchema }).parse(params);
				if (!["systemError", "notLoaded"].includes(status.type)) return;
				this.runtimeMetrics?.detach(id);
				view.status = "uncertain";
				view.requests = [];
				this.eligible.delete(id);
				for (const [key, request] of this.pending) if (request.threadId === id) this.pending.delete(key);
			} else if (method === "serverRequest/resolved") {
				const resolved = z.object({ requestId: z.union([z.string(), z.number()]) }).parse(params);
				for (const [key, request] of this.pending) {
					if (request.threadId !== id || request.rpcId !== resolved.requestId) continue;
					this.pending.delete(key);
					this.runtimeMetrics?.resolved(id, key);
					view.requests = view.requests.filter((value) => value.id !== key);
				}
				if (view.status === "waiting" && !view.requests.length) view.status = "running";
			} else if (method === "error") {
				const error = z
					.object({ turnId: z.string(), willRetry: z.boolean(), error: turnErrorSchema })
					.parse(params);
				if (view.turnId && error.turnId !== view.turnId) return;
				const cause = codexFailureCause(error.error?.codexErrorInfo);
				if (error.willRetry) this.runtimeMetrics?.retry(id, error.turnId, cause);
				else {
					this.runtimeMetrics?.finish(id, error.turnId, "failed", cause);
					this.settled.add(id);
					this.syncEligible(id);
					view.turnId = error.turnId;
					view.status = "failed";
					view.turnFailure = this.turnFailure(error.error);
					if (view.turnFailure === "usage-limit") this.quotaTurns.set(id, error.turnId);
					this.finishTools(view, "failed");
					view.requests = [];
					for (const [key, request] of this.pending) if (request.threadId === id) this.pending.delete(key);
				}
			} else if (method === "turn/started" || method === "turn/completed") {
				const { turn } = z.object({ turn: turnSchema }).parse(params);
				if (view.turnId && view.turnId !== turn.id) {
					if (method === "turn/completed") return;
					delete view.plan;
					delete view.finalAnswer;
					delete view.terminalItem;
				}
				view.turnId = turn.id;
				view.status = this.status(turn.status);
				if (view.status === "failed") {
					view.turnFailure = this.turnFailure(turn.error);
					// A completion event that omits its error details must not discard the matching quota failure.
					if (
						view.turnFailure === "other"
						&& turn.error?.codexErrorInfo === undefined
						&& this.quotaTurns.get(id) === turn.id
					)
						view.turnFailure = "usage-limit";
				} else view.turnFailure = undefined;
				for (const item of turn.items)
					this.item(view, item, turn.status === "completed", turn.status === "completed", turn.id);
				if (method === "turn/completed") {
					this.recordTerminalMetrics(id, turn);
					if (this.chatThreads.has(id) && !view.displayTitle) void this.refreshChatTitle(id, view);
					this.settled.add(id);
					this.syncEligible(id);
					this.finishTools(view, view.status);
					view.requests = [];
					for (const [key, request] of this.pending) if (request.threadId === id) this.pending.delete(key);
					if (turn.status === "completed") {
						this.markTerminalJson(view, turn.id);
						const answer =
							view.finalAnswer
							?? (view.terminalItem?.turnId === turn.id ? view.terminalItem.text : undefined);
						completion = answer === undefined ? { turnId: turn.id } : { turnId: turn.id, answer };
					}
				}
			} else if (method === "item/started" || method === "item/completed") {
				const { item, turnId } = z.object({ item: z.unknown(), turnId: z.string().optional() }).parse(params);
				const currentTurn = turnId === view.turnId ? turnId : undefined;
				const completed = method === "item/completed" && currentTurn !== undefined;
				const observed = this.item(view, item, completed, completed, currentTurn);
				if (currentTurn && this.runtimeMetrics && observedTools.has(observed.type)) {
					const state = !completed
						? "start"
						: observed.timeout
							? "timeout"
							: observed.failed
								? "failed"
								: "complete";
					this.runtimeMetrics.tool(id, currentTurn, observed.id, state);
				}
			} else if (
				["item/agentMessage/delta", "item/plan/delta", "item/commandExecution/outputDelta"].includes(method)
			) {
				const delta = z.object({ itemId: z.string().min(1).max(256), delta: z.string() }).parse(params);
				const existing = view.items.find((item) => item.id === delta.itemId);
				this.put(view, {
					...existing,
					finalAnswer: undefined,
					id: delta.itemId,
					role: method === "item/commandExecution/outputDelta" ? "activity" : "assistant",
					...(method === "item/plan/delta" ? { kind: "plan" as const } : {}),
					text: (existing?.text ?? "") + delta.delta,
				});
			} else return;
			this.emit(id, method === "thread/tokenUsage/updated" || method === "serverRequest/resolved", completion);
		} catch (err) {
			this.log.warn({ err }, "Invalid Codex activity");
			this.runtimeMetrics?.detach(id);
			view.status = "uncertain";
			this.emit(id);
		}
	}
	private recordTerminalMetrics(id: string, turn: z.infer<typeof turnSchema>): void {
		if (turn.status === "completed" || turn.status === "failed" || turn.status === "interrupted")
			this.runtimeMetrics?.finish(id, turn.id, turn.status, codexFailureCause(turn.error?.codexErrorInfo));
	}
	private turnFailure(error: z.infer<typeof turnErrorSchema>): AgentTurnFailure {
		const info = error?.codexErrorInfo;
		if (info === "usageLimitExceeded") return "usage-limit";
		if (info === "contextWindowExceeded") return "context-window";
		if (
			info === "internalServerError"
			|| info === "badRequest"
			|| info === "unauthorized"
			|| (typeof info === "object"
				&& info !== null
				&& [
					"httpConnectionFailed",
					"responseStreamConnectionFailed",
					"responseStreamDisconnected",
					"responseTooManyFailedAttempts",
				].some((key) => Object.hasOwn(info, key)))
		)
			return "provider-request";
		return "other";
	}
	private serverRequest(rpcId: string | number, method: string, params: unknown): boolean {
		if (
			![
				"item/commandExecution/requestApproval",
				"item/fileChange/requestApproval",
				"item/tool/requestUserInput",
			].includes(method)
		)
			return false;
		try {
			const raw = z
				.object({
					threadId: z.string(),
					turnId: z.string(),
					reason: z.string().nullish(),
					command: z.string().nullish(),
					questions: z
						.array(
							z.object({
								id: z.string().min(1).max(256),
								question: z.string().max(4000),
								isSecret: z.boolean(),
								options: z
									.array(z.object({ label: z.string().max(1000) }))
									.max(20)
									.nullish(),
							}),
						)
						.max(10)
						.optional(),
				})
				.parse(params);
			const view = this.views.get(raw.threadId);
			if (
				!view
				|| this.settled.has(raw.threadId)
				|| view.requests.length >= 32
				|| (view.turnId && view.turnId !== raw.turnId)
			)
				return false;
			const id = this.generateId();
			const request: AgentRequest = {
				id,
				kind: method.includes("requestUserInput")
					? "input"
					: method.includes("fileChange")
						? "file"
						: "command",
				description: [raw.reason, raw.command].filter(Boolean).join("\n").slice(0, 8000),
				questions: (raw.questions ?? []).map((question) => ({
					id: question.id,
					question: question.question,
					secret: question.isSecret,
					options: question.options?.map((option) => option.label) ?? [],
				})),
			};
			if (request.kind === "input" && !request.questions.length) return false;
			this.pending.set(id, { threadId: raw.threadId, turnId: raw.turnId, rpcId });
			this.runtimeMetrics?.request(
				raw.threadId,
				raw.turnId,
				id,
				request.kind === "input" ? "clarification" : "approval",
			);
			view.turnId = raw.turnId;
			view.requests.push(request);
			view.status = "waiting";
			this.emit(raw.threadId);
			return true;
		} catch (err) {
			this.log.warn({ err }, "Unsupported Codex request");
			return false;
		}
	}
	private emit(id: string, schedulingUpdate?: boolean, completion?: ChatCompletionSnapshot): void {
		this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1);
		this.notifyListeners(id, schedulingUpdate, completion);
	}
	private notifyListeners(id: string, schedulingUpdate?: boolean, completion?: ChatCompletionSnapshot): void {
		for (const listener of this.listeners) listener(id, schedulingUpdate, completion);
	}
	private async guard<T>(operation: () => Promise<T>, privateConfig = false): Promise<T> {
		try {
			return await operation();
		} catch (cause) {
			if (cause instanceof AgentError) throw cause;
			this.log.warn(privateConfig ? {} : { err: cause }, "Codex execution unavailable");
			throw new AgentError("agent-unavailable", privateConfig ? undefined : { cause });
		}
	}
}

const turnErrorSchema = z.object({ codexErrorInfo: z.unknown().optional() }).nullish();
const backlogError = z.object({
	isError: z.literal(true).optional(),
	structuredContent: z.object({ code: z.string(), message: z.string().max(120) }),
});
function backlogFailure(result: unknown): string | undefined {
	const parsed = backlogError.safeParse(result);
	return parsed.success ? parsed.data.structuredContent.message : undefined;
}
const turnSchema = z.object({
	id: z.string().min(1).max(256),
	status: z.enum(["inProgress", "completed", "interrupted", "failed"]),
	items: z.array(z.unknown()),
	error: turnErrorSchema,
});
const contextUpdate = z.object({
	turnId: z.string(),
	tokenUsage: z.object({
		last: z.object({ totalTokens: z.int().nonnegative() }),
		modelContextWindow: z.int().positive().nullish().catch(undefined),
	}),
});
const threadStatusSchema = z.object({ type: z.enum(["notLoaded", "idle", "active", "systemError"]) });
const threadSchema = z.object({
	id: z.string().min(1).max(256),
	cwd: z.string(),
	name: z.string().nullish(),
	preview: z.string().optional(),
	modelProvider: z.string().optional(),
	historyMode: z.literal("paginated"),
	status: threadStatusSchema,
	turns: z.array(turnSchema),
});
const threadResponse = z.object({
	thread: threadSchema,
	model: z.string().optional(),
	modelProvider: z.string().optional(),
});

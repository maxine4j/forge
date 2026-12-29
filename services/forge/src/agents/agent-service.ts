import { createLogger } from "@forge/backend-infrastructure/logger";
import type { Workspace, CreateWorkspace, WorkspaceTree } from "@forge/contracts";
import {
	createAgentSchema,
	createProjectChatSchema,
	projectChatSummarySchema,
	agentMessageSchema,
	agentFollowUpSchema,
	agentSettingsSchema,
	resolveAgentSettings,
	agentUpdatesCursorSchema,
	type AgentSettings,
	type AgentOptions,
	type AgentChatViewPresence,
	type AgentThread,
	type AgentView,
	type AgentViewMetadata,
	type AgentUpdates,
	type AgentPerformance,
	type AgentPreview,
	type AgentReply,
	type AgentResume,
	type AgentTurnFailure,
	type CreateProjectChat,
	type ProjectChatSummary,
	type AgentPreviewFeedbackInput,
} from "@forge/contracts/agents";
import type { InferenceProvider } from "@forge/contracts/settings";
import type { TicketChatThread } from "@forge/contracts/tickets";
import { z } from "zod";

import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import type {
	CodexThreadRole,
	ICodexAgentClient,
	ReconciliationFailure,
	ReconciliationOptions,
} from "../codex/codex-agent-client.ts";
import type { IAgentPerformance } from "../codex/performance-telemetry.ts";
import type { AgentRuntimeMetadata, AgentRuntimeView, TurnContextSample } from "../codex/types.ts";
import type { TicketUsageScope } from "../cost/types.ts";
import { ModelProviderError } from "../model-providers/errors.ts";
import { inferenceConfiguration, type IModelProviderService } from "../model-providers/model-provider-service.ts";
import type { ModelProviderSnapshot } from "../model-providers/types.ts";
import type { IProjectService } from "../projects/project-service.ts";
import type { RemoteTestScope } from "../remote-tests/service.ts";
import type { ITicketAgentHistory } from "../tickets/ticket-history-store.ts";
import type { ITicketStore } from "../tickets/ticket-store.ts";
import type { ITicketWorkflowStore } from "../tickets/ticket-workflow-store.ts";
import type { WebPreviewState } from "../web-preview/preview-state.ts";
import { WorkspaceError, WorktreeRecoveryError } from "../workspaces/errors.ts";
import type { WorkspaceLocation } from "../workspaces/types.ts";
import type { IAgentExecutionTracker } from "./agent-execution-tracker.ts";
import type { IAgentThreadStore } from "./agent-thread-store.ts";
import type { IChatViewPresence } from "./chat-view-presence.ts";
import { AgentCatalogError, AgentError, TurnDispatchRejected } from "./errors.ts";
import type { AgentThreadRecord, IChatCompletionRecorder, ManagedRole, TicketThreadOwnership } from "./types.ts";

export type { ChatCompletionDecision, IChatCompletionRecorder } from "./types.ts";

export interface IAgentWorkspaces {
	get(actor: Actor, id: string, includeHead?: boolean): Promise<Workspace>;
	create(
		actor: Actor,
		projectId: string,
		input: CreateWorkspace,
		allocated?: (workspaceId: string) => Promise<void>,
	): Promise<Workspace>;
	retry(actor: Actor, id: string): Promise<Workspace>;
	resolve(actor: Actor, id: string, ticketProjectId?: string): Promise<WorkspaceLocation>;
	tree(actor: Actor, id: string, path: string): Promise<WorkspaceTree>;
}
export interface IAgentService {
	/** Owner-only. Creates a dedicated workspace; Codex identifiers stay private. Throws AgentError. */
	create(actor: Actor, projectId: string, input: CreateProjectChat): Promise<AgentView>;
	list(actor: Actor, projectId: string, archived?: boolean): Promise<ProjectChatSummary[]>;
	archive(actor: Actor, projectId: string, id: string): Promise<void>;
	get(actor: Actor, id: string): Promise<AgentView>;
	/** Owner-only incremental transcript updates. Stale, expired or wrong-chat cursors fall back to a snapshot. */
	updates(actor: Actor, id: string, cursor?: string): Promise<AgentUpdates>;
	assertPreview(actor: Actor, id: string, revision: number): Promise<void>;
	/** Owner-only. Records or releases one browser viewing lease for a standalone chat. Throws AgentError. */
	viewPresence(actor: Actor, id: string, input: AgentChatViewPresence): Promise<void>;
	send(
		actor: Actor,
		id: string,
		text: string,
		settings?: AgentSettings,
		feedback?: AgentPreviewFeedbackInput,
	): Promise<AgentView>;
	options(actor: Actor, id: string): Promise<AgentOptions>;
	files(actor: Actor, id: string, query: string): Promise<string[]>;
	resume(actor: Actor, id: string, input?: AgentResume): Promise<AgentView>;
	interrupt(actor: Actor, id: string): Promise<AgentView>;
	reply(actor: Actor, id: string, input: AgentReply): Promise<AgentView>;
	subscribe(actor: Actor, id: string, listener: () => void): Promise<() => void>;
	shutdown(): Promise<void>;
}
export interface ITicketAgents {
	listTicketThreads(actor: Actor, ticketId: string, references: string[]): Promise<AgentThreadRecord[]>;
	ticketThreadPreview?(record: AgentThreadRecord): Promise<TicketChatThread["preview"]>;
	/** Reconciles and interrupts only these managed threads. True requires confirmed settlement. */
	stopTicket(actor: Actor, ids: string[], report?: (id: string, reason: TicketStopReason) => void): Promise<boolean>;
	/** Requests interruption of one preempted managed thread, keeping it usable. True requires confirmed settlement. */
	preemptTicket(actor: Actor, id: string): Promise<boolean>;
	catalogOptions(actor: Actor, threadId?: string): Promise<AgentOptions>;
	assertRepositoryReady(actor: Actor, id: string): Promise<void>;
	verifyTicketWorkspace?(actor: Actor, id: string): Promise<void>;
	steer(actor: Actor, id: string, turnId: string, text: string): Promise<AgentView>;
	createTicketThread(
		actor: Actor,
		projectId: string,
		title: string,
		workspaceId?: string,
		allocated?: (workspaceId: string) => Promise<void>,
		snapshot?: ModelProviderSnapshot,
		role?: ManagedRole,
		ticketOwnership?: TicketThreadOwnership,
	): Promise<AgentView>;
	dispatch(
		actor: Actor,
		id: string,
		text: string,
		ticket: TicketUsageScope,
		allowed?: () => boolean,
		settings?: AgentSettings & { pinned?: true },
	): Promise<AgentView>;
	plan(actor: Actor, id: string, turnId: string): Promise<string | undefined>;
	/** Reads the marked answer or terminal assistant message of this completed managed turn. */
	finalAnswer?(actor: Actor, id: string, turnId: string): Promise<string | undefined>;
	contextSample?(actor: Actor, id: string, turnId: string): Promise<TurnContextSample | undefined>;
	/** Ref-counts protection for a settled managed view while a consumer reads its outcome. Returns an idempotent release. */
	holdThread?(id: string): () => void;
	get(actor: Actor, id: string): Promise<AgentView>;
	resume(actor: Actor, id: string, input?: AgentResume): Promise<AgentView>;
}
type TicketStopReason =
	| ReconciliationFailure
	| "ownership-unverified"
	| "creation-unconfirmed"
	| "execution-unavailable"
	| "interrupt-unavailable"
	| "turn-active"
	| "agent-record-unavailable";
export interface IAgentStop {
	/** Requests interruption for tracked executions. Reports failures individually. */
	stopAll(actor: Actor): Promise<{ requested: number; recovered: number; failed: number }>;
}
export interface IStandaloneAdmission {
	serialize<T>(operation: () => Promise<T>): Promise<T>;
	providerId(record: AgentThreadRecord): Promise<string | undefined>;
	check(
		actor: Actor,
		providerId: string,
	): Promise<{ available: boolean; blockingTicket?: { id: string; key: string } }>;
}

export class StandaloneCapacityError extends AgentError {
	constructor(
		readonly providerId: string,
		readonly blockingTicket?: { id: string; key: string },
	) {
		super("agent-conflict");
	}
}

export class StandaloneRecoveryError extends AgentError {
	constructor(
		readonly chatId: string,
		cause: unknown,
	) {
		super("agent-unavailable", { cause });
	}
}

function isActive(status: AgentThread["status"]): boolean {
	return ["creating", "running", "waiting", "uncertain"].includes(status);
}

export class AgentService implements IAgentService, ITicketAgents, IAgentStop {
	private readonly log = createLogger(AgentService.name);
	private readonly queues = new Map<string, Promise<unknown>>();
	private readonly identities = new Map<string, string>();
	private readonly threadIds = new Map<string, string>();
	private readonly abandoning = new Set<string>();
	private readonly preempting = new Set<string>();
	private readonly ticketThreads = new Set<string>();
	private readonly legacyAtStartup = new Set<string>();
	private readonly recoveryHistoryNeeded = new Set<string>();
	private readonly listeners = new Map<string, Set<() => void>>();
	private readonly historyStates = new Map<string, string>();
	private readonly unsubscribe: () => void;
	private readonly unsubscribePerformance?: () => void;
	private closed = false;
	private stopping = 0;
	private stopRevision = 0;
	constructor(
		private readonly store: IAgentThreadStore,
		private readonly client: ICodexAgentClient,
		private readonly workspaces: IAgentWorkspaces,
		private readonly projects: IProjectService,
		private readonly access: IAccessService,
		private readonly generateId: () => string,
		private readonly now: () => Date,
		private readonly tracker: IAgentExecutionTracker,
		private readonly provider: () => InferenceProvider = () => ({ kind: "openai" }),
		private readonly history?: ITicketAgentHistory,
		private readonly performance?: IAgentPerformance,
		private readonly ticketOnly = false,
		private readonly wakeScheduler: () => void = () => {},
		private readonly standaloneAdmission?: IStandaloneAdmission,
		private readonly chatProviders?: Pick<IModelProviderService, "require" | "options">,
		private readonly previews?: Pick<WebPreviewState, "view">,
		private readonly presence?: IChatViewPresence,
		private readonly chatCompletions?: IChatCompletionRecorder,
	) {
		this.unsubscribePerformance = performance?.subscribe((codexId) => {
			const id = this.identities.get(codexId);
			if (id && !this.closed) for (const listener of this.listeners.get(id) ?? []) listener();
		});
		client.onUnknownTitle?.((codexId, title) => {
			const id = this.identities.get(codexId);
			if (!id || this.closed) return;
			void this.serialize(id, async () => {
				if (this.identities.get(codexId) !== id) return;
				const record = await this.require(id, true);
				if (record.managed || !record.codexId || record.codexId !== codexId) return;
				if (record.title === title) return;
				await this.store.update({ ...record, title });
				for (const listener of this.listeners.get(id) ?? []) listener();
			}).catch((err: unknown) => this.log.error({ err }, "Could not persist agent title"));
		});
		this.unsubscribe = client.subscribe((codexId, schedulingUpdate, completion) => {
			const id = this.identities.get(codexId);
			if (!id || this.closed) return;
			const observedAt = this.now().toISOString();
			// A synchronous hold keeps the view resident while the notification's persistence is queued.
			const release = client.holdThread?.(codexId) ?? (() => {});
			// Sample presence at receipt so delivery follows what the owner saw when Forge learned of the turn.
			const viewed = completion !== undefined && (this.presence?.active(id) ?? false);
			void this.serialize(id, async () => {
				if (this.identities.get(codexId) !== id) return;
				const record = await this.require(id, true);
				if (completion && !record.managed && !record.upstreamRecovery && !record.abandoned) {
					await this.chatCompletions
						?.recordChatCompletion(
							id,
							completion.turnId,
							observedAt,
							viewed ? { kind: "suppress" } : { kind: "deliver", excerpt: completion.answer },
						)
						.catch((err: unknown) => this.log.error({ err }, "Could not record chat completion"));
				}
				await this.persist(record, observedAt);
				if (schedulingUpdate && record.managed && !record.upstreamRecovery && !record.abandoned)
					this.wakeScheduler();
				for (const listener of this.listeners.get(id) ?? []) listener();
			})
				.catch((err: unknown) => this.log.error({ err }, "Could not persist agent activity"))
				.finally(release);
		});
	}
	async create(actor: Actor, projectId: string, input: CreateProjectChat | string): Promise<AgentView> {
		if (typeof input === "string") {
			if (this.ticketOnly) throw new AgentError("agent-not-found");
			return this.createThread(actor, projectId, input, false);
		}
		this.authorize(actor);
		const parsed = createProjectChatSchema.safeParse(input);
		if (!parsed.success) throw new AgentError("invalid-request");
		const admission = this.standaloneAdmission;
		const providers = this.chatProviders;
		if (!admission || !providers) throw new AgentError("agent-unavailable");
		const { providerId, text, ...settings } = parsed.data;
		await this.assertRepositoryReady(actor, projectId);
		const provider = await providers.require(actor, providerId);
		await admission.serialize(() => this.assertChatCapacity(actor, admission, providerId));
		const configuration = inferenceConfiguration(provider, settings.model);
		const catalog = await providers.options(actor, providerId, settings.model);
		if (!resolveAgentSettings(catalog, settings).supported) throw new AgentError("unsupported-settings");
		const { thread } = await admission.serialize(async () => {
			await this.assertChatCapacity(actor, admission, providerId);
			return this.createThread(
				actor,
				projectId,
				"New chat",
				false,
				undefined,
				undefined,
				{
					providerId,
					providerName: provider.name,
					configuration,
				},
				undefined,
				undefined,
				providerId,
			);
		});
		try {
			return await this.execute(
				actor,
				thread.id,
				text,
				settings,
				undefined,
				undefined,
				false,
				undefined,
				catalog,
			);
		} catch (cause) {
			if (cause instanceof StandaloneRecoveryError) throw cause;
			throw new StandaloneRecoveryError(thread.id, cause);
		}
	}
	async createTicketThread(
		actor: Actor,
		projectId: string,
		title: string,
		workspaceId?: string,
		allocated?: (workspaceId: string) => Promise<void>,
		snapshot?: ModelProviderSnapshot,
		role?: ManagedRole,
		ticketOwnership?: TicketThreadOwnership,
	): Promise<AgentView> {
		return this.createThread(
			actor,
			projectId,
			title,
			true,
			workspaceId,
			allocated,
			snapshot,
			role,
			undefined,
			undefined,
			ticketOwnership,
		);
	}
	async listTicketThreads(actor: Actor, ticketId: string, references: string[]): Promise<AgentThreadRecord[]> {
		this.authorize(actor);
		return this.store.listTicketThreads(ticketId, references);
	}
	async ticketThreadPreview(record: AgentThreadRecord) {
		if (!record.codexId) return [];
		try {
			return await this.client.readChatPreview?.(record.codexId);
		} catch (err) {
			if (!(err instanceof AgentError) || err.code !== "agent-unavailable") throw err;
			return undefined;
		}
	}
	async createRecoveryThread(
		actor: Actor,
		projectId: string,
		workspaceId: string,
		snapshot: ModelProviderSnapshot,
	): Promise<string> {
		const view = await this.createThread(
			actor,
			projectId,
			"Resolve upstream conflicts",
			true,
			workspaceId,
			undefined,
			snapshot,
			undefined,
			true,
		);
		return view.thread.id;
	}
	async dispatchRecovery(actor: Actor, id: string, text: string, snapshot: ModelProviderSnapshot) {
		const { model, reasoningEffort } = snapshot;
		let turnId: string | undefined;
		await this.execute(actor, id, text, { model, reasoningEffort }, undefined, undefined, true, (id) => {
			turnId = id;
		});
		return turnId;
	}
	async recoveryTurn(actor: Actor, id: string) {
		this.authorize(actor);
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (!record.upstreamRecovery) throw new AgentError("agent-conflict");
			return { status: record.status, turnId: record.turnId };
		});
	}
	async interruptRecovery(actor: Actor, id: string): Promise<void> {
		this.authorize(actor);
		await this.serialize(id, async () => {
			const record = await this.require(id);
			if (!record.upstreamRecovery) throw new AgentError("agent-conflict");
			if (["creating", "running", "waiting", "uncertain"].includes(record.status)) {
				const result = await this.reconcile(actor, record);
				if (result.state === "active") await this.client.interrupt(record.codexId!, result.turnId);
			}
		});
	}
	async list(actor: Actor, projectId: string, includeArchived = false): Promise<ProjectChatSummary[]> {
		this.authorize(actor);
		await this.projects.get(actor, projectId);
		const archived = new Set(await this.store.archived(projectId));
		const interactions = await this.store.interactions(projectId);
		return (await this.store.list(projectId))
			.filter(
				(record) =>
					!record.managed && record.projectId === projectId && archived.has(record.id) === includeArchived,
			)
			.sort((left, right) =>
				(interactions[right.id] ?? right.createdAt).localeCompare(interactions[left.id] ?? left.createdAt),
			)
			.map((record) => {
				const { id, projectId, title, createdAt, status, providerId, providerName } = this.publicThread(record);
				const attention = record.requests.length > 0;
				return projectChatSummarySchema.parse({
					id,
					projectId,
					title,
					createdAt,
					status,
					providerId,
					providerName,
					attention,
					working: !attention && isActive(status),
				});
			});
	}
	async archive(actor: Actor, projectId: string, id: string): Promise<void> {
		this.authorize(actor);
		await this.projects.get(actor, projectId);
		await this.serialize(id, async () => {
			const record = await this.require(id);
			if (record.managed || record.projectId !== projectId) throw new AgentError("agent-not-found");
			await this.store.archive(id);
		});
	}
	async get(actor: Actor, id: string): Promise<AgentView> {
		this.authorize(actor);
		return this.serialize(id, async () => this.view(await this.require(id)));
	}
	async updates(actor: Actor, id: string, cursor?: string): Promise<AgentUpdates> {
		this.authorize(actor);
		if (cursor !== undefined && !agentUpdatesCursorSchema.safeParse(cursor).success)
			throw new AgentError("invalid-request");
		return this.serialize(id, async () => {
			const record = await this.require(id);
			const delta = cursor === undefined ? undefined : await this.transcriptDelta(record, cursor);
			if (delta) return delta;
			const capture: { cursor?: string | null } = {};
			const view = await this.view(record, capture);
			return { kind: "snapshot" as const, cursor: capture.cursor ?? null, view };
		});
	}
	async assertPreview(actor: Actor, id: string, revision: number): Promise<void> {
		this.authorize(actor);
		const record = await this.require(id);
		const chatId = this.previewChatId(record);
		if (!chatId || this.previews?.view(chatId)?.revision !== revision) throw new AgentError("agent-not-found");
	}
	async viewPresence(actor: Actor, id: string, input: AgentChatViewPresence): Promise<void> {
		this.authorize(actor);
		const presence = this.presence;
		if (!presence) throw new AgentError("agent-unavailable");
		await this.serialize(id, async () => {
			const record = await this.require(id);
			// Only standalone project chats can be actively viewed.
			if (record.managed || record.upstreamRecovery) throw new AgentError("agent-not-found");
			presence.report(input.viewId, id, input.revision, input.active);
		});
	}
	previewChanged(id: string): void {
		if (!this.closed) for (const listener of this.listeners.get(id) ?? []) listener();
	}
	async options(actor: Actor, id: string): Promise<AgentOptions> {
		this.authorize(actor);
		const record = await this.require(id);
		const location = await this.workspaces.resolve(actor, record.workspaceId);
		return this.client.options(location.path, record.provider);
	}
	async catalogOptions(actor: Actor, threadId?: string): Promise<AgentOptions> {
		this.authorize(actor);
		const record = threadId ? await this.require(threadId) : undefined;
		return this.client.options(undefined, record?.provider ?? this.provider());
	}
	async assertRepositoryReady(actor: Actor, id: string): Promise<void> {
		this.authorize(actor);
		if ((await this.projects.get(actor, id)).status !== "ready") throw new AgentError("agent-conflict");
	}
	async files(actor: Actor, id: string, query: string): Promise<string[]> {
		this.authorize(actor);
		if (query.length > 500) throw new AgentError("invalid-request");
		const record = await this.require(id);
		const location = await this.workspaces.resolve(actor, record.workspaceId);
		if (!query) {
			const tree = await this.workspaces.tree(actor, record.workspaceId, "");
			return tree.entries
				.filter((entry) => entry.kind === "file")
				.slice(0, 100)
				.map((entry) => entry.path);
		}
		return this.client.files(location.path, query);
	}
	async send(
		actor: Actor,
		id: string,
		text: string,
		settings?: AgentSettings,
		feedback?: AgentPreviewFeedbackInput,
	): Promise<AgentView> {
		this.authorize(actor);
		if (
			!agentFollowUpSchema.safeParse({ text, ...settings, ...(feedback ? { previewFeedback: feedback } : {}) })
				.success
		)
			throw new AgentError("invalid-request");
		if ((await this.require(id)).managed) throw new AgentError("agent-conflict");
		const view = await this.execute(
			actor,
			id,
			text,
			settings,
			undefined,
			undefined,
			false,
			undefined,
			undefined,
			feedback,
		);
		await this.store
			.touch(id, this.now().toISOString())
			.catch((err: unknown) => this.log.error({ err }, "Could not persist chat interaction"));
		return view;
	}
	private async assertChatCapacity(actor: Actor, admission: IStandaloneAdmission, providerId: string): Promise<void> {
		const capacity = await admission.check(actor, providerId);
		if (!capacity.available) throw new StandaloneCapacityError(providerId, capacity.blockingTicket);
	}
	/** Ticket scheduler dispatch; the prompt is internal and can include a complete approved plan. */
	async dispatch(
		actor: Actor,
		id: string,
		text: string,
		ticket?: TicketUsageScope,
		allowed?: () => boolean,
		settings?: AgentSettings & { pinned?: true },
	): Promise<AgentView> {
		const { pinned, ...selection } = settings ?? {};
		return this.execute(actor, id, text, selection, ticket, allowed, pinned);
	}
	async verifyTicketWorkspace(actor: Actor, id: string): Promise<void> {
		this.authorize(actor);
		await this.serialize(id, async () => {
			const record = await this.require(id);
			if (!record.managed) throw new AgentError("agent-conflict");
			await this.ticketLocation(actor, record);
		});
	}
	private async ticketLocation(actor: Actor, record: Pick<AgentThreadRecord, "projectId" | "workspaceId">) {
		const location = await this.workspaces.resolve(actor, record.workspaceId, record.projectId);
		if (location.workspace.projectId !== record.projectId)
			throw new WorktreeRecoveryError("The task worktree belongs to a different repository.");
		return location;
	}
	async steer(actor: Actor, id: string, turnId: string, text: string): Promise<AgentView> {
		this.authorize(actor);
		if (!agentMessageSchema.safeParse({ text }).success) throw new AgentError("invalid-request");
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (
				record.abandoned
				|| this.abandoning.has(id)
				|| this.preempting.has(id)
				|| !record.managed
				|| record.upstreamRecovery
				|| !record.codexId
				|| record.turnId !== turnId
				|| record.status !== "running"
			)
				throw new AgentError("agent-conflict");
			const location = await this.workspaces.resolve(actor, record.workspaceId);
			if (location.workspace.projectId !== record.projectId) throw new AgentError("agent-conflict");
			if (this.stopping || this.abandoning.has(id) || this.preempting.has(id))
				throw new AgentError("agent-conflict");
			await this.client.steer(record.codexId, turnId, text.trim(), location.path);
			return this.sync(record);
		});
	}
	async remoteTestScope(
		actor: Actor,
		id: string,
		{
			tickets,
			workflows,
		}: {
			tickets: Pick<ITicketStore, "get">;
			workflows: Pick<ITicketWorkflowStore, "get" | "preemption">;
		},
	): Promise<RemoteTestScope | undefined> {
		this.authorize(actor);
		const record = await this.store.get(id);
		if (
			!record?.managed
			|| record.upstreamRecovery
			|| record.abandoned
			|| !record.codexId
			|| (record.managedRole ?? (await this.store.role?.(id))) !== "implementation"
		)
			return;
		// Older managed threads used the generated ticket title before ownership was stored separately.
		const ticketId =
			record.ticketOwnership?.ticketId ?? /^(TASK-[1-9]\d{0,14}) implementation$/u.exec(record.title)?.[1];
		if (!ticketId) return;
		const location = await this.workspaces.resolve(actor, record.workspaceId).catch(() => undefined);
		if (!location || location.workspace.status !== "ready" || location.workspace.projectId !== record.projectId)
			return;
		const [ticket, workflow, preemption] = await Promise.all([
			tickets.get(ticketId),
			workflows.get(ticketId),
			workflows.preemption(),
		]);
		if (
			ticket?.status !== "in-progress"
			|| ticket.archivedAt
			|| workflow?.implementerId !== id
			|| workflow.workspaceId !== record.workspaceId
			|| (workflow.executionRepositoryId ?? ticket.projectId) !== record.projectId
			|| (workflow.phase !== "implementation" && workflow.phase !== "rebase")
			|| (workflow.state !== "running" && workflow.state !== "dispatching")
			|| workflow.context?.stage === "report"
			|| workflow.reportRetrySourceTurnId
			|| preemption?.ticketId === ticketId
			|| this.stopping
			|| this.abandoning.has(id)
			|| this.preempting.has(id)
		)
			return;
		const runtime = this.client.readMetadata?.(record.codexId) ?? this.client.read(record.codexId);
		if (
			(runtime.status !== "running" && runtime.status !== "waiting")
			|| !runtime.turnId
			|| runtime.turnId === workflow.previousTurnId
			|| (workflow.turnId && runtime.turnId !== workflow.turnId)
		)
			return;
		return { threadId: id, ticketId, projectId: record.projectId, worktreePath: location.path };
	}
	async plan(actor: Actor, id: string, turnId: string): Promise<string | undefined> {
		this.authorize(actor);
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (!record.managed || !record.codexId) throw new AgentError("agent-conflict");
			const runtime = await this.readRuntime(record.codexId);
			return runtime.status === "completed" && runtime.turnId === turnId ? runtime.plan : undefined;
		});
	}
	async finalAnswer(actor: Actor, id: string, turnId: string): Promise<string | undefined> {
		this.authorize(actor);
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (!record.managed || !record.codexId) throw new AgentError("agent-conflict");
			const runtime = await this.readRuntime(record.codexId);
			if (runtime.status !== "completed" || runtime.turnId !== turnId) return undefined;
			return runtime.finalAnswer?.trim()
				? runtime.finalAnswer
				: runtime.terminalItem?.turnId === turnId
					? runtime.terminalItem.text
					: undefined;
		});
	}
	async contextSample(actor: Actor, id: string, turnId: string) {
		this.authorize(actor);
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (!record.managed || !record.codexId) throw new AgentError("agent-conflict");
			return this.client.contextSample?.(record.codexId, turnId);
		});
	}
	/** Ref-counts protection for a settled managed view; the release is idempotent and tolerates an unknown thread. */
	holdThread(id: string): () => void {
		const codexId = this.threadIds.get(id);
		if (!codexId || this.closed) return () => {};
		return this.client.holdThread?.(codexId) ?? (() => {});
	}
	/** Records the Codex-to-record identity pair used to route notifications and holds. */
	private rememberIdentity(codexId: string, id: string): void {
		this.identities.set(codexId, id);
		this.threadIds.set(id, codexId);
	}
	/** Reads the live view, reloading bounded persistent history after cache eviction. Propagates failures. */
	private async readRuntime(codexId: string): Promise<AgentRuntimeView> {
		try {
			return this.client.read(codexId);
		} catch (err) {
			if (!(err instanceof AgentError) || err.code !== "agent-unavailable") throw err;
			await this.client.loadHistory(codexId);
			return this.client.read(codexId);
		}
	}
	private async execute(
		actor: Actor,
		id: string,
		text: string,
		settings?: AgentSettings,
		ticket?: TicketUsageScope,
		allowed?: () => boolean,
		pinned = false,
		recovery?: (turnId: string | undefined) => void,
		firstChatCatalog?: AgentOptions,
		feedback?: AgentPreviewFeedbackInput,
	): Promise<AgentView> {
		this.authorize(actor);
		const input = z.object({ text: z.string().trim().max(64000) }).safeParse({ text });
		if (!input.success || (!feedback && !input.data.text)) throw new AgentError("invalid-request");
		const revision = this.stopRevision;
		const view = await this.serialize(id, async () => {
			const record = await this.require(id);
			// Review threads must reach the runtime with the enforced read-only role.
			const review = record.managedRole === "code-review";
			const runtimeRole = this.runtimeRole(record);
			if (Boolean(record.upstreamRecovery) !== Boolean(recovery) || (recovery && record.status !== "idle"))
				throw new AgentError("agent-conflict");
			if (record.abandoned || this.abandoning.has(id)) throw new AgentError("agent-conflict");
			const bulkStoppable = record.managed || !this.ticketOnly;
			if (bulkStoppable && (this.stopping || revision !== this.stopRevision)) {
				this.tracker.observe(id, record.status);
				throw new AgentError("agent-capacity");
			}
			const previousStatus = firstChatCatalog ? "idle" : record.status;
			if (!firstChatCatalog && (isActive(record.status) || record.capacityProviderId))
				throw new AgentError("agent-conflict");
			const selection = agentSettingsSchema.safeParse(
				settings ?? {
					model: record.model,
					reasoningEffort: record.reasoningEffort,
					permissions: record.permissions,
				},
			);
			if (!selection.success) throw new AgentError("invalid-request");
			const admission = record.managed ? undefined : this.standaloneAdmission;
			if (admission && !firstChatCatalog) {
				await admission.serialize(async () => {
					const providerId = await admission.providerId(record);
					if (!providerId) throw new ModelProviderError("provider-required");
					await this.assertChatCapacity(actor, admission, providerId);
					await this.store.update(
						{ ...record, capacityProviderId: providerId, status: "creating" },
						undefined,
						true,
					);
					record.capacityProviderId = providerId;
					delete record.capacityClaimReleased;
					record.status = "creating";
				});
			}
			let contactedRuntime = false;
			let mayHaveActiveTurn = false;
			const recordOwner =
				record.managed && !record.upstreamRecovery && this.client.executionState
					? async (owner: string) => {
							record.executionOwner = owner;
							await this.store.update(record);
						}
					: undefined;
			try {
				const catalog =
					firstChatCatalog
					?? (await this.client.options(undefined, record.provider).catch((cause: unknown) => {
						throw new AgentCatalogError(cause);
					}));
				const resolved = resolveAgentSettings(catalog, selection.data);
				if (!resolved.supported) throw new AgentError("unsupported-settings");
				if (allowed && !allowed()) throw new AgentError("agent-capacity");
				if (bulkStoppable) this.tracker.claim(id);
				record.model = selection.data.model;
				record.reasoningEffort = selection.data.reasoningEffort;
				record.permissions = selection.data.permissions;
				const location = ticket
					? await this.ticketLocation(actor, record).catch((cause: unknown) => {
							if (!(cause instanceof WorkspaceError)) throw cause;
							throw new TurnDispatchRejected(
								cause instanceof WorktreeRecoveryError
									? cause.message
									: "The task worktree could not be verified.",
								{ cause },
							);
						})
					: await this.workspaces.resolve(actor, record.workspaceId);
				if (!record.managed && location.workspace.projectId !== record.projectId)
					throw new AgentError("agent-conflict");
				contactedRuntime = true;
				if (record.codexId) {
					const runtime = await this.client.resume(
						record.codexId,
						location.path,
						this.runtimeProvider(record),
						record.projectId,
						this.previewChatId(record),
						...runtimeRole,
					);
					this.rememberIdentity(record.codexId, id);
					if (!record.managed) record.title = runtime.displayTitle ?? record.title;
					if (isActive(runtime.status)) {
						mayHaveActiveTurn = true;
						throw new AgentError("agent-conflict");
					}
				}
				if (recordOwner) record.executionOwner = null;
				if (!record.codexId) {
					record.status = "creating";
					await this.store.update(record);
					record.codexId = await this.client.start(
						location.path,
						this.runtimeProvider(record),
						record.projectId,
						this.previewChatId(record),
						...(recordOwner || runtimeRole.length ? [recordOwner] : []),
						...runtimeRole,
					);
					this.rememberIdentity(record.codexId, id);
					if (!record.managed) record.title = this.client.read(record.codexId).displayTitle ?? record.title;
				}
				record.status = "running";
				await this.store.update(record);
				// A fresh dispatch reopens the preempted thread for steering and replies.
				this.preempting.delete(id);
				if (
					this.abandoning.has(id)
					|| (bulkStoppable && (this.stopping || revision !== this.stopRevision))
					|| (allowed && !allowed())
				) {
					record.status = previousStatus;
					await this.saveExecution(record, record);
					if (bulkStoppable) this.tracker.observe(id, previousStatus);
					return undefined;
				}
				mayHaveActiveTurn = true;
				await this.client.send(
					record.codexId,
					location.path,
					input.data.text,
					{
						model: resolved.model?.id,
						reasoningEffort: pinned ? selection.data.reasoningEffort : resolved.reasoningEffort,
						permissions: selection.data.permissions,
					},
					ticket
						? { projectId: record.projectId, providerId: record.providerId, ...ticket }
						: record.managed
							? undefined
							: { projectId: record.projectId, providerId: record.providerId, phase: "chat" },
					recordOwner,
					feedback,
					...(review ? [record.managedRole] : []),
				);
				if (recovery) recovery(this.client.read(record.codexId).turnId);
				if (!admission) return await this.sync(record);
			} catch (cause) {
				if (ticket && cause instanceof TurnDispatchRejected && contactedRuntime) {
					await this.sync(record);
					throw cause;
				}
				if (record.capacityProviderId && !mayHaveActiveTurn) {
					record.status = previousStatus;
					await this.saveExecution(record, record);
					if (bulkStoppable) this.tracker.observe(id, previousStatus);
					throw cause;
				}
				if (!contactedRuntime) {
					if (bulkStoppable) this.tracker.observe(id, record.status);
					throw cause;
				}
				record.status = "uncertain";
				if (bulkStoppable) this.tracker.observe(id, "uncertain");
				await this.store.update(record);
				if (!record.managed && record.providerId) throw new StandaloneRecoveryError(id, cause);
				throw cause;
			}
			// A view failure after settlement must not restore a released claim.
			try {
				return await this.sync(record);
			} catch (cause) {
				if (!record.managed && record.providerId) throw new StandaloneRecoveryError(id, cause);
				throw cause;
			}
		});
		if (!view) throw new AgentError("agent-capacity");
		return view;
	}
	async resume(actor: Actor, id: string, input?: AgentResume): Promise<AgentView> {
		this.authorize(actor);
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (!record.codexId) {
				if (record.status === "idle") return this.view(record);
				throw new AgentError("agent-conflict");
			}
			if (record.upstreamRecovery) {
				if (this.recoveryHistoryNeeded.has(id) || !this.identities.has(record.codexId)) {
					await this.client.loadHistory(record.codexId);
					this.recoveryHistoryNeeded.delete(id);
					this.rememberIdentity(record.codexId, id);
				}
				return this.view(record);
			}
			const workspace =
				!record.abandoned && (record.managed || input?.retry)
					? await this.workspaces.get(actor, record.workspaceId, false)
					: undefined;
			if (record.abandoned || (record.managed && workspace?.status === "archived")) {
				await this.client.loadHistory(record.codexId);
				this.rememberIdentity(record.codexId, id);
				return this.view(record);
			}
			if (input?.retry && workspace?.status === "failed") await this.workspaces.retry(actor, record.workspaceId);
			const location = record.managed
				? await this.ticketLocation(actor, record)
				: await this.workspaces.resolve(actor, record.workspaceId);
			await this.client.resume(
				record.codexId,
				location.path,
				this.runtimeProvider(record),
				record.projectId,
				this.previewChatId(record),
				...this.runtimeRole(record),
			);
			this.rememberIdentity(record.codexId, id);
			const view = await this.sync(record);
			if (!input?.retry || view.thread.status !== "uncertain") return view;
			await this.reconcile(actor, await this.require(id));
			return this.view(await this.require(id));
		});
	}
	async interrupt(actor: Actor, id: string): Promise<AgentView> {
		this.authorize(actor);
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (
				record.upstreamRecovery
				|| !record.codexId
				|| !record.turnId
				|| !["running", "waiting"].includes(record.status)
			)
				throw new AgentError("agent-conflict");
			await this.client.interrupt(record.codexId, record.turnId);
			return this.sync(record);
		});
	}
	async stopAll(actor: Actor): Promise<{ requested: number; recovered: number; failed: number }> {
		this.authorize(actor);
		this.stopping++;
		this.stopRevision++;
		try {
			const results = await Promise.allSettled(
				this.tracker.activeIds().map((id) =>
					this.serialize(id, async () => {
						const record = await this.require(id);
						if (!["creating", "uncertain", "running", "waiting"].includes(record.status)) {
							this.tracker.observe(id, record.status);
							return { requested: 0, recovered: 0, failed: 0 };
						}
						const result = await this.reconcile(actor, record);
						if (result.state !== "active") return { requested: 0, recovered: 1, failed: 0 };
						await this.client.interrupt(record.codexId!, result.turnId);
						// An acknowledgment is not evidence of termination.
						try {
							if (
								["completed", "failed", "interrupted"].includes(
									this.client.read(record.codexId!).status,
								)
							) {
								await this.sync(await this.require(id));
								return { requested: 1, recovered: 1, failed: 0 };
							}
							const after = await this.reconcile(actor, await this.require(id));
							return {
								requested: 1,
								recovered: after.state === "active" ? 0 : 1,
								failed: after.state === "active" ? 1 : 0,
							};
						} catch {
							return { requested: 1, recovered: 0, failed: 1 };
						}
					}).catch((err: unknown) => {
						this.log.warn({ err, threadId: id }, "Could not interrupt agent");
						throw err;
					}),
				),
			);
			return {
				requested: results.reduce(
					(n, result) => n + (result.status === "fulfilled" ? result.value.requested : 0),
					0,
				),
				recovered: results.reduce(
					(n, result) => n + (result.status === "fulfilled" ? result.value.recovered : 0),
					0,
				),
				failed: results.reduce((n, result) => n + (result.status === "fulfilled" ? result.value.failed : 1), 0),
			};
		} finally {
			this.stopping--;
		}
	}
	async stopTicket(
		actor: Actor,
		ids: string[],
		report?: (id: string, reason: TicketStopReason) => void,
	): Promise<boolean> {
		this.authorize(actor);
		for (const id of ids) if (this.ticketThreads.has(id)) this.abandoning.add(id);
		const settled = await Promise.all(
			ids.map((id) =>
				this.serialize(id, async () => {
					let record = await this.require(id);
					if (!record.managed || record.upstreamRecovery) throw new AgentError("agent-conflict");
					this.abandoning.add(id);
					if (!record.abandoned) {
						record = { ...record, abandoned: true, requests: [] };
						await this.store.update(record);
					}
					if (!isActive(record.status)) {
						this.tracker.observe(id, record.status);
						return true;
					}
					const result = await this.interruptTicketExecution(actor, record, { captureFailureReason: true });
					if (result === "owner-terminated") {
						await this.settleAbandoned(record);
						return true;
					}
					if (result === "settled") return true;
					report?.(id, result);
					return false;
				}).catch(() => {
					report?.(id, "agent-record-unavailable");
					return false;
				}),
			),
		);
		return settled.every(Boolean);
	}
	/**
	 * P0 preemption: reconcile and interrupt the victim thread, but keep the record, requests, and
	 * thread usable for continuation. Blocks replies and steering until a fresh dispatch clears it.
	 */
	async preemptTicket(actor: Actor, id: string): Promise<boolean> {
		this.authorize(actor);
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (!record.managed || record.upstreamRecovery) throw new AgentError("agent-conflict");
			this.preempting.add(id);
			if (!isActive(record.status)) return true;
			const result = await this.interruptTicketExecution(actor, record);
			return result === "settled" || result === "owner-terminated";
		}).catch(() => false);
	}
	private async interruptTicketExecution(
		actor: Actor,
		record: AgentThreadRecord,
		{ captureFailureReason = false } = {},
	): Promise<"settled" | "owner-terminated" | TicketStopReason> {
		let owner = record.executionOwner;
		const ownership = owner
			? this.client.executionState?.(owner)
			: this.legacyAtStartup.has(record.id)
				? this.client.executionState?.()
				: undefined;
		if (owner === null || ownership === "terminated") return "owner-terminated";
		if (owner && ownership !== "current") return "ownership-unverified";
		if (owner && !record.codexId) return "creation-unconfirmed";
		const reconcile = async (current: AgentThreadRecord) => {
			const path = current.codexId
				? await this.workspaces.resolve(actor, current.workspaceId).then(
						(location) => location.path,
						() => undefined,
					)
				: undefined;
			if (current.codexId && !path) return "workspace-unavailable" as const;
			let reason: TicketStopReason = "execution-unavailable";
			try {
				return await this.reconcile(actor, current, {
					path,
					unverifiedLegacy: this.client.executionState !== undefined && owner === undefined,
					owner: owner ?? undefined,
					onActiveOwner: (newOwner) => {
						owner = newOwner;
						current.executionOwner = newOwner;
					},
					report: captureFailureReason
						? (failure) => {
								reason = failure;
							}
						: undefined,
				});
			} catch {
				return reason;
			}
		};
		const result = await reconcile(record);
		if (typeof result === "string") return result;
		if (result.state !== "active") return "settled";
		try {
			await this.client.interrupt(record.codexId!, result.turnId, ...(owner ? [owner] : []));
		} catch {
			return "interrupt-unavailable";
		}
		// Keep the slot until reconciliation proves termination, even after acknowledgment.
		const after = await reconcile(await this.require(record.id));
		if (typeof after === "string") return after;
		return after.state === "active" ? "turn-active" : "settled";
	}
	async reply(actor: Actor, id: string, input: AgentReply): Promise<AgentView> {
		this.authorize(actor);
		return this.serialize(id, async () => {
			const record = await this.require(id);
			if (
				record.upstreamRecovery
				|| record.abandoned
				|| this.abandoning.has(id)
				|| this.preempting.has(id)
				|| !record.codexId
				|| record.status !== "waiting"
			)
				throw new AgentError("agent-conflict");
			await this.workspaces.resolve(actor, record.workspaceId);
			if (this.abandoning.has(id)) throw new AgentError("agent-conflict");
			this.client.reply(record.codexId, input);
			if (!record.managed)
				await this.store
					.touch(id, this.now().toISOString())
					.catch((err: unknown) => this.log.error({ err }, "Could not persist chat interaction"));
			return this.sync(record);
		});
	}
	async subscribe(actor: Actor, id: string, listener: () => void): Promise<() => void> {
		this.authorize(actor);
		await this.require(id);
		const listeners = this.listeners.get(id) ?? new Set();
		this.listeners.set(id, listeners);
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (!listeners.size) this.listeners.delete(id);
		};
	}
	async shutdown(): Promise<void> {
		this.closed = true;
		this.unsubscribe();
		this.unsubscribePerformance?.();
		await Promise.allSettled([...this.queues.values()]);
		this.listeners.clear();
	}
	/** Reserve persisted active executions before HTTP accepts messages; no runtime RPCs. */
	async seed(actor: Actor, ticketThreadIds: ReadonlySet<string> = new Set()): Promise<void> {
		this.authorize(actor);
		const records = await this.store.listForRecovery(ticketThreadIds);
		for (const record of records) {
			if (
				!record.managed
				&& !record.capacityProviderId
				&& !record.capacityClaimReleased
				&& isActive(record.status)
				&& this.standaloneAdmission
			) {
				const providerId = await this.standaloneAdmission.providerId(record);
				if (providerId) await this.store.update({ ...record, capacityProviderId: providerId });
			}
			if (this.ticketOnly && !record.managed) continue;
			this.tracker.observe(record.id, record.status);
			if (record.managed && !record.upstreamRecovery) this.ticketThreads.add(record.id);
			if (record.managed && !record.upstreamRecovery && record.executionOwner === undefined)
				this.legacyAtStartup.add(record.id);
			if (record.upstreamRecovery && record.codexId) this.recoveryHistoryNeeded.add(record.id);
		}
	}
	/** Background reconciliation never replays a turn; unavailable executions remain tracked. */
	async recover(
		actor: Actor,
		{
			ticketThreadIds = new Set<string>(),
			stopping = new Set<string>(),
		}: {
			ticketThreadIds?: ReadonlySet<string>;
			stopping?: ReadonlySet<string>;
		} = {},
	): Promise<void> {
		this.authorize(actor);
		const records = await this.store.listForRecovery(ticketThreadIds);
		for (const record of records) {
			if (
				record.upstreamRecovery
				|| record.abandoned
				|| stopping.has(record.id)
				|| record.status !== "uncertain"
				|| (this.ticketOnly && !record.managed && !record.capacityProviderId && !record.capacityClaimReleased)
			)
				continue;
			try {
				await this.serialize(record.id, async () => {
					const current = await this.require(record.id, true);
					if (current.status === "uncertain" && !current.abandoned && !this.abandoning.has(current.id))
						await this.reconcile(actor, current);
				});
			} catch (err) {
				this.log.error(
					{ err, threadId: record.id },
					"Agent reconciliation failed; retaining execution tracking",
				);
			}
		}
	}
	private async settleAbandoned(record: AgentThreadRecord): Promise<void> {
		await this.saveExecution(record, { ...record, status: "interrupted", requests: [] });
		this.identities.delete(record.codexId ?? "");
		this.threadIds.delete(record.id);
		this.tracker.observe(record.id, "interrupted");
		for (const listener of this.listeners.get(record.id) ?? []) listener();
	}
	private async reconcile(
		actor: Actor,
		record: AgentThreadRecord,
		cancellation?: ReconciliationOptions & { path?: string },
	) {
		const owner = record.managed ? record.executionOwner : undefined;
		const ownership = owner ? this.client.executionState?.(owner) : undefined;
		const execution = cancellation ?? (ownership === "current" && owner ? { owner } : undefined);
		const runtimeRole = this.runtimeRole(record);
		if (!cancellation && owner && ownership === "unknown") throw new AgentError("agent-unavailable");
		const path = cancellation
			? cancellation.path
			: record.codexId
				? (await this.workspaces.resolve(actor, record.workspaceId)).path
				: undefined;
		// A standalone turn cannot be dispatched before its Codex ID is persisted.
		const result =
			!record.codexId && (record.capacityProviderId || (!cancellation && ownership === "terminated"))
				? { state: "inactive" as const }
				: !record.codexId && owner
					? { state: "unavailable" as const }
					: await this.client.reconcile(
							record.codexId,
							path,
							this.runtimeProvider(record),
							record.projectId,
							this.previewChatId(record),
							...(execution || runtimeRole.length ? [execution] : []),
							...runtimeRole,
						);
		if (result.state === "unavailable" || (cancellation?.unverifiedLegacy && result.state !== "active"))
			throw new AgentError("agent-unavailable");
		if (record.codexId) this.rememberIdentity(record.codexId, record.id);
		const updated: AgentThreadRecord = this.turnStart(
			record,
			result.state === "active"
				? { ...record, status: "running", turnId: result.turnId, requests: [] }
				: { ...record, status: "interrupted", requests: [] },
		);
		if (!record.managed && record.codexId && result.state !== "missing") {
			try {
				updated.title = this.client.read(record.codexId)?.displayTitle ?? record.title;
			} catch {}
		}
		await this.saveExecution(record, updated);
		if (record.managed || !this.ticketOnly) this.tracker.observe(record.id, updated.status);
		for (const listener of this.listeners.get(record.id) ?? []) listener();
		return result;
	}
	private async createThread(
		actor: Actor,
		projectId: string,
		title: string,
		managed: boolean,
		workspaceId?: string,
		allocated?: (workspaceId: string) => Promise<void>,
		snapshot?: ModelProviderSnapshot,
		role?: ManagedRole,
		upstreamRecovery?: true,
		capacityProviderId?: string,
		ticketOwnership?: TicketThreadOwnership,
	): Promise<AgentView> {
		this.authorize(actor);
		if (this.ticketOnly && !snapshot) throw new ModelProviderError("provider-required");
		const input = createAgentSchema.shape.title.safeParse(title);
		if (!input.success) throw new AgentError("invalid-request");
		const id = this.generateId();
		return this.serialize(id, async () => {
			if (workspaceId && managed && (await this.workspaces.get(actor, workspaceId, false)).status === "failed")
				await this.workspaces.retry(actor, workspaceId);
			const workspace = workspaceId
				? (managed && !upstreamRecovery
						? await this.ticketLocation(actor, { projectId, workspaceId })
						: await this.workspaces.resolve(actor, workspaceId)
					).workspace
				: await this.workspaces.create(actor, projectId, { name: input.data }, allocated);
			if (workspace.projectId !== projectId) throw new AgentError("agent-conflict");
			const record: AgentThreadRecord = {
				id,
				projectId,
				workspaceId: workspace.id,
				title: input.data,
				createdAt: this.now().toISOString(),
				status: capacityProviderId ? "creating" : "idle",
				capacityProviderId,
				requests: [],
				managed,
				managedRole: role,
				ticketOwnership,
				upstreamRecovery,
				provider: snapshot?.configuration ?? this.provider(),
				providerId: snapshot?.providerId,
				providerName: snapshot?.providerName,
			};
			await this.store.insert(record);
			if (managed && !upstreamRecovery) this.ticketThreads.add(id);
			return this.view(record);
		});
	}
	private authorize(actor: Actor): void {
		this.access.assertOwner(actor);
		if (this.closed) throw new AgentError("agent-unavailable");
	}
	private async require(id: string, allowStandalone = false): Promise<AgentThreadRecord> {
		const record = await this.store.get(id);
		if (!record || (this.ticketOnly && !record.managed && !allowStandalone && !this.chatProviders))
			throw new AgentError("agent-not-found");
		if (record.managed && !record.managedRole && !record.upstreamRecovery) {
			const role = await this.store.role?.(id);
			if (role) {
				record.managedRole = role;
				await this.store.update(record);
			}
		}
		return record;
	}
	private runtimeProvider(record: AgentThreadRecord): InferenceProvider | undefined {
		if (record.managedRole !== "implementation" || !record.provider) return record.provider;
		const { compactionThresholdTokens: _threshold, ...provider } = record.provider;
		return provider;
	}
	private previewChatId(record: AgentThreadRecord): string | undefined {
		return !record.managed && record.projectId ? record.id : undefined;
	}
	private runtimeRole(record: AgentThreadRecord): [] | [CodexThreadRole] {
		if (!record.managed || record.upstreamRecovery) return [];
		if (record.managedRole === "implementation") return [{ role: "implementation", threadId: record.id }];
		return record.managedRole === "code-review" ? ["code-review"] : [];
	}
	/** A new Codex turn starts the client-observed prefill clock; the same turn keeps its original start. */
	private turnStart(previous: AgentThreadRecord, updated: AgentThreadRecord): AgentThreadRecord {
		return updated.turnId && updated.turnId !== previous.turnId
			? { ...updated, turnStartedAt: this.now().getTime() }
			: updated;
	}
	private publicThread(record: AgentThreadRecord): AgentThread {
		const {
			codexId: _codexId,
			executionOwner: _executionOwner,
			managed: _managed,
			managedRole: _role,
			ticketOwnership: _ticketOwnership,
			upstreamRecovery: _upstreamRecovery,
			provider: _provider,
			abandoned: _abandoned,
			requests: _requests,
			contextWindow: _contextWindow,
			capacityProviderId: _capacityProviderId,
			capacityClaimReleased: _capacityClaimReleased,
			...thread
		} = record;
		return record.upstreamRecovery ? { ...thread, turnId: undefined } : thread;
	}
	private async view(record: AgentThreadRecord, capture?: { cursor?: string | null }): Promise<AgentView> {
		let runtime;
		try {
			if (record.codexId && this.identities.has(record.codexId)) runtime = await this.readRuntime(record.codexId);
		} catch {}
		// Capture the transcript cursor synchronously so it pairs with the cloned items.
		if (capture) capture.cursor = this.cursorString(record);
		const thread = this.publicThread(record);
		const performance =
			record.codexId && thread.turnId ? await this.performance?.read(record.codexId, thread.turnId) : undefined;
		const chatId = this.previewChatId(record);
		const preview = chatId ? this.previews?.view(chatId) : undefined;
		const metadata = this.metadataProjection(record, runtime, performance, preview);
		return {
			...metadata,
			items: record.upstreamRecovery
				? (runtime?.items ?? []).map((item, index) => {
						// Raw tool output can contain configuration, absolute paths or credentials.
						if (item.role === "activity")
							return { ...item, id: String(index), title: "Tool activity", text: item.status ?? "" };
						let text = item.text
							.replace(/\b(?:https?|ssh|file):\/\/[^\s`"'<>]+/gu, "[private URL]")
							.replace(/(^|[\s`"'(=])\/(?!\/)[^\s`"'<>),]+/gu, "$1[private path]");
						for (const identifier of [record.codexId, record.turnId]) {
							if (identifier) text = text.replaceAll(identifier, "[private ID]");
						}
						return { ...item, id: String(index), text };
					})
				: (runtime?.items ?? []),
		};
	}
	/** The non-item fields of an AgentView, shared by full views and incremental deltas. */
	private metadataProjection(
		record: AgentThreadRecord,
		runtime: AgentRuntimeMetadata | undefined,
		performance?: AgentPerformance,
		preview?: AgentPreview,
	): AgentViewMetadata {
		const thread = this.publicThread(record);
		const contextWindow = runtime?.contextWindow ?? record.contextWindow;
		return {
			thread: {
				...thread,
				providerName:
					thread.providerName ?? (record.provider?.kind === "ollama" ? "Ollama (legacy)" : "OpenAI (legacy)"),
			},
			requests: record.upstreamRecovery ? [] : (runtime?.requests ?? record.requests),
			truncated: runtime?.truncated ?? false,
			...(preview && { preview }),
			...(contextWindow && { contextWindow }),
			...(record.provider?.compactionThresholdTokens !== undefined && {
				compactionThresholdTokens: record.provider.compactionThresholdTokens,
			}),
			...(performance && { performance }),
			...(thread.status === "failed" && runtime?.turnFailure && { turnFailure: runtime.turnFailure }),
		};
	}
	/** Binds a browser cursor to the public chat and live transcript generation; null for snapshot-only views. */
	private cursorString(record: AgentThreadRecord): string | null {
		if (record.upstreamRecovery || !record.codexId || !this.identities.has(record.codexId)) return null;
		const cursor = this.client.transcriptCursor?.(record.codexId);
		return cursor ? `1:${record.id}:${cursor.generation}:${cursor.revision}` : null;
	}
	/** Persists runtime-derived record fields without cloning or building transcript items. */
	private async persist(record: AgentThreadRecord, observedAt?: string): Promise<AgentThreadRecord> {
		if (!record.codexId) return record;
		const runtime = this.client.readMetadata?.(record.codexId) ?? this.client.read(record.codexId);
		const title = record.managed ? record.title : (runtime.displayTitle ?? record.title);
		// A persisted terminal outcome survives an unloaded runtime/history snapshot.
		if (["completed", "failed", "interrupted"].includes(record.status) && runtime.status === "uncertain") {
			const updated = { ...record, title };
			if (title !== record.title) await this.store.update(updated, observedAt);
			await this.recordHistory(updated);
			return updated;
		}
		const updated = this.turnStart(record, {
			...record,
			title,
			status: runtime.status,
			turnId: runtime.turnId,
			requests: runtime.requests,
			contextWindow: runtime.contextWindow ?? record.contextWindow,
		});
		await this.recordHistory(updated, runtime.turnFailure);
		if (JSON.stringify(updated) !== JSON.stringify(record)) {
			await this.saveExecution(record, updated, observedAt);
		}
		if (record.managed || !this.ticketOnly) this.tracker.observe(record.id, runtime.status);
		return updated;
	}
	/** Returns undefined whenever a fresh snapshot is the correct response: missing, stale, expired or wrong-chat cursor. */
	private async transcriptDelta(record: AgentThreadRecord, cursor: string): Promise<AgentUpdates | undefined> {
		if (record.upstreamRecovery || !record.codexId || !this.identities.has(record.codexId)) return undefined;
		if (!this.client.readUpdates || !this.client.readMetadata || !this.client.transcriptCursor) return undefined;
		// The cursor syntax was validated by agentUpdatesCursorSchema before this point.
		const [, chatId, generation, revision] = cursor.split(":");
		if (chatId !== record.id) return undefined;
		const current = this.client.transcriptCursor(record.codexId);
		if (!current || current.generation !== Number(generation) || current.revision < Number(revision))
			return undefined;
		try {
			const updated = await this.persist(record);
			// Capture the transcript payload and its cursor together, before any await.
			const transcript = this.client.readUpdates(record.codexId, {
				generation: current.generation,
				revision: Number(revision),
			});
			const next = this.client.transcriptCursor(record.codexId);
			if (!next) throw new AgentError("agent-unavailable");
			const runtime = this.client.readMetadata(record.codexId);
			const thread = this.publicThread(updated);
			const performance = thread.turnId ? await this.performance?.read(record.codexId, thread.turnId) : undefined;
			const previewChatId = this.previewChatId(updated);
			const preview = previewChatId ? this.previews?.view(previewChatId) : undefined;
			return {
				kind: "delta",
				base: cursor,
				cursor: `1:${record.id}:${next.generation}:${next.revision}`,
				metadata: this.metadataProjection(updated, runtime, performance, preview),
				removed: transcript.removed,
				upserts: transcript.upserts,
			};
		} catch {
			return undefined;
		}
	}
	private async sync(record: AgentThreadRecord, observedAt?: string): Promise<AgentView> {
		if (record.codexId) {
			const runtime = await this.readRuntime(record.codexId);
			const title = record.managed ? record.title : (runtime.displayTitle ?? record.title);
			// A persisted terminal outcome survives an unloaded runtime/history snapshot.
			if (["completed", "failed", "interrupted"].includes(record.status) && runtime.status === "uncertain") {
				const updated = { ...record, title };
				if (title !== record.title) await this.store.update(updated, observedAt);
				await this.recordHistory(updated);
				return this.view(updated);
			}
			const updated = this.turnStart(record, {
				...record,
				title,
				status: runtime.status,
				turnId: runtime.turnId,
				requests: runtime.requests,
				contextWindow: runtime.contextWindow ?? record.contextWindow,
			});
			await this.recordHistory(updated, runtime.turnFailure);
			if (JSON.stringify(updated) !== JSON.stringify(record)) {
				await this.saveExecution(record, updated, observedAt);
			}
			if (record.managed || !this.ticketOnly) this.tracker.observe(record.id, runtime.status);
			return this.view(updated);
		}
		return this.view(record);
	}
	private async saveExecution(record: AgentThreadRecord, updated: AgentThreadRecord, observedAt?: string) {
		const released = record.capacityProviderId && !isActive(updated.status);
		await this.store.update(released ? { ...updated, capacityProviderId: undefined } : updated, observedAt);
		if (released) this.wakeScheduler();
	}
	private async recordHistory(record: AgentThreadRecord, failure?: AgentTurnFailure): Promise<void> {
		if (!this.history || !record.managed || record.upstreamRecovery || record.abandoned) return;
		const state = JSON.stringify([record.turnId, record.status, failure]);
		if (this.historyStates.get(record.id) === state) return;
		await this.history.observe(record, failure);
		this.historyStates.set(record.id, state);
	}
	private serialize<T>(id: string, operation: () => Promise<T>): Promise<T> {
		const result = (this.queues.get(id) ?? Promise.resolve()).catch(() => {}).then(operation);
		this.queues.set(id, result);
		void result
			.finally(() => {
				if (this.queues.get(id) === result) this.queues.delete(id);
			})
			.catch(() => {});
		return result;
	}
}

import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import {
	agentUpdatesSchema,
	agentViewSchema,
	type AgentItem,
	type AgentOptions,
	type AgentTurnFailure,
} from "@forge/contracts/agents";
import { defaultMaxHandoffs } from "@forge/contracts/model-providers";
import type { InferenceProvider } from "@forge/contracts/settings";
import { expect, test, vi } from "vitest";

import { AccessService } from "../auth/access-service.ts";
import type { ChatCompletionSnapshot, ICodexAgentClient } from "../codex/codex-agent-client.ts";
import type { IAgentPerformance } from "../codex/performance-telemetry.ts";
import type { AgentRuntimeView, ExecutionReconciliation } from "../codex/types.ts";
import { SqliteDatabase } from "../database/sqlite-database.ts";
import type { IProjectService } from "../projects/project-service.ts";
import { NotificationStore } from "../tickets/notification-store.ts";
import { WebPreviewState } from "../web-preview/preview-state.ts";
import { WorkspaceError } from "../workspaces/errors.ts";
import { AgentExecutionTracker } from "./agent-execution-tracker.ts";
import {
	AgentService,
	type IAgentWorkspaces,
	type IChatCompletionRecorder,
	type IStandaloneAdmission,
} from "./agent-service.ts";
import { ChatViewPresence, type IChatViewPresence } from "./chat-view-presence.ts";
import { AgentError } from "./errors.ts";
import type { AgentThreadRecord } from "./types.ts";

const owner = { username: "owner" };
const projectId = "123e4567-e89b-42d3-a456-426614174000";
const createdAt = "2026-11-03T00:00:00.000Z";
const setup = (
	defaults: () => Pick<AgentOptions, "defaultModel" | "defaultReasoningEffort"> = () => ({}),
	provider?: () => InferenceProvider,
	performance?: IAgentPerformance,
	admission?: (records: Map<string, AgentThreadRecord>) => IStandaloneAdmission,
	ticketOnly = false,
	previews?: WebPreviewState,
	now: () => Date = () => new Date(createdAt),
	presence?: IChatViewPresence,
	chatCompletions?: IChatCompletionRecorder,
) => {
	let sequence = 0;
	const records = new Map<string, AgentThreadRecord>();
	const views = new Map<string, AgentRuntimeView & { displayTitle?: string }>();
	// Mirrors the production journal so service tests can exercise cursor and delta handling.
	const journals = new Map<
		string,
		{ generation: number; revision: number; entries: { id: string; revision: number }[] }
	>();
	const recordEdit = (key: string, itemId: string) => {
		const journal = journals.get(key);
		if (!journal) throw new Error("No journal for thread");
		journal.entries.push({ id: itemId, revision: ++journal.revision });
	};
	let changed: (id: string, schedulingUpdate?: boolean, completion?: ChatCompletionSnapshot) => void = () => {};
	let titleHandler: (key: string, title: string) => void = () => {};
	const wakeScheduler = vi.fn();
	const id = () => `123e4567-e89b-42d3-a456-${String(++sequence).padStart(12, "0")}`;
	const projects: IProjectService = {
		get: vi.fn<IProjectService["get"]>(async () => ({
			id: projectId,
			name: "Project",
			status: "ready",
			createdAt,
		})),
		create: vi.fn(),
		list: vi.fn(async () => [{ id: projectId, name: "Project", status: "ready" as const, createdAt }]),
		retry: vi.fn(),
		recover: vi.fn(),
	};
	const workspaces: IAgentWorkspaces = {
		retry: vi.fn(),
		get: vi.fn<IAgentWorkspaces["get"]>(async (_actor, workspaceId) => ({
			id: workspaceId,
			projectId,
			name: "Chat",
			status: "ready",
			branch: "forge/workspace/test",
			createdAt,
		})),
		tree: vi.fn(async () => ({
			path: "",
			truncated: false,
			entries: [{ name: "README.md", path: "README.md", kind: "file" as const, lastChangedAt: createdAt }],
		})),
		create: vi.fn<IAgentWorkspaces["create"]>(async () => ({
			id: id(),
			projectId,
			name: "Chat",
			status: "ready",
			branch: "forge/workspace/test",
			createdAt,
		})),
		resolve: vi.fn<IAgentWorkspaces["resolve"]>(async (_actor, workspaceId) => ({
			path: `/data/worktrees/${workspaceId}`,
			workspace: {
				id: workspaceId,
				projectId,
				name: "Chat",
				status: "ready",
				branch: "forge/workspace/test",
				createdAt,
			},
		})),
	};
	const client = {
		executionState: undefined as ICodexAgentClient["executionState"],
		reconcile: vi.fn<(key?: string) => Promise<ExecutionReconciliation>>(async (key) => {
			const view = key ? views.get(key) : undefined;
			return view && ["running", "waiting"].includes(view.status)
				? { state: "active" as const, turnId: view.turnId! }
				: { state: "inactive" as const };
		}),
		steer: vi.fn(async (_id: string, _turnId: string, _text: string) => {}),
		options: vi.fn<ICodexAgentClient["options"]>(async (_path, provider) =>
			provider?.kind === "ollama"
				? {
						models: [{ id: provider.model, name: provider.model, isDefault: true }],
						skills: [],
						defaultModel: provider.model,
						supportsAutoReview: false,
					}
				: {
						models: [
							{
								id: "test-model",
								name: "Test model",
								isDefault: true,
								supportedReasoningEfforts: [
									{ reasoningEffort: "high", description: "High" },
									{ reasoningEffort: "medium", description: "Medium" },
								],
								defaultReasoningEffort: "medium",
							},
							{
								id: "alternate",
								name: "Alternate",
								isDefault: false,
								supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }],
							},
						],
						skills: [],
						...defaults(),
					},
		),
		files: vi.fn(async () => ["src/main.ts"]),
		start: vi.fn<ICodexAgentClient["start"]>(async () => {
			const key = `codex-${views.size + 1}`;
			views.set(key, { status: "idle", items: [], requests: [], truncated: false });
			journals.set(key, { generation: 1, revision: 0, entries: [] });
			return key;
		}),
		readMetadata: (key: string) => {
			const view = views.get(key)!;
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
		},
		transcriptCursor: (key: string) => {
			const journal = journals.get(key);
			return journal && { generation: journal.generation, revision: journal.revision };
		},
		readUpdates: (key: string, after: { generation: number; revision: number }) => {
			const view = views.get(key)!;
			const journal = journals.get(key)!;
			if (!view || !journal) throw new AgentError("agent-unavailable");
			if (after.generation !== journal.generation || after.revision > journal.revision)
				throw new AgentError("agent-unavailable");
			const first = journal.entries[0];
			if (journal.entries.length && after.revision < first!.revision - 1)
				throw new AgentError("agent-unavailable");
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
		},
		// Mirrors the resident-view contract: an evicted thread is an explicit miss, not an empty view.
		read: (key: string) => {
			const view = views.get(key);
			if (!view) throw new AgentError("agent-unavailable");
			return structuredClone(view);
		},
		holdThread: vi.fn<(key: string) => () => void>(() => () => {}),
		onUnknownTitle: vi.fn<(handler: (key: string, title: string) => void) => void>((handler) => {
			titleHandler = handler;
		}),
		loadHistory: vi.fn(async (key: string): Promise<AgentRuntimeView> => {
			const view: AgentRuntimeView = {
				status: "completed",
				items: [{ id: "answer", role: "assistant", text: "Completed work" }],
				requests: [],
				truncated: false,
			};
			views.set(key, view);
			return view;
		}),
		resume: vi.fn(async (key: string) => {
			const view = views.get(key)!;
			view.status = "completed";
			return view;
		}),
		send: vi.fn(async (key: string, ..._rest: unknown[]) => {
			const view = views.get(key)!;
			if (!view) throw new AgentError("agent-unavailable");
			view.status = "running";
			view.turnId = "turn";
		}),
		interrupt: vi.fn(async (_id: string, _turnId: string) => {}),
		reply: vi.fn(),
		subscribe: (listener: typeof changed) => {
			changed = listener;
			return () => {};
		},
	};
	const archived = new Set<string>();
	const interactions: Record<string, string> = {};
	const store = {
		insert: async (record: AgentThreadRecord) => {
			records.set(record.id, structuredClone(record));
		},
		update: async (record: AgentThreadRecord) => {
			records.set(record.id, structuredClone(record));
		},
		get: async (key: string) => structuredClone(records.get(key)),
		listTicketThreads: async () => [],
		list: async () => [...records.values()],
		listForRecovery: async (ticketThreadIds: ReadonlySet<string>) =>
			[...records.values()].filter(
				(record) =>
					ticketThreadIds.has(record.id)
					|| ((!record.managed || record.upstreamRecovery)
						&& ["creating", "running", "waiting", "uncertain"].includes(record.status)),
			),
		archive: async (id: string) => {
			archived.add(id);
		},
		archived: async () => [...archived],
		touch: async (id: string, at: string) => {
			interactions[id] = at;
		},
		interactions: async () => interactions,
		recover: async () => {},
		role: vi.fn(async (_id: string): Promise<"planning" | "implementation" | undefined> => undefined),
	};
	const pool = new AgentExecutionTracker();
	const history = {
		observe: vi.fn<(record: AgentThreadRecord, failure?: AgentTurnFailure) => Promise<void>>(async () => {}),
	};
	const service = new AgentService(
		store,
		client,
		workspaces,
		projects,
		new AccessService({ owner: "owner", origin: "https://forge.example" }),
		id,
		now,
		pool,
		provider,
		history,
		performance,
		ticketOnly,
		wakeScheduler,
		admission?.(records),
		{
			require: async (_actor, id) => ({
				id: id!,
				kind: "openai",
				name: "Chat provider",
				retired: false,
				maxConcurrentAgents: 1,
				maxHandoffs: defaultMaxHandoffs,
			}),
			options: async () => client.options(undefined, { kind: "openai" }),
		},
		previews,
		presence,
		chatCompletions,
	);
	return {
		service,
		presence,
		client,
		store,
		workspaces,
		records,
		views,
		journals,
		recordEdit,
		pool,
		history,
		wakeScheduler,
		changed: (key: string, schedulingUpdate?: boolean, completion?: ChatCompletionSnapshot) =>
			changed(key, schedulingUpdate, completion),
		rename: (key: string, title: string) => titleHandler(key, title),
	};
};

const capacityProvider = "123e4567-e89b-42d3-a456-426614174099";
function capacityFixture(limit = 1, ticketOnly = false) {
	let tail: Promise<unknown> = Promise.resolve();
	return setup(
		undefined,
		undefined,
		undefined,
		(records) => ({
			serialize<T>(operation: () => Promise<T>): Promise<T> {
				const result = tail.then(operation);
				tail = result.catch(() => {});
				return result;
			},
			providerId: async (record) => record.providerId ?? capacityProvider,
			check: async () => ({
				available:
					[...records.values()].filter((record) => record.capacityProviderId === capacityProvider).length
					< limit,
			}),
		}),
		ticketOnly,
	);
}

test("a chat claims the last slot before contacting Codex and releases it on settlement", async () => {
	const f = capacityFixture();
	const { thread: first } = await f.service.create(owner, projectId, "First");
	const { thread: second } = await f.service.create(owner, projectId, "Second");
	const catalog = f.client.options.getMockImplementation()!;
	const entered = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	f.client.options.mockImplementationOnce(async (...args) => {
		entered.resolve();
		await gate.promise;
		return catalog(...args);
	});
	const sending = f.service.send(owner, first.id, "Start first");
	await entered.promise;
	try {
		expect(f.records.get(first.id)?.capacityProviderId).toBe(capacityProvider);
		await expect(f.service.send(owner, second.id, "Start second")).rejects.toThrow("agent-conflict");
		expect(f.records.get(second.id)?.status).toBe("idle");
		expect(f.client.start).not.toHaveBeenCalled();
	} finally {
		gate.resolve();
	}
	expect((await sending).thread).not.toHaveProperty("capacityProviderId");
	await f.service.interrupt(owner, first.id);
	expect(f.records.get(first.id)?.capacityProviderId).toBe(capacityProvider);
	f.views.get("codex-1")!.status = "interrupted";
	f.changed("codex-1");
	await f.service.get(owner, first.id);
	expect(f.records.get(first.id)?.capacityProviderId).toBeUndefined();
	expect(f.wakeScheduler).toHaveBeenCalledOnce();
	await expect(f.service.send(owner, second.id, "Retry second")).resolves.toMatchObject({
		thread: { status: "running" },
	});
	await f.service.shutdown();
});

test("concurrent first sends persist only as many chats as the provider can admit", async () => {
	const f = capacityFixture(2, true);
	try {
		const results = await Promise.allSettled(
			["First", "Second", "Third"].map((text) =>
				f.service.create(owner, projectId, { providerId: capacityProvider, text }),
			),
		);
		expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(2);
		expect(results.filter(({ status }) => status === "rejected")).toEqual([
			expect.objectContaining({ reason: expect.objectContaining({ providerId: capacityProvider }) }),
		]);
		expect(f.workspaces.create).toHaveBeenCalledTimes(2);
		expect(await f.service.list(owner, projectId)).toEqual([
			expect.objectContaining({ working: true }),
			expect.objectContaining({ working: true }),
		]);
	} finally {
		await f.service.shutdown();
	}
});

test("first sends allocate only after admission, and saved chats retain titles and settings across turns", async () => {
	const f = capacityFixture(1, true);
	const input = {
		providerId: capacityProvider,
		text: " First message ",
		model: "test-model",
		reasoningEffort: "high",
	};
	await expect(f.service.create(owner, projectId, { ...input, reasoningEffort: "low" })).rejects.toThrow(
		"unsupported-settings",
	);
	expect(f.workspaces.create).not.toHaveBeenCalled();
	const { thread } = await f.service.create(owner, projectId, input);
	expect(thread).toMatchObject({
		title: "New chat",
		providerId: capacityProvider,
		status: "running",
		reasoningEffort: "high",
	});
	await expect(f.service.create(owner, projectId, input)).rejects.toMatchObject({ providerId: capacityProvider });
	expect(f.workspaces.create).toHaveBeenCalledTimes(1);
	expect(await f.service.stopAll(owner)).toEqual({ requested: 0, recovered: 0, failed: 0 });
	await expect(f.service.list(owner, capacityProvider)).resolves.toEqual([]);
	await expect(f.service.list({ username: "other" }, projectId)).rejects.toThrow();
	const runtime = f.views.get("codex-1")!;
	runtime.status = "waiting";
	runtime.requests = [{ id: "request", kind: "command", description: "Approve command", questions: [] }];
	f.changed("codex-1");
	await f.service.get(owner, thread.id);
	expect(await f.service.list(owner, projectId)).toMatchObject([{ working: false, attention: true }]);
	runtime.status = "completed";
	runtime.requests = [];
	f.changed("codex-1");
	await f.service.get(owner, thread.id);
	runtime.displayTitle = "Codex title";
	f.changed("codex-1");
	await f.service.get(owner, thread.id);
	expect(f.records.get(thread.id)?.title).toBe("Codex title");
	expect(await f.service.list(owner, projectId)).toMatchObject([{ title: "Codex title", working: false }]);
	await expect(
		f.service.send(owner, thread.id, "Follow-up", { model: "alternate", reasoningEffort: "low" }),
	).resolves.toMatchObject({ thread: { providerId: capacityProvider, model: "alternate", title: "Codex title" } });
	const ticket = await f.service.createTicketThread(owner, projectId, "Ticket", undefined, undefined, {
		configuration: { kind: "openai" },
	});
	await expect(f.service.send(owner, ticket.thread.id, "Forbidden")).rejects.toThrow("agent-conflict");
	await f.service.shutdown();
});

test("preview feedback rides the standalone follow-up while managed threads reject it", async () => {
	const jpegBase64 = (width: number, height: number): string =>
		Buffer.from([
			0xff,
			0xd8, // SOI
			0xff,
			0xc0,
			0x00,
			0x0b,
			0x08, // SOF0 with one component
			(height >> 8) & 0xff,
			height & 0xff,
			(width >> 8) & 0xff,
			width & 0xff,
			0x01,
			0x01,
			0x11,
			0x00,
			0xff,
			0xd9, // EOI
		]).toString("base64");
	const feedback = {
		image: jpegBase64(8, 8),
		width: 8,
		height: 8,
		revision: 3,
		regions: [{ x: 0, y: 0, width: 4, height: 4, note: "Change this" }],
	};
	const f = setup();
	const { thread } = await f.service.create(owner, projectId, "Chat");
	expect(f.client.send).not.toHaveBeenCalled();
	await f.service.send(owner, thread.id, "Fix this", undefined, feedback);
	const withFeedback = f.client.send.mock.calls.at(-1)!;
	expect(withFeedback.slice(5)).toEqual([undefined, feedback]);
	const attachmentChat = await f.service.create(owner, projectId, "Attachment");
	await f.service.send(owner, attachmentChat.thread.id, "", undefined, feedback);
	const attachmentOnly = f.client.send.mock.calls.at(-1)!;
	expect(attachmentOnly.slice(5)).toEqual([undefined, feedback]);
	expect(attachmentOnly[2]).toBe("");
	const textOnlyChat = await f.service.create(owner, projectId, "Text only");
	await f.service.send(owner, textOnlyChat.thread.id, "Follow-up");
	expect(f.client.send.mock.calls.at(-1)?.slice(5)).toEqual([undefined, undefined]);
	const outOfBounds = { ...feedback, regions: [{ x: 6, y: 0, width: 4, height: 4, note: "n" }] };
	await expect(f.service.send(owner, thread.id, "Fix", undefined, outOfBounds)).rejects.toThrow("invalid-request");
	const ticket = await f.service.createTicketThread(owner, projectId, "Ticket", undefined, undefined, {
		configuration: { kind: "openai" },
	});
	await expect(f.service.send(owner, ticket.thread.id, "Forbidden", undefined, feedback)).rejects.toThrow(
		"agent-conflict",
	);
	await f.service.shutdown();
});

test("chat view presence accepts standalone leases and rejects ineligible callers and chats", async () => {
	let currentTime = 0;
	const presence = new ChatViewPresence(() => currentTime);
	const f = setup(undefined, undefined, undefined, undefined, false, undefined, undefined, presence);
	const viewId = "123e4567-e89b-42d3-a456-426614174111";
	const { thread } = await f.service.create(owner, projectId, "Chat");
	const report = (revision: number, active: boolean) =>
		f.service.viewPresence(owner, thread.id, { viewId, revision, active });
	await report(0, true);
	expect(presence.active(thread.id)).toBe(true);
	// A delayed heartbeat cannot undo a newer release.
	await report(1, false);
	await report(0, true);
	expect(presence.active(thread.id)).toBe(false);
	// A renewed lease stops suppressing once it is fully expired.
	await report(2, true);
	currentTime = 14_999;
	expect(presence.active(thread.id)).toBe(true);
	currentTime = 15_000;
	expect(presence.active(thread.id)).toBe(false);
	await expect(
		f.service.viewPresence({ username: "other" }, thread.id, { viewId, revision: 3, active: true }),
	).rejects.toThrow("Access denied");
	const managed = await f.service.createTicketThread(owner, projectId, "Planner");
	await expect(
		f.service.viewPresence(owner, managed.thread.id, { viewId, revision: 0, active: true }),
	).rejects.toThrow("agent-not-found");
	const recovery = await f.service.create(owner, projectId, "Recovering");
	f.records.get(recovery.thread.id)!.upstreamRecovery = true;
	await expect(
		f.service.viewPresence(owner, recovery.thread.id, { viewId, revision: 0, active: true }),
	).rejects.toThrow("agent-not-found");
	expect(presence.active(thread.id)).toBe(false);
	await f.service.shutdown();
	const withoutPresence = setup();
	const created = await withoutPresence.service.create(owner, projectId, "Chat");
	await expect(
		withoutPresence.service.viewPresence(owner, created.thread.id, { viewId, revision: 0, active: true }),
	).rejects.toThrow("agent-unavailable");
	await withoutPresence.service.shutdown();
});

test("archiving hides only the selected standalone chat and preserves its history", async () => {
	const f = capacityFixture(1, true);
	const { thread } = await f.service.create(owner, projectId, { providerId: capacityProvider, text: "Hello" });
	await expect(f.service.archive({ username: "other" }, projectId, thread.id)).rejects.toThrow();
	await expect(f.service.archive(owner, capacityProvider, thread.id)).rejects.toThrow("agent-not-found");
	await f.service.archive(owner, projectId, thread.id);
	await f.service.archive(owner, projectId, thread.id);
	expect(await f.service.list(owner, projectId)).toEqual([]);
	expect(await f.service.list(owner, projectId, true)).toMatchObject([{ id: thread.id }]);
	expect((await f.service.get(owner, thread.id)).thread.id).toBe(thread.id);
	await f.service.shutdown();
});

test("archived chats are ordered by last interaction with creation time as fallback", async () => {
	const f = capacityFixture(2, true);
	const first = (await f.service.create(owner, projectId, { providerId: capacityProvider, text: "First" })).thread;
	const second = (await f.service.create(owner, projectId, { providerId: capacityProvider, text: "Second" })).thread;
	await f.service.archive(owner, projectId, first.id);
	await f.service.archive(owner, projectId, second.id);
	await f.store.touch(first.id, "2026-11-05T00:00:00.000Z");
	expect((await f.service.list(owner, projectId, true)).map(({ id }) => id)).toEqual([first.id, second.id]);
	await f.store.touch(second.id, "2026-11-06T00:00:00.000Z");
	expect((await f.service.list(owner, projectId, true)).map(({ id }) => id)).toEqual([second.id, first.id]);
	await f.service.shutdown();
});

test("an ambiguous first dispatch returns the existing recovery identity and keeps the claim", async () => {
	const f = capacityFixture(1, true);
	f.client.send.mockRejectedValueOnce(new Error("Turn response lost"));
	await expect(
		f.service.create(owner, projectId, { providerId: capacityProvider, text: "First" }),
	).rejects.toMatchObject({ chatId: expect.any(String), code: "agent-unavailable" });
	const [chat] = await f.service.list(owner, projectId);
	expect(f.records.get(chat!.id)).toMatchObject({ status: "uncertain", capacityProviderId: capacityProvider });
	expect(await f.service.stopAll(owner)).toEqual({ requested: 0, recovered: 0, failed: 0 });
	await f.service.shutdown();
});

test("pre-dispatch setup failures release capacity and ambiguous dispatch retains it through recovery", async () => {
	const f = capacityFixture();
	const { thread } = await f.service.create(owner, projectId, "Chat");
	f.client.start.mockRejectedValueOnce(new Error("Thread setup failed"));
	await expect(f.service.send(owner, thread.id, "First")).rejects.toThrow("Thread setup failed");
	expect(f.records.get(thread.id)?.status).toBe("idle");
	expect(f.records.get(thread.id)?.capacityProviderId).toBeUndefined();
	expect(f.wakeScheduler).toHaveBeenCalledOnce();
	f.client.send.mockRejectedValueOnce(new Error("Turn response lost"));
	await expect(f.service.send(owner, thread.id, "Second")).rejects.toThrow("Turn response lost");
	expect(f.records.get(thread.id)).toMatchObject({ status: "uncertain", capacityProviderId: capacityProvider });
	f.client.reconcile.mockResolvedValueOnce({ state: "unavailable" });
	await f.service.seed(owner);
	await f.service.recover(owner);
	expect(f.records.get(thread.id)?.capacityProviderId).toBe(capacityProvider);
	await f.service.recover(owner);
	expect(f.records.get(thread.id)?.capacityProviderId).toBeUndefined();
	expect(f.wakeScheduler).toHaveBeenCalledTimes(2);
	await f.service.shutdown();
});

test("startup restores identifiable legacy occupancy and settles a claim without a Codex ID", async () => {
	const f = capacityFixture(2);
	const { thread: legacy } = await f.service.create(owner, projectId, "Legacy");
	const { thread: unsent } = await f.service.create(owner, projectId, "Unsent");
	const { thread: draft } = await f.service.create(owner, projectId, "Draft");
	Object.assign(f.records.get(legacy.id)!, { status: "uncertain", codexId: "legacy", providerId: capacityProvider });
	Object.assign(f.records.get(unsent.id)!, { status: "uncertain", capacityProviderId: capacityProvider });
	await f.service.seed(owner);
	await expect(f.service.send(owner, draft.id, "Try while recovering")).rejects.toThrow("agent-conflict");
	f.client.reconcile.mockResolvedValueOnce({ state: "active", turnId: "legacy-turn" });
	await f.service.recover(owner);
	expect(f.records.get(legacy.id)).toMatchObject({ status: "running", capacityProviderId: capacityProvider });
	expect(f.records.get(unsent.id)?.capacityProviderId).toBeUndefined();
	expect(f.client.reconcile).toHaveBeenCalledExactlyOnceWith(
		"legacy",
		expect.any(String),
		{ kind: "openai" },
		projectId,
		legacy.id,
	);
	await expect(f.service.send(owner, draft.id, "Try again")).resolves.toMatchObject({
		thread: { status: "running" },
	});
	await f.service.shutdown();
});

test("reads an unmarked terminal message only for the settled managed turn", async () => {
	const { service, views } = setup();
	const { thread } = await service.createTicketThread(owner, projectId, "Implementer");
	await service.dispatch(owner, thread.id, "Report");
	const view = views.get("codex-1")!;
	const report = '{"status":"handoff","handover":"Located the tests"}';
	view.terminalItem = { turnId: "turn", itemId: "report", text: report };
	await expect(service.finalAnswer(owner, thread.id, "turn")).resolves.toBeUndefined();
	view.status = "completed";
	await expect(service.finalAnswer(owner, thread.id, "older-turn")).resolves.toBeUndefined();
	await expect(service.finalAnswer(owner, thread.id, "turn")).resolves.toBe(report);
	view.finalAnswer = '{"status":"complete"}';
	await expect(service.finalAnswer(owner, thread.id, "turn")).resolves.toBe(view.finalAnswer);
	await service.shutdown();
});

test("performance is independent of billing/provider and available without a workspace", async () => {
	let changed: ((id: string) => void) | undefined;
	const performance = {
		read: vi.fn<IAgentPerformance["read"]>(async (_threadId, turnId) => ({
			turnId,
			outputTokens: 100,
			requestCount: 1,
			requestDurationMs: 5000,
			firstTokenLatencyMs: 1000,
			generationDurationMs: 4000,
			state: "complete",
		})),
		subscribe: (listener: (id: string) => void) => {
			changed = listener;
			return () => {
				changed = undefined;
			};
		},
	};
	const fixture = setup(
		undefined,
		() => ({ kind: "ollama", endpoint: "http://127.0.0.1:11434", model: "local" }),
		performance,
	);
	const created = await fixture.service.create(owner, projectId, "Chat");
	await fixture.service.send(owner, created.thread.id, "Hello");
	const record = fixture.records.get(created.thread.id)!;
	const notify = vi.fn();
	await fixture.service.subscribe(owner, record.id, notify);
	changed?.(record.codexId!);
	expect(notify).toHaveBeenCalledOnce();
	const view = await fixture.service.get(owner, record.id);
	expect(view.performance).toMatchObject({ turnId: "turn", outputTokens: 100, requestDurationMs: 5000 });
	record.managed = true;
	record.status = "completed";
	fixture.workspaces.resolve = vi.fn(async () => {
		throw new Error("Workspace removed");
	});
	const reopened = await fixture.service.get(owner, record.id);
	expect(reopened.performance).toEqual(view.performance);
	expect(fixture.workspaces.resolve).not.toHaveBeenCalled();
	await fixture.service.shutdown();
	expect(changed).toBeUndefined();
});

test("a new turn stamps the prefill start time and keeps it while that turn is current", async () => {
	const firstTurnStartedAt = 1_800_000_000_000;
	const secondTurnStartedAt = firstTurnStartedAt + 5_000;
	let currentTime = firstTurnStartedAt;
	const f = setup(undefined, undefined, undefined, undefined, false, undefined, () => new Date(currentTime));
	const { thread } = await f.service.create(owner, projectId, "Chat");
	expect(thread.turnStartedAt).toBeUndefined();
	const started = await f.service.send(owner, thread.id, "Hello");
	expect(started.thread.turnId).toBe("turn");
	expect(started.thread.turnStartedAt).toBe(firstTurnStartedAt);
	expect(f.records.get(thread.id)?.turnStartedAt).toBe(firstTurnStartedAt);
	currentTime = secondTurnStartedAt;
	expect((await f.service.resume(owner, thread.id)).thread.turnStartedAt).toBe(firstTurnStartedAt);
	f.views.get(f.records.get(thread.id)!.codexId!)!.turnId = "turn-two";
	const resumed = await f.service.resume(owner, thread.id);
	expect(resumed.thread.turnId).toBe("turn-two");
	expect(resumed.thread.turnStartedAt).toBe(secondTurnStartedAt);
	expect(f.records.get(thread.id)?.turnStartedAt).toBe(secondTurnStartedAt);
});

test("managed runtime notifications persist normalized history without a selected conversation", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(owner, projectId, "Planner");
	await f.service.dispatch(owner, thread.id, "Plan", { ticketId: "TASK-1", phase: "planning" });
	const key = f.records.get(thread.id)!.codexId!;
	Object.assign(f.views.get(key)!, { status: "waiting" });
	f.changed(key);
	await expect
		.poll(() =>
			f.history.observe.mock.calls.some(
				(call) => (call[0] as AgentThreadRecord | undefined)?.status === "waiting",
			),
		)
		.toBe(true);
	f.changed(key);
	await f.service.get(owner, thread.id);
	expect(f.history.observe.mock.calls.filter(([record]) => record.status === "waiting")).toHaveLength(1);
	Object.assign(f.views.get(key)!, { status: "failed", turnFailure: "context-window" });
	f.changed(key);
	await expect.poll(() => f.history.observe.mock.calls.some((call) => call[1] === "context-window")).toBe(true);
	Object.assign(f.views.get(key)!, { status: "failed", turnFailure: "usage-limit" });
	f.changed(key);
	await expect.poll(() => f.history.observe.mock.calls.some((call) => call[1] === "usage-limit")).toBe(true);
	await f.service.shutdown();
});

test("pins providers before lazy creation, through active work and when recovering legacy records", async () => {
	const local: InferenceProvider = { kind: "ollama", endpoint: "http://ollama.internal/v1", model: "local:latest" };
	let current: InferenceProvider = { kind: "openai" };
	const { service, client, records } = setup(
		() => ({ defaultModel: "alternate", defaultReasoningEffort: "low" }),
		() => current,
	);
	const { thread: legacy } = await service.create(owner, projectId, "Old chat");
	delete records.get(legacy.id)!.provider;
	current = local;
	const chat = await service.create(owner, projectId, "Ollama chat");
	expect(chat.thread).not.toHaveProperty("provider");
	const planner = await service.createTicketThread(owner, projectId, "Planner");
	current = { kind: "ollama", endpoint: "https://different.test/v1", model: "different" };
	expect((await service.catalogOptions(owner)).defaultModel).toBe("different");
	expect((await service.catalogOptions(owner, planner.thread.id)).defaultModel).toBe(local.model);
	expect(await service.options(owner, chat.thread.id)).toEqual({
		models: [{ id: local.model, name: local.model, isDefault: true }],
		skills: [],
		defaultModel: local.model,
		supportsAutoReview: false,
	});
	const scope = { ticketId: "TASK-1", phase: "planning" } as const;
	for (const override of [
		{ model: "alternate" },
		{ reasoningEffort: "low" },
		{ permissions: "approve-for-me" },
	] as const)
		await expect(
			service.dispatch(owner, planner.thread.id, "Plan", scope, undefined, override),
		).rejects.toMatchObject({ code: "unsupported-settings" });
	expect(client.start).not.toHaveBeenCalled();
	await service.send(owner, chat.thread.id, "Hello");
	expect(client.start).toHaveBeenLastCalledWith(
		`/data/worktrees/${chat.thread.workspaceId}`,
		local,
		projectId,
		chat.thread.id,
	);
	expect(client.send).toHaveBeenLastCalledWith(
		expect.any(String),
		expect.any(String),
		"Hello",
		{ model: local.model, reasoningEffort: undefined, permissions: undefined },
		{ projectId, phase: "chat" },
		undefined,
		undefined,
	);
	current = { kind: "openai" };
	expect((await service.get(owner, chat.thread.id)).thread.status).toBe("running");
	expect((await service.options(owner, chat.thread.id)).defaultModel).toBe(local.model);
	await service.send(owner, legacy.id, "Hello from the old chat");
	const old = records.get(legacy.id)!;
	expect(client.start).toHaveBeenLastCalledWith(
		`/data/worktrees/${legacy.workspaceId}`,
		undefined,
		projectId,
		old.id,
	);
	old.status = "uncertain";
	current = local;
	await service.recover(owner);
	expect(client.reconcile).toHaveBeenCalledWith(
		old.codexId,
		`/data/worktrees/${legacy.workspaceId}`,
		undefined,
		projectId,
		old.id,
	);
});

test("repeated stop reconciles uncertain slots and reports acknowledgments as unresolved", async () => {
	const f = setup();
	const { thread } = await f.service.create(owner, projectId, "Chat");
	await f.service.send(owner, thread.id, "Work");
	f.records.get(thread.id)!.status = "uncertain";
	expect(await f.service.stopAll(owner)).toEqual({ requested: 1, recovered: 0, failed: 1 });
	f.views.get("codex-1")!.status = "interrupted";
	expect(await f.service.stopAll(owner)).toEqual({ requested: 0, recovered: 1, failed: 0 });
	expect(f.records.get(thread.id)?.status).toBe("interrupted");
	expect(await f.service.stopAll(owner)).toEqual({ requested: 0, recovered: 0, failed: 0 });
});

test("startup recovers unidentified creation only with lifecycle evidence and never dispatches it", async () => {
	const f = setup();
	const { thread } = await f.service.create(owner, projectId, "Ambiguous");
	f.records.get(thread.id)!.status = "uncertain";
	await f.service.seed(owner);
	f.client.reconcile.mockResolvedValueOnce({ state: "unavailable" });
	await f.service.recover(owner);
	expect(f.records.get(thread.id)?.status).toBe("uncertain");
	await f.service.recover(owner);
	expect(f.records.get(thread.id)?.status).toBe("interrupted");
	expect(f.client.start).not.toHaveBeenCalled();
	expect(f.client.send).not.toHaveBeenCalled();
	expect(f.records.get(thread.id)?.workspaceId).toBe(thread.workspaceId);
});

test("persistence failure retains a recovered reservation for retry", async () => {
	const f = setup();
	const { thread } = await f.service.create(owner, projectId, "Chat");
	await f.service.send(owner, thread.id, "Work");
	f.views.get("codex-1")!.status = "interrupted";
	const update = vi.spyOn(f.store, "update").mockRejectedValueOnce(new Error("disk unavailable"));
	expect(await f.service.stopAll(owner)).toEqual({ requested: 0, recovered: 0, failed: 1 });
	expect(f.records.get(thread.id)?.status).toBe("running");
	update.mockRestore();
	expect(await f.service.stopAll(owner)).toEqual({ requested: 0, recovered: 1, failed: 0 });
});

test("standalone submissions cannot race an ongoing stop", async () => {
	const f = setup();
	const running = await f.service.create(owner, projectId, "Running");
	const idle = await f.service.create(owner, projectId, "Idle");
	await f.service.send(owner, running.thread.id, "Work");
	const entered = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	f.client.reconcile.mockImplementationOnce(async () => {
		entered.resolve();
		await proceed.promise;
		return { state: "active", turnId: "turn" };
	});
	const stop = f.service.stopAll(owner);
	await entered.promise;
	await expect(f.service.send(owner, idle.thread.id, "Race")).rejects.toThrow("agent-capacity");
	proceed.resolve();
	await stop;
	expect(f.client.send).toHaveBeenCalledTimes(1);
	await f.service.send(owner, idle.thread.id, "Explicit submission after stop");
	expect(f.client.send).toHaveBeenCalledTimes(2);
});

test("completed managed conversations load history and saved context after worktree removal", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(owner, projectId, "Implementation");
	await f.service.dispatch(owner, thread.id, "Implement", { ticketId: "TASK-1", phase: "implementation" });
	const codexId = f.records.get(thread.id)!.codexId!;
	f.records.get(thread.id)!.provider = { kind: "openai", compactionThresholdTokens: 8000 };
	Object.assign(f.views.get(codexId)!, { status: "completed", contextWindow: { used: 4200, max: 128000 } });
	f.changed(codexId);
	await expect(f.service.get(owner, thread.id)).resolves.toMatchObject({
		contextWindow: { used: 4200, max: 128000 },
		compactionThresholdTokens: 8000,
	});
	expect((await f.service.get(owner, thread.id)).thread).not.toHaveProperty("provider");
	expect(f.records.get(thread.id)?.contextWindow).toEqual({ used: 4200, max: 128000 });
	f.views.get(codexId)!.contextWindow = undefined;
	const { workspace } = await f.workspaces.resolve(owner, thread.workspaceId);
	vi.mocked(f.workspaces.get).mockResolvedValueOnce({ ...workspace, status: "archived" });
	vi.mocked(f.workspaces.resolve).mockClear();
	await expect(f.service.resume(owner, thread.id)).resolves.toMatchObject({
		thread: { status: "completed" },
		items: [{ text: "Completed work" }],
		contextWindow: { used: 4200, max: 128000 },
	});
	expect(f.client.loadHistory).toHaveBeenCalledWith(codexId);
	expect(f.client.resume).not.toHaveBeenCalled();
	expect(f.workspaces.resolve).not.toHaveBeenCalled();
});

test("ticket steering checks authorization, ownership and active turn without claiming another slot", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(owner, projectId, "Implementation");
	await f.service.dispatch(owner, thread.id, "Implement", { ticketId: "TASK-1", phase: "implementation" });
	await expect(f.service.steer({ username: "stranger" }, thread.id, "turn", "Feedback")).rejects.toThrow();
	await expect(f.service.steer(owner, thread.id, "stale", "Feedback")).rejects.toThrow("agent-conflict");
	await expect(f.service.steer(owner, thread.id, "turn", "   ")).rejects.toThrow("invalid-request");
	const before = f.records.get(thread.id);
	await f.service.steer(owner, thread.id, "turn", "Focus on tests");
	expect(f.client.steer).toHaveBeenCalledWith(
		before!.codexId,
		"turn",
		"Focus on tests",
		`/data/worktrees/${before!.workspaceId}`,
	);
	expect(f.records.get(thread.id)).toEqual(before);
	expect(f.client.send).toHaveBeenCalledTimes(1);
	vi.mocked(f.workspaces.resolve).mockResolvedValueOnce({
		path: "/wrong",
		workspace: { ...(await f.workspaces.resolve(owner, thread.workspaceId)).workspace, projectId: "other" },
	});
	await expect(f.service.steer(owner, thread.id, "turn", "Feedback")).rejects.toThrow("agent-conflict");
	vi.mocked(f.workspaces.resolve).mockRejectedValueOnce(new Error("workspace unavailable"));
	await expect(f.service.steer(owner, thread.id, "turn", "Feedback")).rejects.toThrow("workspace unavailable");
	expect(f.client.steer).toHaveBeenCalledTimes(1);
	f.client.steer.mockRejectedValueOnce(new AgentError("agent-unavailable"));
	await expect(f.service.steer(owner, thread.id, "turn", "Feedback")).rejects.toThrow("agent-unavailable");
	expect(f.client.steer).toHaveBeenCalledTimes(2);
});
test("settings persist per chat and discovery always resolves the owned worktree", async () => {
	const { service, client, workspaces, records } = setup();
	const { thread } = await service.create(owner, projectId, "Configured");
	expect(await service.options(owner, thread.id)).toMatchObject({
		models: [{ id: "test-model" }, { id: "alternate" }],
	});
	expect(await service.files(owner, thread.id, "main")).toEqual(["src/main.ts"]);
	expect(await service.files(owner, thread.id, "")).toEqual(["README.md"]);
	expect(client.files).toHaveBeenCalledWith(`/data/worktrees/${thread.workspaceId}`, "main");
	await service.send(owner, thread.id, "Work", { model: "test-model", permissions: "approve-for-me" });
	expect(records.get(thread.id)).toMatchObject({ model: "test-model", permissions: "approve-for-me" });
	expect(client.send).toHaveBeenCalledWith(
		expect.any(String),
		`/data/worktrees/${thread.workspaceId}`,
		"Work",
		{
			model: "test-model",
			reasoningEffort: "medium",
			permissions: "approve-for-me",
		},
		{ projectId, phase: "chat" },
		undefined,
		undefined,
	);
	expect(workspaces.resolve).toHaveBeenCalledWith(owner, thread.workspaceId);
	await expect(service.options({ username: "outsider" }, thread.id)).rejects.toThrow();
	await expect(service.files(owner, thread.id, "x".repeat(501))).rejects.toThrow("invalid-request");
	await service.shutdown();
});

test("upstream recovery threads dispatch one pinned turn and restore a private transcript", async () => {
	const f = setup();
	const snapshot = {
		providerId: "123e4567-e89b-42d3-a456-426614174001",
		providerName: "OpenAI",
		configuration: { kind: "openai" as const },
		model: "test-model",
		reasoningEffort: "high",
	};
	const workspaceId = "123e4567-e89b-42d3-a456-426614174002";
	const id = await f.service.createRecoveryThread(owner, projectId, workspaceId, snapshot);
	expect(await f.service.list(owner, projectId)).toEqual([]);
	await expect(f.service.dispatch(owner, id, "Ticket dispatch")).rejects.toThrow("agent-conflict");
	expect(await f.service.dispatchRecovery(owner, id, "Rebase", snapshot)).toBe("turn");
	const codexId = f.records.get(id)!.codexId!;
	expect(f.client.send).toHaveBeenCalledWith(
		codexId,
		`/data/worktrees/${workspaceId}`,
		"Rebase",
		{ model: "test-model", reasoningEffort: "high", permissions: undefined },
		undefined,
		undefined,
		undefined,
	);
	const active = await f.service.get(owner, id);
	expect(active.thread.turnId).toBeUndefined();
	expect(active.thread).not.toHaveProperty("codexId");
	await expect(f.service.send(owner, id, "Follow up")).rejects.toThrow("agent-conflict");
	await expect(f.service.steer(owner, id, "turn", "Steer")).rejects.toThrow("agent-conflict");
	await expect(f.service.dispatchRecovery(owner, id, "Another turn", snapshot)).rejects.toThrow("agent-conflict");
	expect(f.client.send).toHaveBeenCalledTimes(1);
	await f.service.seed(owner);
	await f.service.interruptRecovery(owner, id);
	expect(f.client.interrupt).toHaveBeenCalledWith(codexId, "turn");
	expect((await f.service.resume(owner, id)).items).toEqual([{ id: "0", role: "assistant", text: "Completed work" }]);
	expect(f.client.loadHistory).toHaveBeenCalledWith(codexId);
	expect(f.client.resume).not.toHaveBeenCalled();
	expect(f.history.observe).not.toHaveBeenCalled();
	expect(f.wakeScheduler).not.toHaveBeenCalled();
});

test("stop all interrupts both chat and ticket turns and reports individual failures", async () => {
	const { service, client, views } = setup();
	const chat = await service.create(owner, projectId, "Chat");
	const ticket = await service.createTicketThread(owner, projectId, "Ticket");
	await service.create(owner, projectId, "Idle");
	await service.send(owner, chat.thread.id, "Work");
	await service.dispatch(owner, ticket.thread.id, "Plan");
	client.interrupt.mockRejectedValueOnce(new AgentError("agent-unavailable")).mockImplementationOnce(async () => {
		views.get("codex-2")!.status = "interrupted";
	});
	await expect(service.stopAll({ username: "outsider" })).rejects.toThrow("Access denied");
	expect(client.interrupt).not.toHaveBeenCalled();
	expect(await service.stopAll(owner)).toEqual({ requested: 1, recovered: 1, failed: 1 });
	expect(client.interrupt.mock.calls).toEqual([
		["codex-1", "turn"],
		["codex-2", "turn"],
	]);
	expect((await service.get(owner, ticket.thread.id)).thread.status).toBe("interrupted");
	await service.shutdown();
});

test("ticket cancellation retains capacity until settlement and leaves other executions running", async () => {
	const f = setup();
	const ticket = await f.service.createTicketThread(owner, projectId, "Ticket");
	const other = await f.service.createTicketThread(owner, projectId, "Other ticket");
	const chat = await f.service.create(owner, projectId, "Chat");
	await f.service.dispatch(owner, ticket.thread.id, "Plan");
	await f.service.dispatch(owner, other.thread.id, "Implement");
	await f.service.send(owner, chat.thread.id, "Work");
	f.records.get(ticket.thread.id)!.executionOwner = "container/current";
	f.client.executionState = () => "current";
	const report = vi.fn();
	await expect(f.service.stopTicket({ username: "outsider" }, [ticket.thread.id])).rejects.toThrow("Access denied");
	expect(await f.service.stopTicket(owner, [ticket.thread.id], report)).toBe(false);
	expect(report.mock.calls).toEqual([[ticket.thread.id, "turn-active"]]);
	expect(f.pool.activeIds()).toContain(ticket.thread.id);
	expect(f.client.interrupt.mock.calls).toEqual([["codex-1", "turn", "container/current"]]);
	expect(f.records.get(ticket.thread.id)?.abandoned).toBe(true);
	await expect(f.service.dispatch(owner, ticket.thread.id, "Late work")).rejects.toThrow("agent-conflict");
	await expect(f.service.steer(owner, ticket.thread.id, "turn", "Late feedback")).rejects.toThrow("agent-conflict");
	f.views.get("codex-1")!.status = "interrupted";
	expect(await f.service.stopTicket(owner, [ticket.thread.id])).toBe(true);
	expect(f.pool.activeIds()).not.toContain(ticket.thread.id);
	expect(f.pool.activeIds()).toEqual(expect.arrayContaining([other.thread.id, chat.thread.id]));
	expect(await f.service.stopTicket(owner, [ticket.thread.id])).toBe(true);
	await f.service.shutdown();
});

test.each(["old-container/old-process", undefined])(
	"startup settles a canceled execution only after lifecycle confirmation (owner %s)",
	async (executionOwner) => {
		const f = setup();
		const ticket = await f.service.createTicketThread(owner, projectId, "Canceled ticket");
		const record = f.records.get(ticket.thread.id)!;
		Object.assign(record, { executionOwner, codexId: "unresumable", status: "uncertain" });
		const state = vi.fn<NonNullable<ICodexAgentClient["executionState"]>>(() => "unknown");
		f.client.executionState = state;
		f.client.reconcile.mockResolvedValue({ state: "unavailable" });
		const stopping = new Set([record.id]);
		await f.service.seed(owner, stopping);
		await f.service.recover(owner, { ticketThreadIds: stopping, stopping });
		expect(f.client.reconcile).not.toHaveBeenCalled();
		const report = vi.fn();
		expect(await f.service.stopTicket(owner, [record.id], report)).toBe(false);
		expect(report.mock.calls).toEqual([
			[record.id, executionOwner ? "ownership-unverified" : "execution-unavailable"],
		]);
		expect(f.pool.activeIds()).toContain(record.id);
		f.client.reconcile.mockClear();
		vi.mocked(f.workspaces.resolve).mockClear();
		vi.mocked(f.workspaces.resolve).mockRejectedValue(new Error("Missing worktree"));
		state.mockReturnValue("terminated");
		expect(await f.service.stopTicket(owner, [record.id])).toBe(true);
		expect(state).toHaveBeenLastCalledWith(...(executionOwner ? [executionOwner] : []));
		expect(f.records.get(record.id)).toMatchObject({ status: "interrupted", codexId: "unresumable" });
		expect(f.pool.activeIds()).not.toContain(record.id);
		expect(f.client.reconcile).not.toHaveBeenCalled();
		expect(f.workspaces.resolve).not.toHaveBeenCalled();
	},
);

test("ambiguous managed creation records ownership before a thread ID exists", async () => {
	const f = setup();
	const state = vi.fn<NonNullable<ICodexAgentClient["executionState"]>>(() => "current");
	f.client.executionState = state;
	const { thread } = await f.service.createTicketThread(owner, projectId, "Canceled ticket");
	f.client.start.mockImplementationOnce(async (_path, _provider, _project, _chat, recordOwner) => {
		await recordOwner!("container/process");
		expect(f.records.get(thread.id)).toMatchObject({ executionOwner: "container/process", status: "creating" });
		expect(f.records.get(thread.id)?.codexId).toBeUndefined();
		throw new AgentError("agent-unavailable");
	});
	await expect(f.service.dispatch(owner, thread.id, "Work")).rejects.toThrow("agent-unavailable");
	expect(await f.service.stopTicket(owner, [thread.id])).toBe(false);
	state.mockReturnValue("unknown");
	expect(await f.service.stopTicket(owner, [thread.id])).toBe(false);
	state.mockReturnValue("terminated");
	expect(await f.service.stopTicket(owner, [thread.id])).toBe(true);
	expect(f.records.get(thread.id)?.status).toBe("interrupted");
	expect(f.client.reconcile).not.toHaveBeenCalled();
	expect(f.client.send).not.toHaveBeenCalled();
});

test("a ticket stop blocks an approval already waiting on workspace access", async () => {
	const f = setup();
	const ticket = await f.service.createTicketThread(owner, projectId, "Ticket");
	await f.service.dispatch(owner, ticket.thread.id, "Work");
	f.records.get(ticket.thread.id)!.status = "waiting";
	f.views.get("codex-1")!.status = "waiting";
	const entered = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const original = f.workspaces.resolve;
	vi.mocked(f.workspaces.resolve).mockImplementationOnce(async (...args) => {
		entered.resolve();
		await proceed.promise;
		return original(...args);
	});
	const replying = f.service.reply(owner, ticket.thread.id, { requestId: "approval", decision: "accept" });
	const rejected = expect(replying).rejects.toThrow("agent-conflict");
	await entered.promise;
	const stopping = f.service.stopTicket(owner, [ticket.thread.id]);
	proceed.resolve();
	await rejected;
	await stopping;
	expect(f.client.reply).not.toHaveBeenCalled();
	await f.service.shutdown();
});

test("a stop during ticket setup holds the turn before sending it to Codex", async () => {
	const { service, workspaces, client } = setup();
	const { thread } = await service.createTicketThread(owner, projectId, "Ticket");
	const resolving = Promise.withResolvers<void>();
	const proceed = Promise.withResolvers<void>();
	const resolve = workspaces.resolve;
	vi.mocked(workspaces.resolve).mockImplementationOnce(async (actor, id) => {
		resolving.resolve();
		await proceed.promise;
		return resolve(actor, id);
	});
	let allowed = true;
	const dispatch = service.dispatch(
		owner,
		thread.id,
		"Plan",
		{ ticketId: "TASK-1", phase: "planning" },
		() => allowed,
	);
	const held = expect(dispatch).rejects.toThrow("agent-capacity");
	await resolving.promise;
	allowed = false;
	const stopped = service.stopAll(owner);
	proceed.resolve();
	await held;
	expect(await stopped).toEqual({ requested: 0, recovered: 0, failed: 0 });
	expect(client.send).not.toHaveBeenCalled();
	expect((await service.get(owner, thread.id)).thread.status).toBe("idle");
	await service.shutdown();
});

test("threads have independent verified worktrees and may execute concurrently; same-thread duplicate sends conflict", async () => {
	const { service, client, workspaces } = setup();
	const first = await service.create(owner, projectId, "First");
	const second = await service.create(owner, projectId, "Second");
	expect(first.thread.workspaceId).not.toBe(second.thread.workspaceId);
	await Promise.all([service.send(owner, first.thread.id, "One"), service.send(owner, second.thread.id, "Two")]);
	expect(client.send).toHaveBeenCalledTimes(2);
	expect(workspaces.resolve).toHaveBeenCalledWith(owner, first.thread.workspaceId);
	await expect(service.send(owner, first.thread.id, "Duplicate")).rejects.toThrow("agent-conflict");
	expect(JSON.stringify(await service.list(owner, projectId))).not.toContain("codex-");
	await service.shutdown();
});
test("thinking validates against the runtime catalog before dispatch and persists with the thread", async () => {
	const { service, client, records, workspaces } = setup();
	const { thread } = await service.create(owner, projectId, "Thinking");
	await service.catalogOptions(owner);
	expect(workspaces.resolve).not.toHaveBeenCalled();
	await expect(service.catalogOptions({ username: "other" })).rejects.toThrow();
	await expect(service.send(owner, thread.id, "Draft", { model: "invented" })).rejects.toThrow(
		"unsupported-settings",
	);
	await expect(service.send(owner, thread.id, "Draft", { reasoningEffort: "invented" })).rejects.toThrow(
		"unsupported-settings",
	);
	expect(client.start).not.toHaveBeenCalled();
	await service.send(owner, thread.id, "Draft", { reasoningEffort: "high" });
	expect(records.get(thread.id)?.reasoningEffort).toBe("high");
	expect(client.send).toHaveBeenLastCalledWith(
		expect.any(String),
		expect.any(String),
		"Draft",
		expect.objectContaining({ reasoningEffort: "high" }),
		expect.anything(),
		undefined,
		undefined,
	);
	await service.shutdown();
});

test("existing chats and tickets inherit updated defaults without saving them as overrides", async () => {
	const defaults = { defaultModel: "test-model", defaultReasoningEffort: "high" };
	const { service, client, records } = setup(() => defaults);
	const { thread: chat } = await service.create(owner, projectId, "Chat");
	const { thread: planner } = await service.createTicketThread(owner, projectId, "Ticket");
	const ticket = { ticketId: "TASK-1", phase: "planning" } as const;
	const expectTurn = (text: string, model: string, reasoningEffort?: string) => {
		expect(client.send).toHaveBeenLastCalledWith(
			expect.any(String),
			expect.any(String),
			text,
			{ model, reasoningEffort, permissions: undefined },
			expect.anything(),
			undefined,
			undefined,
		);
	};
	await service.send(owner, chat.id, "First message", {});
	expectTurn("First message", "test-model", "high");
	await service.dispatch(owner, planner.id, "First plan", ticket);
	expectTurn("First plan", "test-model", "high");
	defaults.defaultModel = "alternate";
	defaults.defaultReasoningEffort = "low";
	await service.resume(owner, chat.id);
	await service.resume(owner, planner.id);
	await service.send(owner, chat.id, "Next message", {});
	expectTurn("Next message", "alternate", "low");
	await service.dispatch(owner, planner.id, "Next plan", ticket);
	expectTurn("Next plan", "alternate", "low");
	for (const id of [chat.id, planner.id]) {
		expect(records.get(id)?.model).toBeUndefined();
		expect(records.get(id)?.reasoningEffort).toBeUndefined();
	}
	await service.resume(owner, chat.id);
	await service.send(owner, chat.id, "Different model", { model: "test-model" });
	expectTurn("Different model", "test-model", "medium");
	await service.resume(owner, chat.id);
	await service.send(owner, chat.id, "Explicit settings", { model: "test-model", reasoningEffort: "high" });
	expectTurn("Explicit settings", "test-model", "high");
	await service.resume(owner, chat.id);
	defaults.defaultModel = "retired-model";
	await service.send(owner, chat.id, "Fallback model", {});
	expectTurn("Fallback model", "test-model", "medium");
	await service.shutdown();
});

test("Ollama turns accept only the model tags the provider reports", async () => {
	const local: InferenceProvider = { kind: "ollama", endpoint: "http://ollama.internal/v1", model: "llama3:8b" };
	const live: AgentOptions["models"] = [
		{ id: "llama3:8b", name: "llama3:8b", isDefault: false },
		{ id: "qwen3:4b", name: "qwen3:4b", isDefault: false },
	];
	const catalog: AgentOptions = { models: live, skills: [], supportsAutoReview: false };
	const f = setup(
		() => ({}),
		() => local,
	);
	f.client.options.mockImplementation(async () => structuredClone(catalog));
	const { thread } = await f.service.create(owner, projectId, "Ollama chat");
	expect(await f.service.options(owner, thread.id)).toEqual(catalog);
	expect(await f.service.catalogOptions(owner, thread.id)).toEqual(catalog);
	await expect(f.service.send(owner, thread.id, "Use it", { model: "gpt-5" })).rejects.toThrow(
		"unsupported-settings",
	);
	expect(f.client.start).not.toHaveBeenCalled();
	await f.service.send(owner, thread.id, "Use the listed tag", { model: "qwen3:4b" });
	expect(f.client.send).toHaveBeenLastCalledWith(
		expect.any(String),
		expect.any(String),
		"Use the listed tag",
		{ model: "qwen3:4b", reasoningEffort: undefined, permissions: undefined },
		{ projectId, phase: "chat" },
		undefined,
		undefined,
	);
	await f.service.shutdown();
});

test("unsupported ticket overrides never track an execution before starting a turn", async () => {
	const { service, client, pool } = setup(() => ({ defaultModel: "alternate" }));
	const { thread } = await service.createTicketThread(owner, projectId, "Ticket");
	expect(pool.activeIds()).toEqual([]);
	await expect(
		service.dispatch(owner, thread.id, "Plan", { ticketId: "TASK-1", phase: "planning" }, undefined, {
			reasoningEffort: "high",
		}),
	).rejects.toThrow("unsupported-settings");
	expect(pool.activeIds()).toEqual([]);
	expect(client.start).not.toHaveBeenCalled();
	await service.shutdown();
});

test("empty chats survive restart without depending on an unpersisted Codex thread", async () => {
	const { service, client, records } = setup();
	const { thread } = await service.create(owner, projectId, "Empty");
	expect(client.start).not.toHaveBeenCalled();
	expect(records.get(thread.id)).toMatchObject({ status: "idle" });
	expect(records.get(thread.id)?.codexId).toBeUndefined();
	expect((await service.resume(owner, thread.id)).thread.status).toBe("idle");
	expect(client.resume).not.toHaveBeenCalled();
	await service.shutdown();
});

test("ordinary service sends enforce the public message bound", async () => {
	const { service, client } = setup();
	const { thread } = await service.create(owner, projectId, "Chat");
	await expect(service.send(owner, thread.id, "x".repeat(8001))).rejects.toThrow("invalid-request");
	expect(client.start).not.toHaveBeenCalled();
	await service.shutdown();
});

test("scheduler prompts can carry a full approved plan beyond the public message bound", async () => {
	const { service, client } = setup();
	const { thread } = await service.createTicketThread(owner, projectId, "Ticket");
	await service.dispatch(owner, thread.id, "x".repeat(28000));
	expect(client.send).toHaveBeenCalledOnce();
	await service.shutdown();
});

test("explicit chat recovery retries the existing workspace and settles an uncertain turn without replay", async () => {
	const { service, client, records, views, workspaces } = setup();
	const { thread } = await service.createTicketThread(owner, projectId, "Recover ticket");
	const workspace = await workspaces.get(owner, thread.workspaceId);
	const location = await workspaces.resolve(owner, workspace.id);
	let ready = false;
	vi.mocked(workspaces.get).mockImplementation(async () => ({ ...workspace, status: ready ? "ready" : "failed" }));
	vi.mocked(workspaces.resolve).mockImplementation(async () => {
		if (!ready) throw new WorkspaceError("workspace-unavailable");
		return location;
	});
	vi.mocked(workspaces.retry).mockImplementation(async () => {
		ready = true;
		return workspace;
	});
	Object.assign(records.get(thread.id)!, { status: "uncertain", codexId: "persisted" });
	const history: AgentRuntimeView = {
		status: "uncertain",
		items: [{ id: "answer", role: "assistant", text: "Saved work" }],
		requests: [],
		truncated: false,
	};
	client.resume.mockImplementation(async (id) => {
		views.set(id, history);
		return history;
	});

	await expect(service.resume(owner, thread.id)).rejects.toThrow("workspace-unavailable");
	expect(workspaces.retry).not.toHaveBeenCalled();
	expect(client.resume).not.toHaveBeenCalled();

	await expect(service.resume(owner, thread.id, { retry: true })).resolves.toMatchObject({
		thread: { id: thread.id, status: "interrupted", workspaceId: workspace.id },
		items: history.items,
	});
	expect(workspaces.retry).toHaveBeenCalledExactlyOnceWith(owner, workspace.id);
	expect(client.reconcile).toHaveBeenCalledOnce();
	expect(client.start).not.toHaveBeenCalled();
	expect(client.send).not.toHaveBeenCalled();
	await service.shutdown();
});

test("queued ticket followups resume persisted completed conversations without a browser visit", async () => {
	const { service, client, records, views } = setup();
	const { thread } = await service.createTicketThread(owner, projectId, "Persisted ticket");
	Object.assign(records.get(thread.id)!, { status: "completed", codexId: "persisted" });
	client.resume.mockImplementation(async (key) => {
		const view: AgentRuntimeView = { status: "completed", items: [], requests: [], truncated: false };
		views.set(key, view);
		return view;
	});
	await expect(service.dispatch(owner, thread.id, "Queued feedback")).resolves.toMatchObject({
		thread: { status: "running" },
	});
	expect(client.resume).toHaveBeenCalledOnce();
	expect(client.send).toHaveBeenCalledOnce();
	Object.assign(records.get(thread.id)!, { status: "completed" });
	views.delete("persisted");
	await expect(service.dispatch(owner, thread.id, "Followup after runtime reset")).resolves.toMatchObject({
		thread: { status: "running" },
	});
	expect(client.resume).toHaveBeenCalledTimes(2);
	await service.shutdown();
});

test("standalone chats have no execution concurrency limit", async () => {
	const { service, records, views, changed } = setup();
	const threads = await Promise.all([1, 2, 3, 4].map((n) => service.create(owner, projectId, `Chat ${n}`)));
	for (const thread of threads.slice(0, 3)) await service.send(owner, thread.thread.id, "Work");
	await service.send(owner, threads[3]!.thread.id, "Work");
	const codexId = records.get(threads[0]!.thread.id)!.codexId!;
	views.get(codexId)!.status = "completed";
	changed(codexId);
	await service.get(owner, threads[0]!.thread.id);
	await service.shutdown();
});

test("ticket phases retain one worktree, use separate Codex contexts and reject unmanaged dispatch", async () => {
	const { service, workspaces } = setup();
	const planning = await service.createTicketThread(owner, projectId, "Ticket planning");
	const implementing = await service.createTicketThread(
		owner,
		projectId,
		"Ticket implementation",
		planning.thread.workspaceId,
	);
	expect(workspaces.create).toHaveBeenCalledOnce();
	expect(implementing.thread.workspaceId).toBe(planning.thread.workspaceId);
	await expect(service.send(owner, planning.thread.id, "Bypass queue")).rejects.toThrow("agent-conflict");
	await service.dispatch(owner, planning.thread.id, "Plan");
	expect((await service.list(owner, projectId)).map((thread) => thread.id)).not.toContain(planning.thread.id);
	await service.shutdown();
});

test("preview revisions are projected and invalidated only for standalone project chats", async () => {
	const state = new WebPreviewState();
	const { service, client } = setup(undefined, undefined, undefined, undefined, false, state);
	const { thread: chat } = await service.create(owner, projectId, "Chat");
	const { thread: managed } = await service.createTicketThread(owner, projectId, "Managed");
	const changed = vi.fn();
	const detach = await service.subscribe(owner, chat.id, changed);
	const url = "http://127.0.0.1/private";
	state.request(chat.id, url);
	state.request(managed.id, url);
	service.previewChanged(chat.id);
	expect(changed).toHaveBeenCalledOnce();
	expect((await service.get(owner, chat.id)).preview).toEqual({ revision: 1, status: "requested" });
	expect((await service.get(owner, managed.id)).preview).toBeUndefined();
	await expect(service.assertPreview(owner, managed.id, 1)).rejects.toThrow("agent-not-found");
	await expect(service.assertPreview(owner, chat.id, 2)).rejects.toThrow("agent-not-found");
	await service.assertPreview(owner, chat.id, 1);
	await service.send(owner, chat.id, "Work");
	await service.resume(owner, chat.id);
	expect(client.resume).toHaveBeenLastCalledWith(
		expect.any(String),
		expect.any(String),
		{ kind: "openai" },
		projectId,
		chat.id,
	);
	await service.archive(owner, projectId, chat.id);
	await service.assertPreview(owner, chat.id, 1);
	detach();
	await service.shutdown();
});

test("Implementer runtime setup binds the durable thread and omits the saved compaction override", async () => {
	const f = setup(undefined, () => ({ kind: "openai", compactionThresholdTokens: 8000 }));
	const { thread } = await f.service.createTicketThread(
		owner,
		projectId,
		"Implementer",
		undefined,
		undefined,
		undefined,
		"implementation",
	);
	await f.service.dispatch(owner, thread.id, "Work");
	const binding = { role: "implementation", threadId: thread.id };
	expect(f.client.start).toHaveBeenCalledWith(
		expect.any(String),
		{ kind: "openai" },
		projectId,
		undefined,
		undefined,
		binding,
	);
	await f.service.resume(owner, thread.id);
	expect(f.client.resume).toHaveBeenCalledWith(
		expect.any(String),
		expect.any(String),
		{ kind: "openai" },
		projectId,
		undefined,
		binding,
	);
	f.records.get(thread.id)!.status = "uncertain";
	await f.service.recover(owner, { ticketThreadIds: new Set([thread.id]) });
	expect(f.client.reconcile).toHaveBeenCalledWith(
		expect.any(String),
		expect.any(String),
		{ kind: "openai" },
		projectId,
		undefined,
		undefined,
		binding,
	);
	expect((await f.service.get(owner, thread.id)).compactionThresholdTokens).toBe(8000);
	await f.service.shutdown();
});

test("code-review threads carry the managed role as the trailing client argument", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(
		owner,
		projectId,
		"Reviewer",
		undefined,
		undefined,
		undefined,
		"code-review",
	);
	expect(f.records.get(thread.id)!.managedRole).toBe("code-review");
	await f.service.dispatch(owner, thread.id, "Review");
	const startArgs = f.client.start.mock.calls.at(-1) as unknown[];
	expect(startArgs).toHaveLength(6);
	expect(startArgs.at(-1)).toBe("code-review");
	const sendArgs = f.client.send.mock.calls.at(-1);
	expect(sendArgs?.at(-1)).toBe("code-review");
	await f.service.resume(owner, thread.id);
	const resumeArgs = f.client.resume.mock.calls.at(-1) as unknown[];
	expect(resumeArgs).toHaveLength(6);
	expect(resumeArgs.at(-1)).toBe("code-review");
	f.records.get(thread.id)!.status = "uncertain";
	await f.service.recover(owner, { ticketThreadIds: new Set([thread.id]) });
	const reconcileArgs = f.client.reconcile.mock.calls.at(-1) as unknown[];
	expect(reconcileArgs).toHaveLength(7);
	expect(reconcileArgs[5]).toBeUndefined();
	expect(reconcileArgs.at(-1)).toBe("code-review");
	await f.service.shutdown();
});

test("wakes scheduling for managed context and request updates", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(owner, projectId, "Implementer");
	await f.service.dispatch(owner, thread.id, "Work");
	const codexId = f.records.get(thread.id)!.codexId!;
	f.changed(codexId);
	await f.service.get(owner, thread.id);
	expect(f.wakeScheduler).not.toHaveBeenCalled();
	f.changed(codexId, true);
	f.changed(codexId, true);
	await f.service.get(owner, thread.id);
	expect(f.wakeScheduler).toHaveBeenCalledTimes(2);
	await f.service.shutdown();
});

test("planner and standalone threads pass the configured override through", async () => {
	const configuration = { kind: "openai", compactionThresholdTokens: 8000 } as const;
	const f = setup(undefined, () => configuration);
	const planner = await f.service.createTicketThread(
		owner,
		projectId,
		"Planner",
		undefined,
		undefined,
		undefined,
		"planning",
	);
	const chat = await f.service.create(owner, projectId, "Chat");
	await f.service.dispatch(owner, planner.thread.id, "Plan");
	await f.service.send(owner, chat.thread.id, "Chat");
	expect(f.client.start.mock.calls).toHaveLength(2);
	expect(f.client.start).toHaveBeenNthCalledWith(1, expect.any(String), configuration, projectId, undefined);
	expect(f.client.start).toHaveBeenNthCalledWith(2, expect.any(String), configuration, projectId, chat.thread.id);
	await f.service.shutdown();
});

test("legacy managed role is resolved before recovery reconciles its provider", async () => {
	const f = setup(undefined, () => ({ kind: "openai", compactionThresholdTokens: 8000 }));
	const { thread } = await f.service.createTicketThread(owner, projectId, "Legacy");
	await f.service.dispatch(owner, thread.id, "Work");
	f.records.get(thread.id)!.status = "uncertain";
	f.store.role.mockResolvedValue("implementation");
	await f.service.recover(owner, { ticketThreadIds: new Set([thread.id]) });
	expect(f.client.reconcile).toHaveBeenCalledWith(
		expect.any(String),
		expect.any(String),
		{ kind: "openai" },
		projectId,
		undefined,
		undefined,
		{ role: "implementation", threadId: thread.id },
	);
	expect(f.records.get(thread.id)?.managedRole).toBe("implementation");
});

test("ticket setup does not restrict concurrent standalone submissions", async () => {
	const { service, workspaces } = setup();
	const chats = await Promise.all([1, 2, 3].map((n) => service.create(owner, projectId, `Chat ${n}`)));
	for (const chat of chats.slice(0, 2)) await service.send(owner, chat.thread.id, "Work");
	const pending = Promise.withResolvers<Awaited<ReturnType<IAgentWorkspaces["create"]>>>();
	vi.mocked(workspaces.create).mockReturnValueOnce(pending.promise);
	const planning = service.createTicketThread(owner, projectId, "Ticket planning");
	await service.send(owner, chats[2]!.thread.id, "Work");
	pending.reject(new Error("Workspace unavailable"));
	await expect(planning).rejects.toThrow("Workspace unavailable");
	await service.createTicketThread(owner, projectId, "Queued planning");
	expect(workspaces.create).toHaveBeenCalledTimes(5);
	await service.shutdown();
});
test("shutdown drains an accepted chat creation before storage may close", async () => {
	const { service, workspaces } = setup();
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const create = vi.mocked(workspaces.create).getMockImplementation()!;
	vi.mocked(workspaces.create).mockImplementation(async (...args) => {
		await gate;
		return create(...args);
	});
	const creation = service.create(owner, projectId, "Pending");
	let stopped = false;
	const shutdown = service.shutdown().then(() => {
		stopped = true;
	});
	try {
		await Promise.resolve();
		await Promise.resolve();
		expect(stopped).toBe(false);
	} finally {
		release();
		await creation;
		await shutdown;
	}
});
test("connection loss requires explicit reconciliation; uncertain turns are never sent again", async () => {
	const { service, client, records, views, changed } = setup();
	const { thread } = await service.create(owner, projectId, "Chat");
	await service.send(owner, thread.id, "Work");
	const codexId = records.get(thread.id)!.codexId!;
	views.get(codexId)!.status = "uncertain";
	changed(codexId);
	expect((await service.get(owner, thread.id)).thread.status).toBe("uncertain");
	await expect(service.send(owner, thread.id, "Retry")).rejects.toThrow("agent-conflict");
	await service.resume(owner, thread.id);
	expect(client.resume).toHaveBeenCalledOnce();
	expect(client.send).toHaveBeenCalledOnce();
	await service.send(owner, thread.id, "Continue");
	expect(client.send).toHaveBeenCalledTimes(2);
	await service.shutdown();
});
test("authorization precedes storage/workspace/runtime access; failed worktree verification prevents execution", async () => {
	const { service, workspaces, client } = setup();
	await expect(service.create({ username: "outsider" }, projectId, "Chat")).rejects.toThrow("Access denied");
	expect(workspaces.create).not.toHaveBeenCalled();
	const { thread } = await service.create(owner, projectId, "Chat");
	vi.mocked(workspaces.resolve).mockRejectedValue(new Error("Invalid worktree"));
	await expect(service.send(owner, thread.id, "Work")).rejects.toThrow();
	expect(client.send).not.toHaveBeenCalled();
	for (const operation of [
		() => service.get({ username: "outsider" }, thread.id),
		() => service.reply({ username: "outsider" }, thread.id, { requestId: "x", decision: "accept" }),
		() => service.interrupt({ username: "outsider" }, thread.id),
	])
		await expect(operation()).rejects.toThrow("Access denied");
	await service.shutdown();
});
test("preemption interrupts the victim turn, keeps the record usable, and blocks reply and steering until a fresh dispatch", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(owner, projectId, "Victim");
	await f.service.dispatch(owner, thread.id, "Implement", { ticketId: "TASK-1", phase: "implementation" });
	const codexId = f.records.get(thread.id)!.codexId!;
	f.client.interrupt.mockImplementation(async (id: string, turnId: string) => {
		expect(turnId).toBe("turn");
		f.views.get(id)!.status = "interrupted";
	});
	expect(await f.service.preemptTicket(owner, thread.id)).toBe(true);
	expect(f.client.interrupt).toHaveBeenCalledWith(codexId, "turn");
	// Preemption keeps the thread record, its identity, and never abandons it.
	expect(f.records.get(thread.id)).toMatchObject({ codexId, status: "interrupted" });
	expect(f.records.get(thread.id)!.abandoned).toBeUndefined();
	// Steering and approval replies conflict until a fresh dispatch clears the block.
	f.records.get(thread.id)!.status = "running";
	await expect(f.service.steer(owner, thread.id, "turn", "Feedback")).rejects.toThrow("agent-conflict");
	f.records.get(thread.id)!.status = "waiting";
	await expect(f.service.reply(owner, thread.id, { requestId: "approval", decision: "accept" })).rejects.toThrow(
		"agent-conflict",
	);
	expect(f.client.reply).not.toHaveBeenCalled();
	// A fresh dispatch reopens the same thread for steering and a new turn.
	f.records.get(thread.id)!.status = "interrupted";
	await f.service.dispatch(owner, thread.id, "Continue", { ticketId: "TASK-1", phase: "implementation" });
	expect(f.records.get(thread.id)).toMatchObject({ codexId, status: "running" });
	expect(f.client.send).toHaveBeenCalledTimes(2);
	await f.service.steer(owner, thread.id, "turn", "Focus on tests");
	expect(f.client.steer).toHaveBeenCalledWith(
		codexId,
		"turn",
		"Focus on tests",
		`/data/worktrees/${f.records.get(thread.id)!.workspaceId}`,
	);
	await f.service.shutdown();
});
test("cache pressure reloads a settled chat and its managed outcome from persistent history", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(owner, projectId, "Implementer");
	await f.service.dispatch(owner, thread.id, "Report");
	const codexId = f.records.get(thread.id)!.codexId!;
	Object.assign(f.views.get(codexId)!, { status: "completed", finalAnswer: "Report body" });
	// Eviction removes the resident view; the service reloads bounded history instead of failing.
	f.client.loadHistory.mockImplementationOnce(async (key: string) => {
		const view: AgentRuntimeView = {
			status: "completed",
			turnId: "turn",
			finalAnswer: "Report body",
			items: [],
			requests: [],
			truncated: false,
		};
		f.views.set(key, view);
		return view;
	});
	f.views.delete(codexId);
	await expect(f.service.finalAnswer(owner, thread.id, "turn")).resolves.toBe("Report body");
	expect(f.client.loadHistory).toHaveBeenCalledWith(codexId);
	// A failed history read surfaces the miss instead of inventing an outcome or a view.
	f.views.delete(codexId);
	f.client.loadHistory.mockRejectedValueOnce(new AgentError("agent-unavailable"));
	await expect(f.service.finalAnswer(owner, thread.id, "turn")).rejects.toThrow("agent-unavailable");
	expect(f.views.has(codexId)).toBe(false);
	await f.service.shutdown();
});

test("a late title for an evicted chat persists without recreating a runtime view", async () => {
	const f = setup();
	const { thread } = await f.service.create(owner, projectId, "Chat");
	await f.service.send(owner, thread.id, "Work");
	const codexId = f.records.get(thread.id)!.codexId!;
	expect(f.views.has(codexId)).toBe(true);
	f.rename(codexId, "Renamed chat");
	await vi.waitFor(() => expect(f.records.get(thread.id)?.title).toBe("Renamed chat"));
	// A title for an unknown thread cannot recreate a view or a record.
	f.rename("codex-unknown", "Stranger");
	await expect(f.service.get(owner, thread.id)).resolves.toMatchObject({ thread: { title: "Renamed chat" } });
	expect([...f.views.keys()]).toEqual([codexId]);
	await f.service.shutdown();
});

test("preemption stays unsettled while ownership is unverified or the turn remains active", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(owner, projectId, "Victim");
	await f.service.dispatch(owner, thread.id, "Implement", { ticketId: "TASK-1", phase: "implementation" });
	f.records.get(thread.id)!.executionOwner = "exec-1";
	f.client.executionState = () => "unknown";
	expect(await f.service.preemptTicket(owner, thread.id)).toBe(false);
	expect(f.client.reconcile).not.toHaveBeenCalled();
	expect(f.client.interrupt).not.toHaveBeenCalled();
	f.client.executionState = () => "current";
	f.client.interrupt.mockRejectedValueOnce(new Error("runtime down"));
	expect(await f.service.preemptTicket(owner, thread.id)).toBe(false);
	expect(f.client.interrupt).toHaveBeenCalledOnce();
	expect(await f.service.preemptTicket(owner, thread.id)).toBe(false);
	expect(f.client.interrupt).toHaveBeenLastCalledWith("codex-1", "turn", "exec-1");
	expect(f.pool.activeIds()).toContain(thread.id);
	f.client.interrupt.mockImplementation(async (id: string) => {
		f.views.get(id)!.status = "interrupted";
	});
	expect(await f.service.preemptTicket(owner, thread.id)).toBe(true);
	expect(f.client.interrupt).toHaveBeenCalledTimes(3);
	expect(f.pool.activeIds()).not.toContain(thread.id);
	expect(f.records.get(thread.id)!.abandoned).toBeUndefined();
	await f.service.shutdown();
});
test("preemption never targets standalone chats and requires owner authorization", async () => {
	const f = setup();
	const chat = await f.service.create(owner, projectId, "Chat");
	expect(await f.service.preemptTicket(owner, chat.thread.id)).toBe(false);
	await expect(f.service.preemptTicket({ username: "outsider" }, chat.thread.id)).rejects.toThrow("Access denied");
	await f.service.shutdown();
});
test("incremental updates authorize owners, validate cursors and fall back to fresh snapshots", async () => {
	const f = setup();
	const { thread } = await f.service.create(owner, projectId, "Chat");
	await f.service.send(owner, thread.id, "Hello");
	const view = f.views.get("codex-1")!;
	view.items.push({ id: "answer", role: "assistant", text: "Hel" });
	f.recordEdit("codex-1", "answer");
	await expect(f.service.updates({ username: "outsider" }, thread.id)).rejects.toThrow("Access denied");
	const bootstrap = await f.service.updates(owner, thread.id);
	expect(bootstrap.kind).toBe("snapshot");
	if (bootstrap.kind !== "snapshot") throw new Error("Expected a snapshot");
	const cursor = bootstrap.cursor!;
	expect(cursor.split(":")).toHaveLength(4);
	expect(cursor.split(":")[1]).toBe(thread.id);
	expect(bootstrap.view.items.map((item) => item.id)).toEqual(["answer"]);
	expect(bootstrap.view.thread.id).toBe(thread.id);
	await expect(f.service.updates(owner, thread.id, "not-a-cursor")).rejects.toThrow("invalid-request");
	await expect(f.service.updates(owner, thread.id, `1:${thread.id}:1`)).rejects.toThrow("invalid-request");
	await expect(f.service.updates(owner, thread.id, "1:not-a-uuid:1:1")).rejects.toThrow("invalid-request");
	let fullReads = 0;
	const read = f.client.read.bind(f.client);
	f.client.read = (key: string) => {
		fullReads += 1;
		return read(key);
	};
	// Steady-state streaming sends one item upsert per coalesced read and never clones the transcript.
	view.items[0] = { id: "answer", role: "assistant", text: "Hello" };
	f.recordEdit("codex-1", "answer");
	let updates = await f.service.updates(owner, thread.id, cursor);
	expect(updates.kind).toBe("delta");
	expect(fullReads).toBe(0);
	if (updates.kind !== "delta") throw new Error("Expected a delta");
	expect(updates.base).toBe(cursor);
	expect(updates.removed).toEqual([]);
	expect(updates.upserts).toEqual([{ item: { id: "answer", role: "assistant", text: "Hello" }, index: 0 }]);
	expect(updates.metadata.requests).toEqual([]);
	// A merged delta view matches a full read at the same fixture state.
	const merged = { ...updates.metadata, items: updates.upserts.map(({ item }) => item) };
	const full = await f.service.get(owner, thread.id);
	expect(merged).toEqual(full);
	expect(fullReads).toBe(1);
	// A metadata-only change sends zero transcript items but replaces non-item fields wholesale.
	view.requests = [{ id: "request", kind: "input", description: "Proceed?", questions: [] }];
	view.status = "waiting";
	f.views.get("codex-1")!.status = "waiting";
	const metadataOnly = await f.service.updates(owner, thread.id, updates.cursor!);
	expect(metadataOnly.kind).toBe("delta");
	if (metadataOnly.kind !== "delta") throw new Error("Expected a delta");
	expect(metadataOnly.upserts).toEqual([]);
	expect(metadataOnly.removed).toEqual([]);
	expect(metadataOnly.metadata.requests).toEqual(view.requests);
	expect(metadataOnly.metadata.thread.status).toBe("waiting");
	expect(fullReads).toBe(1);
	// Notification-driven persistence runs without any full-transcript read.
	view.status = "completed";
	f.changed("codex-1");
	const settled = await f.service.updates(owner, thread.id, metadataOnly.cursor!);
	expect(settled.kind).toBe("delta");
	expect(f.records.get(thread.id)!.status).toBe("completed");
	expect(fullReads).toBe(1);
	// Wrong-chat, stale-generation and expired-revision cursors all fall back to a snapshot.
	const other = await f.service.create(owner, projectId, "Other");
	await f.service.send(owner, other.thread.id, "Hello");
	const foreign = await f.service.updates(owner, other.thread.id);
	expect(foreign.kind).toBe("snapshot");
	if (foreign.kind !== "snapshot") throw new Error("Expected a snapshot");
	expect(await f.service.updates(owner, thread.id, foreign.cursor!)).toMatchObject({ kind: "snapshot" });
	const journal = f.journals.get("codex-1")!;
	f.journals.set("codex-1", { generation: journal.generation + 1, revision: journal.revision, entries: [] });
	expect(await f.service.updates(owner, thread.id, updates.cursor!)).toMatchObject({ kind: "snapshot" });
	for (let index = 0; index < 1025; index++) f.recordEdit("codex-1", "answer");
	const current = await f.service.updates(owner, thread.id, undefined);
	expect(current.kind).toBe("snapshot");
	if (current.kind !== "snapshot") throw new Error("Expected a snapshot");
	expect(await f.service.updates(owner, thread.id, cursor)).toMatchObject({ kind: "snapshot" });
	await f.service.shutdown();
});
test("incremental updates serve snapshot-only views for chats without a live transcript", async () => {
	const f = setup();
	const { thread } = await f.service.createTicketThread(owner, projectId, "Victim");
	const updates = await f.service.updates(owner, thread.id);
	expect(updates).toMatchObject({ kind: "snapshot", cursor: null });
	await f.service.shutdown();
});

/**
 * Opt-in local sizing measurement for incremental transcript updates. Seed a 500-item chat whose
 * transcript sits near the 240,000-character text limit, then replay one deterministic activity trace
 * (one growing assistant item, 240 coalesced refreshes) through both the former full-view refresh and
 * the incremental updates path. Run with FORGE_BENCH_AGENT_UPDATES=1 on the base and implementation
 * revisions to compare. Response bytes, item validations and clone counts are asserted; elapsed time is
 * reported, not gated.
 */
const benchmark = process.env["FORGE_BENCH_AGENT_UPDATES"] === "1" ? test : test.skip;
benchmark(
	"incremental transcript update sizing benchmark (opt-in)",
	async () => {
		const refreshes = 240;
		const itemCount = 500;
		// 500 items keep the transcript near the 240,000-character text limit without exceeding the
		// 32,000-character per-item bound: 499 settled items of 432 characters plus one growing item.
		const settledText = "x".repeat(432);
		const growth = 100;
		const f = setup();
		const { thread } = await f.service.create(owner, projectId, "Chat");
		await f.service.send(owner, thread.id, "Hello");
		const runtime = f.views.get("codex-1")!;
		runtime.items = [
			...Array.from({ length: itemCount - 1 }, (_item, index) => ({
				id: `settled-${index}`,
				role: "assistant" as const,
				text: settledText,
			})),
			{ id: "growing", role: "assistant" as const, text: "" },
		];
		let fullReads = 0;
		const read = f.client.read.bind(f.client);
		f.client.read = (key: string) => {
			fullReads += 1;
			return read(key);
		};
		const utf8 = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
		const measure = {
			fullView: { bytes: 0, validations: 0, clones: 0, elapsedMs: 0 },
			updates: { bytes: 0, validations: 0, clones: 0, elapsedMs: 0 },
			bootstrap: { bytes: 0, validations: 0, clones: 0, elapsedMs: 0 },
			notifications: { clones: 0, elapsedMs: 0 },
		};
		let cursor: string | undefined;
		const started = performance.now();
		for (let index = 0; index < refreshes; index++) {
			// One deterministic activity trace feeds both paths: a single item grows and is journaled once.
			runtime.items[itemCount - 1] = {
				id: "growing",
				role: "assistant",
				text: `${runtime.items[itemCount - 1]!.text}${"g".repeat(growth)}`,
			};
			f.recordEdit("codex-1", "growing");
			const fullBefore = fullReads;
			const fullElapsed = performance.now();
			const full = agentViewSchema.parse(await f.service.get(owner, thread.id));
			measure.fullView.bytes += utf8(full);
			measure.fullView.validations += full.items.length;
			measure.fullView.clones += fullReads - fullBefore;
			measure.fullView.elapsedMs += performance.now() - fullElapsed;
			const deltaBefore = fullReads;
			const deltaElapsed = performance.now();
			const updates = agentUpdatesSchema.parse(await f.service.updates(owner, thread.id, cursor));
			const deltaMs = performance.now() - deltaElapsed;
			if (cursor === undefined) {
				// The bootstrap snapshot is a full projection and is reported separately from steady state.
				measure.bootstrap.bytes += utf8(updates);
				measure.bootstrap.validations +=
					updates.kind === "delta" ? updates.upserts.length : updates.view.items.length;
				measure.bootstrap.clones += fullReads - deltaBefore;
				measure.bootstrap.elapsedMs += deltaMs;
			} else {
				measure.updates.clones += fullReads - deltaBefore;
				measure.updates.bytes += utf8(updates);
				measure.updates.validations +=
					updates.kind === "delta" ? updates.upserts.length : updates.view.items.length;
				measure.updates.elapsedMs += deltaMs;
			}
			cursor = updates.kind === "delta" ? updates.cursor : (updates.cursor ?? undefined);
			// Notification-driven persistence runs between refreshes and must not clone the transcript.
			const notifyBefore = fullReads;
			const notifyElapsed = performance.now();
			f.changed("codex-1");
			await sleep(0);
			measure.notifications.clones += fullReads - notifyBefore;
			measure.notifications.elapsedMs += performance.now() - notifyElapsed;
		}
		const round = (value: number): number => Math.round(value * 1000) / 1000;
		const summary = {
			dataset: {
				items: itemCount,
				settledCharacters: settledText.length,
				growth,
				refreshes,
				node: process.version,
			},
			bootstrap: {
				responseBytes: measure.bootstrap.bytes,
				itemValidations: measure.bootstrap.validations,
				transcriptClones: measure.bootstrap.clones,
				elapsedMs: round(measure.bootstrap.elapsedMs),
			},
			fullView: {
				responseBytes: measure.fullView.bytes,
				itemValidations: measure.fullView.validations,
				transcriptClones: measure.fullView.clones,
				elapsedMs: round(measure.fullView.elapsedMs),
			},
			updates: {
				responseBytes: measure.updates.bytes,
				itemValidations: measure.updates.validations,
				transcriptClones: measure.updates.clones,
				elapsedMs: round(measure.updates.elapsedMs),
			},
			notificationPath: {
				transcriptClones: measure.notifications.clones,
				elapsedMs: round(measure.notifications.elapsedMs),
			},
			responseBytesRatio: round(measure.fullView.bytes / measure.updates.bytes),
			elapsed: round(performance.now() - started),
		};
		console.info(`FORGE_BENCH_AGENT_UPDATES ${JSON.stringify(summary)}`);
		expect(measure.fullView.validations).toBe(refreshes * itemCount);
		// The bootstrap snapshot validates the whole transcript once; every later refresh validates one item.
		expect(measure.bootstrap.validations).toBe(itemCount);
		expect(measure.updates.validations).toBe(refreshes - 1);
		expect(measure.fullView.clones).toBe(refreshes);
		expect(measure.updates.clones).toBe(0);
		expect(measure.notifications.clones).toBe(0);
		expect(measure.fullView.bytes).toBeGreaterThan(measure.updates.bytes * 10);
		await f.service.shutdown();
	},
	300_000,
);

test("live standalone completions record decisions, suppress viewed chats and exclude ineligible chats", async () => {
	const recordChatCompletion = vi.fn<IChatCompletionRecorder["recordChatCompletion"]>(async () => {});
	let currentTime = new Date(createdAt).getTime();
	const presence = new ChatViewPresence(() => currentTime);
	const f = setup(undefined, undefined, undefined, undefined, false, undefined, undefined, presence, {
		recordChatCompletion,
	});
	try {
		const { thread } = await f.service.create(owner, projectId, "Standalone");
		await f.service.send(owner, thread.id, "Work");
		const codexId = f.records.get(thread.id)!.codexId!;
		f.changed(codexId, false, { turnId: "turn-9", answer: "All done" });
		await sleep(0);
		expect(recordChatCompletion).toHaveBeenCalledWith(thread.id, "turn-9", createdAt, {
			kind: "deliver",
			excerpt: "All done",
		});
		// A fresh lease for the exact chat suppresses delivery until it expires.
		presence.report("view-1", thread.id, 1, true);
		f.changed(codexId, false, { turnId: "turn-10", answer: "Seen live" });
		currentTime += 15_001;
		await sleep(0);
		expect(recordChatCompletion).toHaveBeenLastCalledWith(thread.id, "turn-10", createdAt, { kind: "suppress" });
		f.changed(codexId, false, { turnId: "turn-11", answer: "After expiry" });
		await sleep(0);
		expect(recordChatCompletion).toHaveBeenLastCalledWith(thread.id, "turn-11", createdAt, {
			kind: "deliver",
			excerpt: "After expiry",
		});
		// Completion-free updates never record.
		f.changed(codexId);
		await sleep(0);
		expect(recordChatCompletion).toHaveBeenCalledTimes(3);
		// Managed, abandoned and upstream-recovery chats are excluded.
		const managed = await f.service.createTicketThread(owner, projectId, "Managed");
		await f.service.dispatch(owner, managed.thread.id, "Work", { ticketId: "TASK-1", phase: "implementation" });
		f.changed(f.records.get(managed.thread.id)!.codexId!, false, { turnId: "turn-m", answer: "Managed" });
		await sleep(0);
		Object.assign(f.records.get(thread.id)!, { abandoned: true });
		f.changed(codexId, false, { turnId: "turn-12", answer: "Abandoned" });
		await sleep(0);
		Object.assign(f.records.get(thread.id)!, { abandoned: false, upstreamRecovery: true });
		f.changed(codexId, false, { turnId: "turn-13", answer: "Recovery" });
		await sleep(0);
		expect(recordChatCompletion).toHaveBeenCalledTimes(3);
	} finally {
		await f.service.shutdown();
	}
});

test("chat completion write failures are logged without blocking persistence", async () => {
	const recordChatCompletion = vi.fn<IChatCompletionRecorder["recordChatCompletion"]>(async () => {
		throw new Error("store unavailable");
	});
	const f = setup(undefined, undefined, undefined, undefined, false, undefined, undefined, undefined, {
		recordChatCompletion,
	});
	try {
		const { thread } = await f.service.create(owner, projectId, "Standalone");
		await f.service.send(owner, thread.id, "Work");
		const codexId = f.records.get(thread.id)!.codexId!;
		f.views.get(codexId)!.status = "completed";
		f.changed(codexId, false, { turnId: "turn-1", answer: "Done" });
		await sleep(0);
		expect(recordChatCompletion).toHaveBeenCalledTimes(1);
		expect(f.records.get(thread.id)?.status).toBe("completed");
		await expect(f.service.get(owner, thread.id)).resolves.toMatchObject({ thread: { status: "completed" } });
	} finally {
		await f.service.shutdown();
	}
});

test("live completion decisions preserve fallback deliveries and viewed suppressions through replay and restart", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-chat-completion-"));
	const path = join(root, "db.sqlite");
	let database = new SqliteDatabase(path);
	let currentTime = Date.parse(createdAt);
	const now = () => new Date(currentTime);
	const createFixture = async () => {
		await database.initialize();
		const store = new NotificationStore(database, now);
		await store.initialize();
		const presence = new ChatViewPresence(() => currentTime);
		const fixture = setup(undefined, undefined, undefined, undefined, false, undefined, now, presence, store);
		return { ...fixture, presence, notifications: store };
	};
	let f: Awaited<ReturnType<typeof createFixture>> | undefined;
	try {
		f = await createFixture();
		const { thread } = await f.service.create(owner, projectId, "Standalone");
		await f.service.send(owner, thread.id, "Work");
		const codexId = f.records.get(thread.id)!.codexId!;
		f.views.get(codexId)!.status = "completed";
		const source = `chat-completion:${thread.id}`;
		const fallbackTurns = ["absent", "empty", "blank"];
		f.changed(codexId, false, { turnId: "absent" });
		f.changed(codexId, false, { turnId: "empty", answer: "" });
		f.changed(codexId, false, { turnId: "blank", answer: " \t\n " });
		f.presence.report("view-1", thread.id, 1, true);
		f.changed(codexId, false, { turnId: "viewed", answer: "Seen live" });
		await f.service.get(owner, thread.id);
		const original = await f.notifications.read();
		expect(original).toEqual([
			...fallbackTurns.map((condition) => ({
				id: expect.any(String),
				source,
				condition,
				at: createdAt,
				archivedAt: null,
				excerpt: "Response complete",
			})),
			{
				id: expect.any(String),
				source,
				condition: "viewed",
				at: createdAt,
				archivedAt: createdAt,
				excerpt: null,
			},
		]);
		currentTime += 15_001;
		for (const turnId of [...fallbackTurns, "viewed"]) f.changed(codexId, false, { turnId, answer: "Late answer" });
		await f.service.get(owner, thread.id);
		expect(await f.notifications.read()).toEqual(original);

		const savedChat = f.records.get(thread.id)!;
		const savedView = f.views.get(codexId)!;
		await f.service.shutdown();
		await database.close();
		database = new SqliteDatabase(path);
		f = await createFixture();
		await f.store.insert(savedChat);
		f.views.set(codexId, savedView);
		await f.service.resume(owner, thread.id);
		f.changed(codexId, false, { turnId: "viewed", answer: "Replayed after restart" });
		f.changed(codexId, false, { turnId: "new", answer: "New answer" });
		await f.service.get(owner, thread.id);
		expect(await f.notifications.read()).toEqual([
			...original,
			{
				id: expect.any(String),
				source,
				condition: "new",
				at: now().toISOString(),
				archivedAt: null,
				excerpt: "New answer",
			},
		]);
	} finally {
		await f?.service.shutdown();
		await database.close();
		await rm(root, { recursive: true, force: true });
	}
});

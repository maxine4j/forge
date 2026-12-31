import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { ticketNotificationsSchema, type TicketNotification } from "@forge/contracts/tickets";
import { expect, test, vi } from "vitest";

import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import type { AgentThreadRecord } from "../../src/agents/types.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { ModelProviderService } from "../../src/model-providers/model-provider-service.ts";
import { ModelProviderStore } from "../../src/model-providers/model-provider-store.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { TaskAgentService } from "../../src/task-agents/task-agent-service.ts";
import { TaskAgentStore } from "../../src/task-agents/task-agent-store.ts";
import { NotificationService } from "../../src/tickets/notification-service.ts";
import { NotificationStore } from "../../src/tickets/notification-store.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

type ChatItem = Extract<TicketNotification, { chatId: string }>;
type CompletedItem = Extract<TicketNotification, { kind: "chat-completed" }>;
type RequestItem = Extract<TicketNotification, { ticket: { id: string } }>;
const chatView = (item: TicketNotification): ChatItem => item as ChatItem;
const completedView = (item: TicketNotification): CompletedItem => item as CompletedItem;
const requestView = (item: TicketNotification): RequestItem => item as RequestItem;

test("feed bootstraps once, globally orders requests, counts multiple questions once and excludes abandoned attempts", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-notification-feed-"));
	const db = new SqliteDatabase(join(root, "db.sqlite"));
	const owner = { username: "owner" };
	let at = "2026-11-14T01:00:00.000Z";
	try {
		await db.initialize();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const projects = new ProjectStore(db);
		await projects.initialize();
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt: at });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		const metadata = new NotificationStore(db, () => new Date(at));
		await metadata.initialize();
		const workspaces = new WorkspaceStore(db);
		await workspaces.initialize();
		await workspaces.insert({
			id: projectId,
			projectId,
			name: "Chat workspace",
			branch: `forge/workspace/${projectId}`,
			status: "ready",
			createdAt: at,
		});
		const chats = new AgentThreadStore(db, metadata);
		await chats.initialize();
		const jobs = new TicketWorkflowStore(db, () => new Date(at), metadata);
		await jobs.initialize();
		const one = await tickets.insert({ title: "First", description: "", projectId }, at);
		const two = await tickets.insert({ title: "Second", description: "", projectId }, at);
		const agentId = "123e4567-e89b-42d3-a456-426614174010";
		const question = { id: "question", question: "Which?", secret: false, options: ["A", "B"] };
		const agent: AgentThreadRecord = {
			id: agentId,
			projectId: agentId,
			workspaceId: agentId,
			title: "Planner",
			status: "waiting",
			createdAt: at,
			managed: true,
			requests: [
				{
					id: "multi",
					kind: "input",
					description: "Clarify",
					questions: [question, { ...question, id: "other", secret: true }],
				},
				{ id: "approval", kind: "command", description: "Run", questions: [] },
			],
		};
		const threads = new Map([[agentId, agent]]);
		await jobs.save({
			ticketId: two.id,
			phase: "planning",
			state: "running",
			plannerId: agentId,
			mergeAttempts: 0,
		});
		await metadata.sync(`agent:${agentId}`, ["multi", "approval"]);
		at = "2026-11-14T02:00:00.000Z";
		await jobs.save(
			{
				ticketId: one.id,
				phase: "planning",
				state: "idle",
				plan: { revision: 1, text: "Saved plan" },
				mergeAttempts: 0,
			},
			{ status: "in-progress" },
		);
		const feed = new NotificationService(
			metadata,
			{ listByIds: async (_actor, ids) => (await tickets.list()).filter((ticket) => ids.includes(ticket.id)) },
			{ listByIds: async () => [] },
			projects,
			{ get: async (id) => threads.get(id), pendingStandaloneRequests: () => chats.pendingStandaloneRequests() },
			new AccessService({ owner: "owner", origin: "https://forge.test" }),
		);
		await feed.initialize();
		const initial = await feed.list(owner);
		expect(initial.map((item) => ("ticket" in item ? item.ticket.id : item.chatId))).toEqual([
			two.id,
			two.id,
			one.id,
		]);
		expect(initial.map((item) => item.kind)).toEqual(["request", "request", "plan"]);
		expect(requestView(initial[0]!).request!.questions).toHaveLength(2);
		await feed.archive(owner, initial[0]!.id);
		expect(await feed.list(owner)).toEqual(initial.slice(1));
		expect(agent.requests).toHaveLength(2);
		expect((await jobs.get(one.id))?.plan?.revision).toBe(1);
		at = "2026-11-14T03:00:00.000Z";
		await feed.initialize();
		expect(await feed.list(owner)).toEqual(initial.slice(1));
		await expect(feed.list({ username: "intruder" })).rejects.toThrow("Access denied");
		agent.requests = agent.requests.filter((request) => request.id !== "approval");
		await metadata.sync(`agent:${agentId}`, ["multi"]);
		expect(await feed.list(owner)).toHaveLength(1);
		agent.abandoned = true;
		expect((await feed.list(owner)).map((item) => item.kind)).toEqual(["plan"]);
		agent.abandoned = false;
		await jobs.save({
			ticketId: two.id,
			phase: "implementation",
			state: "running",
			plannerId: agentId,
			implementerId: "123e4567-e89b-42d3-a456-426614174011",
			mergeAttempts: 0,
		});
		expect((await feed.list(owner)).map((item) => item.kind)).toEqual(["plan"]);
		await tickets.archive(one.id, at);
		expect(await feed.list(owner)).toEqual([]);

		const chat: AgentThreadRecord = {
			id: "123e4567-e89b-42d3-a456-426614174012",
			projectId,
			workspaceId: projectId,
			title: "Background chat",
			status: "running",
			createdAt: at,
			requests: [],
		};
		await chats.insert(chat);
		const request = { id: "approval", kind: "command" as const, description: "Review command", questions: [] };
		const waiting = { ...chat, status: "waiting" as const, requests: [request] };
		await chats.update(waiting, at);
		const [first] = await feed.list(owner);
		expect(first).toEqual({
			id: expect.any(String),
			at,
			kind: "chat-request",
			chatId: chat.id,
			projectId,
			title: chat.title,
			request,
		});
		at = "2026-11-14T04:00:00.000Z";
		await chats.update(waiting, at);
		await feed.initialize();
		expect(await feed.list(owner)).toEqual([first]);
		await feed.archive(owner, first!.id);
		await chats.update(waiting);
		expect(await feed.list(owner)).toEqual([]);
		expect((await chats.get(chat.id))?.requests).toEqual([request]);

		await chats.update(chat);
		expect((await metadata.read()).some((item) => item.id === first!.id)).toBe(false);
		await chats.update({ ...waiting, title: "Updated chat title" }, at);
		const [recurring] = await feed.list(owner);
		expect(recurring).toMatchObject({ kind: "chat-request", at, title: "Updated chat title" });
		expect(recurring?.id).not.toBe(first!.id);
		await chats.update(chat);
		expect(await feed.list(owner)).toEqual([]);

		// An older record with a pending request receives an identity on startup reconciliation.
		const legacy = { ...waiting, id: "123e4567-e89b-42d3-a456-426614174013" };
		await new AgentThreadStore(db).insert(legacy);
		expect(await feed.list(owner)).toEqual([]);
		await feed.initialize();
		expect(await feed.list(owner)).toMatchObject([{ kind: "chat-request", chatId: legacy.id, at }]);
		await chats.recover();
		expect(await feed.list(owner)).toEqual([]);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("chat completions join the shared bell with current labels, order, archive once and survive restarts", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-notification-completions-"));
	const path = join(root, "db.sqlite");
	const owner = { username: "owner" };
	const projectId = "123e4567-e89b-42d3-a456-426614174000";
	const chatId = "123e4567-e89b-42d3-a456-426614174020";
	const otherChatId = "123e4567-e89b-42d3-a456-426614174021";
	const missingChatId = "123e4567-e89b-42d3-a456-426614174022";
	const build = async (createdAt: string) => {
		const database = new SqliteDatabase(path);
		await database.initialize();
		const metadata = new NotificationStore(database, () => new Date(createdAt));
		await metadata.initialize();
		const projects = new ProjectStore(database);
		await projects.initialize();
		const existingProject = await projects.get(projectId);
		if (!existingProject) {
			await projects.insert({ id: projectId, name: "Alpha project", status: "ready", createdAt });
			const workspaces = new WorkspaceStore(database);
			await workspaces.initialize();
			await workspaces.insert({
				id: projectId,
				projectId,
				name: "Chat workspace",
				branch: `forge/workspace/${projectId}`,
				status: "ready",
				createdAt,
			});
		}
		const chats = new AgentThreadStore(database, metadata);
		await chats.initialize();
		const tickets = new TicketStore(database);
		await tickets.initialize();
		const jobs = new TicketWorkflowStore(database, () => new Date(createdAt), metadata);
		await jobs.initialize();
		const feed = new NotificationService(
			metadata,
			{ listByIds: async (_actor, ids) => (await tickets.list()).filter((ticket) => ids.includes(ticket.id)) },
			{ listByIds: async () => [] },
			projects,
			{ get: async (id) => chats.get(id), pendingStandaloneRequests: () => chats.pendingStandaloneRequests() },
			new AccessService({ owner: "owner", origin: "https://forge.test" }),
		);
		await feed.initialize();
		return { database, metadata, chats, tickets, feed };
	};
	let environment = await build("2026-11-14T01:00:00.000Z");
	try {
		const { chats, tickets, feed, database, metadata } = environment;
		await chats.insert({
			id: chatId,
			projectId,
			workspaceId: projectId,
			title: "Follow-up chat",
			status: "running",
			createdAt: "2026-11-14T01:00:00.000Z",
			requests: [],
		});
		await chats.insert({
			id: otherChatId,
			projectId,
			workspaceId: projectId,
			title: "   ",
			status: "running",
			createdAt: "2026-11-14T01:00:00.000Z",
			requests: [],
		});
		const ticket = await tickets.insert(
			{ title: "Board work", description: "", projectId },
			"2026-11-14T01:30:00.000Z",
		);
		await tickets.move(ticket.id, { status: "in-progress" });
		// A suppressed decision, one delivered completion, another delivered completion and a
		// completion for a chat that no longer exists.
		await database.run("INSERT INTO ticket_notifications(source,condition,at,archivedAt) VALUES(?,?,?,?)", [
			`chat-completion:${chatId}`,
			"turn-1",
			"2026-11-14T02:00:00.000Z",
			"2026-11-14T02:00:00.000Z",
		]);
		await metadata.recordChatCompletion(chatId, "turn-1", "2026-11-14T02:30:00.000Z", { kind: "deliver" });
		await metadata.recordChatCompletion(chatId, "turn-2", "2026-11-14T02:00:00.000Z", {
			kind: "deliver",
			excerpt: "**Done**\r\n\r\n- First\u0000step\r\n- Second step  ",
		});
		await metadata.recordChatCompletion(otherChatId, "turn-1", "2026-11-14T03:00:00.000Z", { kind: "deliver" });
		await metadata.recordChatCompletion(missingChatId, "turn-1", "2026-11-14T04:00:00.000Z", { kind: "deliver" });
		const listed = await feed.list(owner);
		expect(listed.map((item) => item.kind)).toEqual(["chat-completed", "chat-completed"]);
		expect(listed[0]).toEqual({
			id: expect.any(String),
			at: "2026-11-14T02:00:00.000Z",
			kind: "chat-completed",
			projectId,
			projectName: "Alpha project",
			chatId,
			title: "Follow-up chat",
			excerpt: "**Done**\n\n- First step\n- Second step",
		});
		expect(listed[1]).toMatchObject({ at: "2026-11-14T03:00:00.000Z", chatId: otherChatId, title: "Forge chat" });
		// Archival hides the entry and keeps the row archived; reopening the chat does not revive it.
		await feed.archive(owner, listed[0]!.id);
		expect((await feed.list(owner)).map((item) => chatView(item).chatId)).toEqual([otherChatId]);
		await chats.update({ ...(await chats.get(chatId))!, status: "waiting" });
		expect((await feed.list(owner)).map((item) => chatView(item).chatId)).toEqual([otherChatId]);
		await database.close();

		// A restart preserves the archived decision, the delivered excerpt and the stable identity.
		environment = await build("2026-11-14T05:00:00.000Z");
		for (const turn of ["turn-1", "turn-2"])
			await environment.metadata.recordChatCompletion(chatId, turn, "2026-11-14T05:00:00.000Z", {
				kind: "deliver",
			});
		expect((await environment.feed.list(owner)).map((item) => item.id)).toEqual([listed[1]!.id]);
		// A later successful turn adds a separate entry; the archived one stays hidden.
		await environment.metadata.recordChatCompletion(chatId, "turn-3", "2026-11-14T06:00:00.000Z", {
			kind: "deliver",
			excerpt: `**Third answer** ${"🎉".repeat(125)}`,
		});
		expect(
			ticketNotificationsSchema
				.parse(await environment.feed.list(owner))
				.map((item) => [completedView(item).kind, completedView(item).chatId, completedView(item).excerpt]),
		).toEqual([
			["chat-completed", otherChatId, "Response complete"],
			["chat-completed", chatId, `**Third answer** ${"🎉".repeat(125)}`],
		]);
		// Ineligible targets are skipped without loading transcripts.
		await environment.chats.update({ ...(await environment.chats.get(otherChatId))!, managed: true });
		expect((await environment.feed.list(owner)).map((item) => chatView(item).chatId)).toEqual([chatId]);
		await environment.chats.update({
			...(await environment.chats.get(otherChatId))!,
			managed: undefined,
			abandoned: true,
		});
		expect((await environment.feed.list(owner)).map((item) => chatView(item).chatId)).toEqual([chatId]);
		await environment.chats.update({ ...(await environment.chats.get(otherChatId))!, abandoned: undefined });
		expect((await environment.feed.list(owner)).map((item) => chatView(item).chatId)).toEqual([
			otherChatId,
			chatId,
		]);
	} finally {
		await environment.database.close().catch(() => {});
		await rm(root, { recursive: true, force: true });
	}
});

test.each([false, true])("visible feed costs stay fixed as archived history grows (mixed: %s)", async (mixed) => {
	const root = await mkdtemp(join(tmpdir(), "forge-notification-growth-"));
	const database = new SqliteDatabase(join(root, "db.sqlite"));
	const at = "2026-11-14T01:00:00.000Z";
	const projectId = "123e4567-e89b-42d3-a456-426614174000";
	const chat: AgentThreadRecord = {
		id: "123e4567-e89b-42d3-a456-426614174020",
		projectId,
		workspaceId: projectId,
		title: "Current chat",
		status: "waiting",
		createdAt: at,
		requests: [{ id: "approval", kind: "command", description: "Run", questions: [] }],
	};
	try {
		await database.initialize();
		const metadata = new NotificationStore(database, () => new Date(at));
		await metadata.initialize();
		const projects = new ProjectStore(database);
		await projects.initialize();
		const tickets = new TicketStore(database);
		await tickets.initialize();
		const jobs = new TicketWorkflowStore(database, () => new Date(at), metadata);
		await jobs.initialize();
		const feed = new NotificationService(
			metadata,
			{ listByIds: async (_actor, ids) => (await tickets.list()).filter((ticket) => ids.includes(ticket.id)) },
			{ listByIds: async () => [] },
			projects,
			{
				get: async (id) => (id === chat.id ? chat : undefined),
				pendingStandaloneRequests: async () => (mixed ? [chat] : []),
			},
			new AccessService({ owner: "owner", origin: "https://forge.test" }),
		);
		if (mixed) {
			await projects.insert({ id: projectId, name: "Current project", status: "ready", createdAt: at });
			const ticket = await tickets.insert({ title: "Board work", description: "", projectId }, at);
			await jobs.save(
				{
					ticketId: ticket.id,
					phase: "planning",
					state: "idle",
					plan: { revision: 1, text: "Saved plan" },
					mergeAttempts: 0,
				},
				{ status: "in-progress" },
			);
			await metadata.sync(`agent:${chat.id}`, ["approval"]);
			await metadata.recordChatCompletion(chat.id, "turn-1", at, { kind: "deliver" });
		}

		const refresh = async () => {
			const all = vi.spyOn(database, "all");
			const readVisible = vi.spyOn(metadata, "readVisible");
			try {
				const cards = await feed.list({ username: "owner" });
				expect(readVisible).toHaveBeenCalledTimes(1);
				const statements = [];
				for (const [index, [sql, parameters]] of all.mock.calls.entries()) {
					if (!/\bFROM\s+ticket_notifications\b/i.test(sql)) continue;
					const rows = await all.mock.results[index]!.value;
					statements.push({ sql, parameters, rowCount: rows.length });
				}
				return { cards, statements };
			} finally {
				all.mockRestore();
				readVisible.mockRestore();
			}
		};

		const baseline = await refresh();
		expect(baseline.cards.map((card) => card.kind)).toEqual(
			mixed ? ["plan", "chat-request", "chat-completed"] : [],
		);
		expect(baseline.statements).toEqual([{ sql: expect.any(String), parameters: ["0"], rowCount: mixed ? 3 : 0 }]);
		const [statement] = baseline.statements;
		const verifyPlan = async () => {
			const plan = await database.all(`EXPLAIN QUERY PLAN ${statement!.sql}`, statement!.parameters);
			expect(plan).toEqual([
				expect.objectContaining({
					detail: expect.stringMatching(
						/^SEARCH ticket_notifications USING INDEX ticket_notifications_visible_id \(id>\?\)$/,
					),
				}),
			]);
		};
		await verifyPlan();
		let previousSize = 0;
		for (const historySize of [1_000, 10_000]) {
			await database.run(
				`WITH RECURSIVE history(n) AS (SELECT ? UNION ALL SELECT n + 1 FROM history WHERE n < ?)
				INSERT INTO ticket_notifications(source,condition,at,archivedAt,excerpt)
				SELECT 'chat-completion:unrelated', CAST(n AS TEXT), ?, ?,
					CASE WHEN n % 2 = 0 THEN 'Archived answer' END
				FROM history`,
				[previousSize + 1, historySize, at, at],
			);
			expect(await refresh()).toEqual(baseline);
			await verifyPlan();
			previousSize = historySize;
		}
	} finally {
		await database.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("quota cards identify the exhausted windows and offer the first Ollama-capable replacement in list order", async () => {
	const db = new SqliteDatabase(":memory:");
	const owner = { username: "owner" };
	const access = new AccessService({ owner: owner.username, origin: "https://forge.test" });
	const at = "2026-12-25T01:00:00.000Z";
	try {
		await db.initialize();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const projects = new ProjectStore(db);
		await projects.initialize();
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt: at });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		const metadata = new NotificationStore(db, () => new Date(at));
		await metadata.initialize();
		const jobs = new TicketWorkflowStore(db, () => new Date(at), metadata);
		await jobs.initialize();
		const providerStore = new ModelProviderStore(db);
		await providerStore.initialize();
		const providers = new ModelProviderService(providerStore, access, randomUUID, async (provider) =>
			provider.kind === "openai"
				? {
						models: [
							{
								id: "cloud-model",
								name: "Cloud",
								isDefault: true,
								supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
							},
						],
						skills: [],
					}
				: { models: [{ id: "local-model", name: "Local", isDefault: true }], skills: [] },
		);
		const cloud = await providers.create(owner, { kind: "openai", name: "Cloud" });
		const localProvider = await providers.create(owner, {
			kind: "ollama",
			name: "Local",
			endpoint: "http://local/v1",
		});
		const taskAgentStore = new TaskAgentStore(db);
		await taskAgentStore.initialize();
		const taskAgents = new TaskAgentService(taskAgentStore, providers, access, randomUUID, () => 0);
		const cloudMid = await taskAgents.save(owner, {
			name: "cloud mid",
			models: [{ providerId: cloud.id, model: "cloud-model" }],
		});
		const cloudSmart = await taskAgents.save(owner, {
			name: "cloud smart",
			models: [{ providerId: cloud.id, model: "cloud-model" }],
		});
		const localAgent = await taskAgents.save(owner, {
			name: "local",
			models: [{ providerId: localProvider.id, model: "local-model" }],
		});
		const ticket = await tickets.insert({ title: "Quota recovery", description: "", projectId }, at);
		const saveWait = (assigneeId: string, turnId = "turn-1") =>
			jobs.save(
				{
					ticketId: ticket.id,
					phase: "implementation",
					state: "quota-wait",
					implementerId: assigneeId,
					mergeAttempts: 0,
					quotaWait: {
						windows: [
							{ window: "five-hour", resetsAt: "2026-12-25T02:00:00.000Z" },
							{ window: "weekly", resetsAt: "2026-12-26T01:00:00.000Z" },
						],
						nextCheckAt: Date.parse(at) + 900_000,
						threadId: assigneeId,
						turnId,
					},
				},
				{ status: "in-progress" },
			);
		const feed = new NotificationService(
			metadata,
			{ listByIds: async (_actor, ids) => (await tickets.list()).filter((ticket) => ids.includes(ticket.id)) },
			{ listByIds: async () => [] },
			projects,
			{ get: async () => undefined, pendingStandaloneRequests: async () => [] },
			access,
			taskAgents,
		);
		await feed.initialize();

		const quotaCard = async () => {
			const [card] = await feed.list(owner);
			expect(card).toMatchObject({ kind: "quota" });
			if (card?.kind !== "quota") throw new Error("expected a quota card");
			return card;
		};
		// The interrupted OpenAI assignee is skipped; the first Ollama-capable agent in list order wins.
		await saveWait(cloudSmart.id);
		const cards = await feed.list(owner);
		expect(cards).toHaveLength(1);
		const first = await quotaCard();
		expect(first.action).toBeUndefined();
		// An OpenAI-only agent is never offered as the replacement, even before any Ollama entry exists.
		expect(first.quotaReassignment?.agentId).not.toBe(cloudMid.id);
		expect(first.quotaReassignment).toEqual({ agentId: localAgent.id, name: "local" });
		expect(first.message).toMatch(/5-hour limit and weekly limit/);
		expect(first.workflow.quotaWait).toMatchObject({
			windows: [
				{ window: "five-hour", resetsAt: "2026-12-25T02:00:00.000Z" },
				{ window: "weekly", resetsAt: "2026-12-26T01:00:00.000Z" },
			],
			threadId: cloudSmart.id,
			turnId: "turn-1",
		});
		// Refreshes keep one notification identity for the interruption.
		expect((await feed.list(owner)).map((item) => item.id)).toEqual(cards.map((item) => item.id));

		// A mixed-provider agent qualifies through its Ollama entry and sorts before the local agent.
		const mixed = await taskAgents.save(owner, {
			name: "aaa mixed",
			models: [
				{ providerId: cloud.id, model: "cloud-model" },
				{ providerId: localProvider.id, model: "local-model" },
			],
		});
		expect((await quotaCard()).quotaReassignment).toEqual({ agentId: mixed.id, name: "aaa mixed" });
		await taskAgents.retire(owner, mixed.id);
		expect((await quotaCard()).quotaReassignment).toEqual({ agentId: localAgent.id, name: "local" });

		// With the local agent as the interrupted assignee, no qualified replacement exists.
		await saveWait(localAgent.id, "turn-2");
		const noCandidate = await feed.list(owner);
		expect(noCandidate).toHaveLength(1);
		expect((await quotaCard()).quotaReassignment).toBeUndefined();
		expect(noCandidate[0]).toMatchObject({ kind: "quota" });

		// Settling the wait removes the quota card through the existing sync semantics.
		await jobs.save(
			{
				ticketId: ticket.id,
				phase: "implementation",
				state: "running",
				implementerId: localAgent.id,
				mergeAttempts: 0,
			},
			{ status: "in-progress" },
		);
		expect(await feed.list(owner)).toEqual([]);
	} finally {
		await db.close();
	}
});

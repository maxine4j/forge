import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import type { AgentThreadRecord } from "../../src/agents/types.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { NotificationService } from "../../src/tickets/notification-service.ts";
import { NotificationStore } from "../../src/tickets/notification-store.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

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
		expect(initial[0]!.request!.questions).toHaveLength(2);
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

import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import {
	archivedEpicPageSchema,
	archivedTicketPageSchema,
	ticketAgentMetricsSchema,
	ticketHistorySchema,
} from "@forge/contracts/tickets";
import Router from "@koa/router";
import { afterEach, expect, test, vi } from "vitest";

import { AccessService } from "../../src/auth/access-service.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { EpicRouter } from "../../src/epics/epic-router.ts";
import { EpicService } from "../../src/epics/epic-service.ts";
import { EpicStore } from "../../src/epics/epic-store.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { ProjectRouter } from "../../src/projects/project-router.ts";
import { ProjectService } from "../../src/projects/project-service.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { TaskAgentStore } from "../../src/task-agents/task-agent-store.ts";
import { NotificationService } from "../../src/tickets/notification-service.ts";
import { NotificationStore } from "../../src/tickets/notification-store.ts";
import { TicketHistoryService } from "../../src/tickets/ticket-history-service.ts";
import { TicketHistoryStore } from "../../src/tickets/ticket-history-store.ts";
import { TicketPrompts } from "../../src/tickets/ticket-prompts.ts";
import { TicketRouter } from "../../src/tickets/ticket-router.ts";
import { TicketService } from "../../src/tickets/ticket-service.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowService } from "../../src/tickets/ticket-workflow-service.ts";
import { TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("ticket HTTP create/read/edit/move persists and rejects invalid requests without exposing internals", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ticket-http-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Forge", status: "ready", createdAt: "2026-11-03T00:00:00.000Z" });
	const store = new TicketStore(db);
	await store.initialize();
	const access = new AccessService({ owner: "owner", origin: "https://forge.example.com" });
	const workflowStore = new TicketWorkflowStore(db);
	await workflowStore.initialize();
	const steer = vi.fn();
	const stopTicket = vi.fn(async () => true);
	const workflow = new TicketWorkflowService(
		workflowStore,
		store,
		{
			listTicketThreads: async () => [],
			stopTicket,
			preemptTicket: vi.fn(async () => true),
			assertRepositoryReady: vi.fn(async () => {}),
			catalogOptions: vi.fn(async () => ({ models: [], skills: [] })),
			createTicketThread: vi.fn(),
			dispatch: vi.fn(),
			steer,
			get: vi.fn(),
			resume: vi.fn(),
			plan: vi.fn(),
		},
		{
			isMerged: vi.fn(async () => false),
			reviewBase: vi.fn(),
			merge: vi.fn(),
			base: vi.fn(),
			candidate: vi.fn(),
		},
		{ cleanupMerged: vi.fn() },
		new TicketPrompts(),
		access,
	);
	const epics = new EpicStore(db);
	await epics.initialize();
	const service = new TicketService(
		store,
		projects,
		access,
		() => new Date("2026-11-03T00:00:00.000Z"),
		workflow,
		epics,
	);
	const epicService = new EpicService(epics, service, access, () => new Date("2026-11-03T00:00:00.000Z"), projects);
	const projectService = new ProjectService(
		projects,
		{
			prepare: async () => {},
			verify: async () => {},
			hasUpstream: async () => false,
			configureUpstream: async () => {},
			upstreamUrl: async () => {
				throw new Error("No upstream");
			},
		},
		access,
		() => projectId,
		() => new Date(),
	);
	const notificationStore = new NotificationStore(db, () => new Date());
	await notificationStore.initialize();
	const taskAgents = new TaskAgentStore(db);
	await taskAgents.initialize();
	const notifications = new NotificationService(
		notificationStore,
		service,
		epics,
		projects,
		{ get: async () => undefined, pendingStandaloneRequests: async () => [] },
		access,
	);
	const server = createServer(
		new HttpApplication(new ProjectRouter(projectService), access)
			.create([
				new TicketRouter(
					service,
					workflow,
					new TicketHistoryService(new TicketHistoryStore(db), taskAgents),
					notifications,
				),
				new EpicRouter(epicService),
			])
			.callback(),
	);
	cleanups.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const request = (path: string, method = "GET", body?: unknown) =>
		fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
			method,
			headers: {
				"x-webauth-user": "owner",
				origin: "https://forge.example.com",
				"content-type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const listPath = "tickets";
	const metrics = await request("tickets/agent-metrics");
	expect(metrics.headers.get("cache-control")).toBe("no-store");
	expect(ticketAgentMetricsSchema.parse(await metrics.json())).toEqual({ providers: [], agents: [] });
	expect(
		(
			await fetch(`http://127.0.0.1:${address.port}/api/tickets/agent-metrics`, {
				headers: { "x-webauth-user": "stranger" },
			})
		).status,
	).toBe(403);
	expect((await request("tickets/notifications")).status).toBe(200);
	expect(await (await request("tickets/notifications")).json()).toEqual([]);
	for (const id of ["0", "abc", "-1", "1.5"]) {
		expect((await request(`tickets/notifications/${id}/archive`, "POST")).status).toBe(400);
	}
	await notificationStore.sync("test", ["one"]);
	const notificationId = (await notificationStore.read())[0]!.id;
	expect((await request(`tickets/notifications/${notificationId}/archive`, "POST")).status).toBe(204);
	expect((await request(`tickets/notifications/${notificationId}/archive`, "POST")).status).toBe(204);
	expect((await request("tickets/notifications/999/archive", "POST")).status).toBe(204);
	expect((await request("tickets/notifications/999/archive", "POST")).status).toBe(204);
	expect(
		(
			await fetch(`http://127.0.0.1:${address.port}/api/tickets/notifications/1/archive`, {
				method: "POST",
				headers: { "x-webauth-user": "stranger", origin: "https://forge.example.com" },
			})
		).status,
	).toBe(403);
	expect(
		(
			await fetch(`http://127.0.0.1:${address.port}/api/tickets/notifications`, {
				headers: { "x-webauth-user": "stranger" },
			})
		).status,
	).toBe(403);
	for (const method of ["GET", "POST"]) {
		expect(
			(
				await request(
					`projects/${projectId}/tickets`,
					method,
					method === "POST" ? { title: "Removed" } : undefined,
				)
			).status,
		).toBe(404);
	}
	for (const scope of [
		{},
		{ projectId: "123e4567-e89b-42d3-a456-426614174099" },
		{ projectId, repositoryIds: [projectId] },
	]) {
		expect((await request(listPath, "POST", { title: "Rejected", ...scope })).status).toBe(400);
	}
	const unassignedResponse = await request(listPath, "POST", {
		title: "Assigned",
		projectId,
		description: "\u0000".repeat(4000),
	});
	expect(unassignedResponse.status).toBe(201);
	const unassigned = await unassignedResponse.json();
	expect(unassigned).toMatchObject({ projectId, executionSettings: { permissions: "full-access" } });
	expect((await request(`tickets/${unassigned.id}/model-options`)).status).toBe(200);
	for (const phase of ["planning", "implementation"])
		expect((await request(`tickets/${unassigned.id}/model-options?phase=${phase}`)).status).toBe(200);
	for (const phase of ["", "review", "rebase", "planning&phase=implementation"])
		expect((await request(`tickets/${unassigned.id}/model-options?phase=${phase}`)).status).toBe(400);
	await request(`tickets/${unassigned.id}/archive`, "POST");
	expect(await (await request("tickets")).json()).toEqual([]);
	expect(await (await request("tickets?includeArchived=false")).json()).toEqual([]);
	expect(await (await request("tickets?includeArchived=true")).json()).toEqual([
		{ ...unassigned, archivedAt: expect.any(String) },
	]);
	for (const query of ["", "1", "TRUE", "true&includeArchived=false", "true&includeArchived=true"]) {
		expect((await request(`tickets?includeArchived=${query}`)).status).toBe(400);
	}
	expect(
		(
			await fetch(`http://127.0.0.1:${address.port}/api/tickets?includeArchived=true`, {
				headers: { "x-webauth-user": "guest" },
			})
		).status,
	).toBe(403);
	const created = await request(listPath, "POST", {
		title: "First",
		description: "Scope",
		projectId,
		executionSettings: { skipPlanning: false, acceptRecommendations: false },
	});
	expect(created.status).toBe(201);
	const ticket = await created.json();
	const historyResponse = await request(`tickets/${ticket.id}/history`);
	expect(historyResponse.status).toBe(200);
	expect(ticketHistorySchema.parse(await historyResponse.json()).events).toEqual([
		expect.objectContaining({ type: "status", status: "backlog" }),
		expect.objectContaining({ type: "ticket-created", status: "backlog" }),
	]);
	for (const query of ["after=-1", "after=abc", "after=1.5", "after=1&after=2", "other=1"])
		expect((await request(`tickets/${ticket.id}/history?${query}`)).status).toBe(400);
	expect((await request("tickets/TASK-9999/history")).status).toBe(404);
	expect(
		(
			await fetch(`http://127.0.0.1:${address.port}/api/tickets/${ticket.id}/history`, {
				headers: { "x-webauth-user": "someone-else" },
			})
		).status,
	).toBe(403);
	const archivedHistory = ticketHistorySchema.parse(await (await request(`tickets/${unassigned.id}/history`)).json());
	expect(archivedHistory.events[0]?.type).toBe("status");
	expect(ticket).toMatchObject({ id: "TASK-2", status: "backlog" });
	expect(await (await request(`tickets/${ticket.id}`)).json()).toEqual(ticket);
	expect(
		(
			await request(`tickets/${ticket.id}`, "PATCH", {
				title: "Edited",
				description: "New scope",
				projectId,
			})
		).status,
	).toBe(200);
	expect(
		ticketHistorySchema
			.parse(await (await request(`tickets/${ticket.id}/history`)).json())
			.events.map(({ type }) => type),
	).toEqual(["status", "ticket-created", "title-updated", "description-updated"]);
	const executionSettings = { permissions: "full-access", skipPlanning: false, acceptRecommendations: true };
	expect((await request(`tickets/${ticket.id}/settings`, "PATCH", executionSettings)).status).toBe(200);
	expect((await (await request(`tickets/${ticket.id}`)).json()).executionSettings).toEqual({
		permissions: "full-access",
		skipPlanning: false,
		acceptRecommendations: true,
	});
	expect((await (await request(`tickets/${unassigned.id}`)).json()).executionSettings).toEqual({
		permissions: "full-access",
	});
	const autoApprovalSettings = { ...executionSettings, autoApprovePlan: true };
	expect((await request(`tickets/${ticket.id}/settings`, "PATCH", autoApprovalSettings)).status).toBe(200);
	expect((await (await request(`tickets/${ticket.id}`)).json()).executionSettings).toEqual(autoApprovalSettings);
	expect(
		(await request(`tickets/${ticket.id}/settings`, "PATCH", { ...autoApprovalSettings, autoApprovePlan: false }))
			.status,
	).toBe(200);
	expect((await (await request(`tickets/${ticket.id}`)).json()).executionSettings).toMatchObject({
		autoApprovePlan: false,
	});
	// Named assignments resolve to the current saved display name on fresh history reads.
	const atlas = "ab000000-0000-4000-8000-000000000001";
	const mercury = "ab000000-0000-4000-8000-000000000002";
	const missing = "ab000000-0000-4000-8000-000000000003";
	const agent = (id: string, name: string): Parameters<TaskAgentStore["save"]>[0] => ({
		id,
		name,
		models: [{ providerId: projectId }],
		maxConcurrentTickets: 1,
		retired: false,
		avatarColour: "Coral",
		avatarSymbol: "Robot",
	});
	await taskAgents.save(agent(atlas, "Atlas"));
	await taskAgents.save(agent(mercury, "Mercury"));
	const assignmentReasons = async () =>
		ticketHistorySchema
			.parse(await (await request(`tickets/${ticket.id}/history`)).json())
			.events.filter((event) => event.type === "agent-assigned")
			.map((event) => event.reason);
	expect(
		(
			await request(`tickets/${ticket.id}/settings`, "PATCH", {
				...executionSettings,
				plannerAgentId: atlas,
				implementerAgentId: mercury,
			})
		).status,
	).toBe(200);
	expect(await assignmentReasons()).toEqual(["Planner: Atlas", "Implementer: Mercury"]);
	await taskAgents.save(agent(atlas, "Atlas renamed"));
	expect(await assignmentReasons()).toEqual(["Planner: Atlas renamed", "Implementer: Mercury"]);
	await taskAgents.retire(atlas);
	expect(await assignmentReasons()).toEqual(["Planner: Atlas renamed", "Implementer: Mercury"]);
	expect(
		(
			await request(`tickets/${ticket.id}/settings`, "PATCH", {
				...executionSettings,
				plannerAgentId: missing,
				implementerAgentId: mercury,
			})
		).status,
	).toBe(200);
	expect(await assignmentReasons()).toEqual([
		"Planner: Atlas renamed",
		"Implementer: Mercury",
		"Planner: Unknown agent",
	]);
	expect(
		(
			await request(`tickets/${ticket.id}/settings`, "PATCH", {
				...executionSettings,
				plannerAgentId: undefined,
				implementerAgentId: mercury,
			})
		).status,
	).toBe(200);
	expect(await assignmentReasons()).toEqual([
		"Planner: Atlas renamed",
		"Implementer: Mercury",
		"Planner: Unknown agent",
		"Planner: removed",
	]);
	for (const key of ["skipPlanning", "acceptRecommendations", "autoApprovePlan"]) {
		expect((await request(`tickets/${ticket.id}/settings`, "PATCH", { [key]: "true" })).status).toBe(400);
	}
	expect((await request(`tickets/${ticket.id}/settings`, "PATCH", { model: "invented" })).status).toBe(400);
	expect((await request(`tickets/${ticket.id}/settings`, "PATCH", { reasoningEffort: "invented" })).status).toBe(400);
	const moved = await request(`tickets/${ticket.id}/move`, "POST", { status: "todo" });
	expect(await moved.json()).toMatchObject({ title: "Edited", status: "todo" });
	expect((await request(`tickets/${ticket.id}/settings`, "PATCH", executionSettings)).status).toBe(409);
	expect(await (await request(`tickets/${ticket.id}/workflow`)).json()).toMatchObject({
		state: "queued",
		phase: "planning",
	});
	expect(await (await request(listPath)).json()).toEqual([
		{ ...(await store.get(ticket.id)), agentStatus: "queued", canReturnToBacklog: true },
	]);
	expect((await (await request(`tickets/${ticket.id}`)).json()).canReturnToBacklog).toBe(true);
	const destination = await store.insert(
		{ projectId, title: "Backlog target", description: "" },
		"2026-11-03T00:00:00.000Z",
	);
	for (const beforeId of [ticket.id, "TASK-999", unassigned.id]) {
		expect((await request(`tickets/${ticket.id}/move`, "POST", { status: "backlog", beforeId })).status).toBe(409);
	}
	await db.run(
		"CREATE TRIGGER reject_return BEFORE UPDATE OF status ON tickets WHEN NEW.status='backlog' BEGIN SELECT RAISE(ABORT,'blocked'); END",
	);
	expect((await request(`tickets/${ticket.id}/move`, "POST", { status: "backlog" })).status).toBe(503);
	expect((await workflowStore.get(ticket.id))?.state).toBe("queued");
	expect((await store.get(ticket.id))?.status).toBe("todo");
	await db.run("DROP TRIGGER reject_return");
	expect(
		(await request(`tickets/${ticket.id}/move`, "POST", { status: "backlog", beforeId: destination.id })).status,
	).toBe(200);
	expect(
		ticketHistorySchema
			.parse(await (await request(`tickets/${ticket.id}/history`)).json())
			.events.map(({ type, outcome, status }) => [type, outcome, status]),
	).toEqual([
		["status", "completed", "backlog"],
		["ticket-created", "completed", "backlog"],
		["title-updated", "completed", "backlog"],
		["description-updated", "completed", "backlog"],
		["agent-assigned", "completed", "backlog"],
		["agent-assigned", "completed", "backlog"],
		["agent-assigned", "completed", "backlog"],
		["agent-assigned", "completed", "backlog"],
		["status", "completed", "todo"],
		["planning", "canceled", "todo"],
		["canceled", "canceled", "todo"],
		["status", "completed", "backlog"],
	]);
	expect((await store.list()).map((value) => value.id)).toEqual([ticket.id, destination.id]);
	expect((await workflowStore.get(ticket.id))?.state).toBe("idle");
	await request(`tickets/${ticket.id}/move`, "POST", { status: "todo" });
	await request(`tickets/${ticket.id}/move`, "POST", { status: "backlog" });
	expect((await store.list()).map((value) => value.id)).toEqual([destination.id, ticket.id]);
	expect(await (await request(`tickets/${ticket.id}`)).json()).toMatchObject({
		title: "Edited",
		description: "New scope",
		projectId,
		executionSettings,
	});
	await request(`tickets/${ticket.id}/move`, "POST", { status: "todo" });
	await store.archive(destination.id, "2026-11-03T00:00:00.000Z");
	const queued = (await workflowStore.get(ticket.id))!;
	for (const state of ["queued", "setup-failed"] as const) {
		await workflowStore.save({ ...queued, state, executionRepositoryId: projectId });
		expect((await (await request(`tickets/${ticket.id}`)).json()).canReturnToBacklog).toBe(true);
		expect((await request(`tickets/${ticket.id}/move`, "POST", { status: "backlog" })).status).toBe(200);
		expect(await workflowStore.get(ticket.id)).toMatchObject({ state: "idle" });
		await request(`tickets/${ticket.id}/move`, "POST", { status: "todo" });
	}
	await workflowStore.save(queued);
	for (const [path, method, body, status] of [
		[listPath, "POST", { title: " " }, 400],
		[`tickets/${ticket.id}`, "PATCH", { title: "Task", id: "TASK-99" }, 400],
		[`tickets/${ticket.id}/move`, "POST", { status: "invented" }, 400],
		[`tickets/${ticket.id}/approve`, "POST", { revision: 0 }, 400],
		[`tickets/${ticket.id}/approve`, "POST", { revision: 1 }, 409],
		[`tickets/${ticket.id}/move`, "POST", { status: "done", beforeId: ticket.id }, 409],
		["tickets/TASK-999", "GET", undefined, 404],
	] as const) {
		const response = await request(path, method, body);
		expect(response.status).toBe(status);
		expect(Object.keys(await response.json())).toEqual(["error"]);
	}
	const archived = await request(`tickets/${ticket.id}/archive`, "POST");
	expect(archived.status).toBe(200);
	const archivedTicket = await archived.json();
	expect(archivedTicket).toMatchObject({
		id: ticket.id,
		title: "Edited",
		description: "New scope",
		status: "todo",
		archivedAt: "2026-11-03T00:00:00.000Z",
	});
	expect(await (await request(`tickets/${ticket.id}`)).json()).toEqual(archivedTicket);
	expect(await (await request(`tickets/${ticket.id}/archive`, "POST")).json()).toEqual(archivedTicket);
	expect(await (await request(listPath)).json()).toEqual([]);
	expect(await workflowStore.list()).toEqual([]);
	expect(await (await request(`tickets/${ticket.id}/workflow`)).json()).toMatchObject({ state: "queued" });
	const next = await request(listPath, "POST", { projectId, title: "Next ticket" });
	expect(await next.json()).toMatchObject({ id: "TASK-4" });
	const implementerId = "123e4567-e89b-42d3-a456-426614174010";
	await workflowStore.save(
		{
			ticketId: "TASK-4",
			phase: "implementation",
			state: "running",
			mergeAttempts: 0,
			implementerId,
			turnId: "active-turn",
		},
		{ status: "in-progress" },
	);
	const messagePath = "tickets/TASK-4/messages";
	expect((await request(messagePath, "POST", { text: "Focus on tests", expectedTurnId: "active-turn" })).status).toBe(
		200,
	);
	expect(steer).toHaveBeenCalledWith({ username: "owner" }, implementerId, "active-turn", "Focus on tests");
	for (const [input, status] of [
		[{ text: "Feedback", expectedTurnId: "stale" }, 409],
		[{ text: "Feedback" }, 409],
		[{ text: "Feedback", expectedTurnId: "" }, 400],
		[{ text: "Feedback", expectedTurnId: "active-turn", model: "override" }, 400],
	] as const)
		expect((await request(messagePath, "POST", input)).status).toBe(status);
	for (const headers of [
		{ "x-webauth-user": "stranger", origin: "https://forge.example.com" },
		{ "x-webauth-user": "owner", origin: "https://other.example.com" },
	])
		expect(
			(
				await fetch(`http://127.0.0.1:${address.port}/api/${messagePath}`, {
					method: "POST",
					headers: { ...headers, "content-type": "application/json" },
					body: JSON.stringify({ text: "Feedback", expectedTurnId: "active-turn" }),
				})
			).status,
		).toBe(403);
	expect(steer).toHaveBeenCalledTimes(1);
	const savedPlan = { revision: 3, text: "Saved plan across return" };
	await workflowStore.save({ ...(await workflowStore.get("TASK-4"))!, plan: savedPlan, approvedRevision: 3 });
	stopTicket.mockResolvedValue(false);
	await db.run(
		"CREATE TRIGGER reject_abandon BEFORE UPDATE OF status ON tickets WHEN NEW.status='backlog' BEGIN SELECT RAISE(ABORT,'blocked'); END",
	);
	expect((await request("tickets/TASK-4/move", "POST", { status: "backlog", beforeId: ticket.id })).status).toBe(409);
	// An archived destination still fails validation before an atomic write.
	expect((await request("tickets/TASK-4/move", "POST", { status: "backlog" })).status).toBe(503);
	expect((await workflowStore.get("TASK-4"))?.state).toBe("running");
	expect((await store.get("TASK-4"))?.status).toBe("in-progress");
	await db.run("DROP TRIGGER reject_abandon");
	expect((await request("tickets/TASK-4/move", "POST", { status: "backlog" })).status).toBe(200);
	expect(await (await request("tickets/TASK-4/workflow")).json()).toMatchObject({
		state: "resetting",
		resetStage: "stopping",
		plan: savedPlan,
	});
	expect((await workflowStore.list()).map(({ ticketId }) => ticketId)).toContain("TASK-4");
	expect((await request("tickets/TASK-4/clear-plan", "POST")).status).toBe(409);
	expect((await request("tickets/TASK-4/move", "POST", { status: "todo" })).status).toBe(409);
	const recoveredStore = new TicketWorkflowStore(db);
	expect(await recoveredStore.get("TASK-4")).toMatchObject({
		state: "resetting",
		abandonment: { implementerId },
		plan: savedPlan,
	});
	stopTicket.mockResolvedValue(true);
	await request("tickets/TASK-4/reconcile", "POST");
	expect((await recoveredStore.get("TASK-4"))?.state).toBe("idle");
	expect(await (await request("tickets/TASK-4/clear-plan", "POST")).json()).not.toHaveProperty("plan");
	expect((await request("tickets/TASK-4/clear-plan", "POST")).status).toBe(200);
	for (const headers of [
		{ "x-webauth-user": "stranger", origin: "https://forge.example.com" },
		{ "x-webauth-user": "owner", origin: "https://other.example.com" },
	])
		expect(
			(await fetch(`http://127.0.0.1:${address.port}/api/tickets/TASK-4/clear-plan`, { method: "POST", headers }))
				.status,
		).toBe(403);

	// Independent epic identities and strict CRUD transport contracts.
	const epic = await (await request("epics", "POST", { projectId, title: "  First epic  " })).json();
	expect(epic).toMatchObject({
		id: "EPIC-1",
		title: "First epic",
		description: "",
		total: 0,
		done: 0,
		complete: false,
		children: [],
	});
	const other = await (
		await request("epics", "POST", { projectId, title: "Other epic", description: "Scope" })
	).json();
	expect(other.id).toBe("EPIC-2");
	const secondProject = "123e4567-e89b-42d3-a456-426614174086";
	await projects.insert({
		id: secondProject,
		name: "Second project",
		status: "ready",
		createdAt: "2026-11-03T00:00:00.000Z",
	});
	expect(
		(await request("tickets", "POST", { projectId: secondProject, title: "Mismatched", epicId: epic.id })).status,
	).toBe(400);
	for (const body of [
		{ title: " " },
		{ title: "x".repeat(121) },
		{ title: "Epic", description: "x".repeat(4001) },
		{ title: "Epic", epicId: epic.id },
		{ title: "Epic", complete: true },
	]) {
		expect((await request("epics", "POST", { ...body, projectId })).status).toBe(400);
		expect((await request(`epics/${epic.id}`, "PATCH", body)).status).toBe(400);
	}
	expect((await request("epics/EPIC-999")).status).toBe(404);
	expect((await request("epics/TASK-1")).status).toBe(400);
	const draft = await (await request("tickets", "POST", { title: "Child", epicId: epic.id, projectId })).json();
	const patch = (epicId?: string | null) =>
		request(`tickets/${draft.id}`, "PATCH", {
			title: "Edited child",
			description: "Scope",
			projectId,
			...(epicId === undefined ? {} : { epicId }),
		});
	expect(await (await patch()).json()).toMatchObject({ epicId: epic.id });
	expect(await (await patch(other.id)).json()).toMatchObject({ epicId: other.id });
	expect(await (await patch(null)).json()).toMatchObject({ epicId: null });
	expect((await patch("EPIC-999")).status).toBe(400);
	expect((await request("tickets", "POST", { projectId, title: "Unknown", epicId: "EPIC-999" })).status).toBe(400);
	await patch(epic.id);
	const child2 = await (
		await request("tickets", "POST", { projectId, title: "Second child", epicId: epic.id })
	).json();
	const child3 = await (
		await request("tickets", "POST", { projectId, title: "Third child", epicId: epic.id })
	).json();
	await store.move(child2.id, { status: "in-progress" });
	await store.move(child3.id, { status: "done" });
	let detail = await (await request(`epics/${epic.id}`)).json();
	expect(detail).toMatchObject({
		total: 3,
		done: 1,
		complete: false,
		counts: { backlog: 1, todo: 0, "in-progress": 1, done: 1 },
	});
	expect(detail.children.map((child: { id: string }) => child.id)).toEqual(
		(await store.list()).filter((child) => child.epicId === epic.id).map((child) => child.id),
	);
	await store.archive(child2.id, "2026-11-03T00:00:00.000Z");
	await patch(null);
	detail = await (await request(`epics/${epic.id}`)).json();
	expect(detail).toMatchObject({ total: 1, done: 1, complete: true });
	expect(
		await (
			await request(`epics/${epic.id}`, "PATCH", { title: "Completed but editable", description: "New" })
		).json(),
	).toMatchObject({ title: "Completed but editable", complete: true });
	await patch(epic.id);
	expect(await (await request(`epics/${epic.id}`)).json()).toMatchObject({ complete: false, total: 2 });

	// Workflow serialization makes the race resolve to one whole edit before Ready,
	// or a rejected edit after Ready. Positions are unaffected by membership edits.
	const before = (await store.list()).map((ticket) => ticket.id);
	await patch(other.id);
	expect((await store.list()).map((ticket) => ticket.id)).toEqual(before);
	await Promise.all([
		service.move({ username: "owner" }, draft.id, { status: "todo" }),
		service
			.update({ username: "owner" }, draft.id, {
				title: "Raced edit",
				description: "Race",
				projectId,
				epicId: epic.id,
			})
			.then(
				() => {
					throw new Error("Edit passed Ready");
				},
				(error: unknown) => expect(error).toMatchObject({ code: "ticket-conflict" }),
			),
	]);
	expect(await store.get(draft.id)).toMatchObject({ status: "todo", title: "Edited child", epicId: other.id });
	expect((await patch(null)).status).toBe(409);
	await store.archive(draft.id, "2026-11-03T00:00:00.000Z");
	expect((await patch(epic.id)).status).toBe(409);
	expect((await request(`tickets/${child3.id}`, "PATCH", { projectId, title: "Done", epicId: null })).status).toBe(
		409,
	);
	const summaries = await (await request("epics")).json();
	expect(summaries.map((value: { id: string }) => value.id)).toEqual([epic.id, other.id]);
	expect(summaries[1]).toMatchObject({ total: 0, complete: false });
	// Exercise the workflow boundary directly, independent of the HTTP service queue.
	const owner = { username: "owner" };
	const raced = await service.create(owner, {
		title: "Workflow race",
		description: "Before",
		projectId,
		epicId: epic.id,
	});
	await Promise.all([
		workflow.update(owner, raced.id, {
			title: "Whole edit",
			description: "After",
			projectId,
			epicId: other.id,
		}),
		workflow.move(owner, raced, { status: "todo" }),
	]);
	expect(await store.get(raced.id)).toMatchObject({
		title: "Whole edit",
		description: "After",
		epicId: other.id,
		status: "todo",
	});
	await expect(
		workflow.update(owner, raced.id, { projectId, title: "Late edit", description: "", epicId: null }),
	).rejects.toMatchObject({ code: "ticket-conflict" });
	for (const path of ["epics", `epics/${epic.id}`]) {
		for (const method of ["GET", path === "epics" ? "POST" : "PATCH"]) {
			const denied = await fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
				method,
				headers: {
					"x-webauth-user": "stranger",
					origin: "https://forge.example.com",
					"content-type": "application/json",
				},
				...(method === "GET" ? {} : { body: JSON.stringify({ title: "Denied" }) }),
			});
			expect(denied.status).toBe(403);
		}
		const deniedOrigin = await fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
			method: path === "epics" ? "POST" : "PATCH",
			headers: {
				"x-webauth-user": "owner",
				origin: "https://other.example.com",
				"content-type": "application/json",
			},
			body: JSON.stringify({ title: "Denied" }),
		});
		expect(deniedOrigin.status).toBe(403);
	}
	for (let index = 0; index < 100; index++) await store.move(raced.id, { status: index % 2 ? "todo" : "backlog" });
	await store.archive(raced.id, "2026-11-03T00:00:00.000Z");
	const firstPage = ticketHistorySchema.parse(await (await request(`tickets/${raced.id}/history`)).json());
	expect(firstPage.events).toHaveLength(100);
	expect(firstPage.nextCursor).toBe(firstPage.events.at(-1)?.id);
	const lastPage = ticketHistorySchema.parse(
		await (await request(`tickets/${raced.id}/history?after=${firstPage.nextCursor}`)).json(),
	);
	expect(lastPage.events.length).toBeGreaterThan(0);
	expect(lastPage.events[0]!.id).toBeGreaterThan(firstPage.nextCursor!);
	expect(lastPage.nextCursor).toBeUndefined();
	expect(lastPage.recordedFrom).toBe(firstPage.recordedFrom);
});

test("epic archive cascade and parent-only writes enforce authorization, validation, atomicity, and races", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-epic-parent-http-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Forge", status: "ready", createdAt: "2026-11-03T00:00:00.000Z" });
	const otherProjectId = "223e4567-e89b-42d3-a456-426614174000";
	await projects.insert({
		id: otherProjectId,
		name: "Other",
		status: "ready",
		createdAt: "2026-11-03T00:00:00.000Z",
	});
	const store = new TicketStore(db);
	await store.initialize();
	const access = new AccessService({ owner: "owner", origin: "https://forge.example.com" });
	const workflowStore = new TicketWorkflowStore(db);
	await workflowStore.initialize();
	const workflow = new TicketWorkflowService(
		workflowStore,
		store,
		{
			listTicketThreads: async () => [],
			stopTicket: vi.fn(async () => true),
			preemptTicket: vi.fn(async () => true),
			assertRepositoryReady: vi.fn(async () => {}),
			catalogOptions: vi.fn(async () => ({ models: [], skills: [] })),
			createTicketThread: vi.fn(),
			dispatch: vi.fn(),
			steer: vi.fn(),
			get: vi.fn(),
			resume: vi.fn(),
			plan: vi.fn(),
		},
		{
			isMerged: vi.fn(async () => false),
			reviewBase: vi.fn(),
			merge: vi.fn(),
			base: vi.fn(),
			candidate: vi.fn(),
		},
		{ cleanupMerged: vi.fn() },
		new TicketPrompts(),
		access,
	);
	const epics = new EpicStore(db);
	await epics.initialize();
	const wake = vi.fn();
	const service = new TicketService(
		store,
		projects,
		access,
		() => new Date("2026-11-03T00:00:00.000Z"),
		workflow,
		epics,
		wake,
	);
	const epicService = new EpicService(epics, service, access, () => new Date("2026-11-03T00:00:00.000Z"), projects);
	const taskAgents = new TaskAgentStore(db);
	await taskAgents.initialize();
	const server = createServer(
		new HttpApplication(
			{ create: () => new Router() } as unknown as ConstructorParameters<typeof HttpApplication>[0],
			access,
		)
			.create([
				new TicketRouter(service, workflow, new TicketHistoryService(new TicketHistoryStore(db), taskAgents)),
				new EpicRouter(epicService),
			])
			.callback(),
	);
	cleanups.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const request = (path: string, method = "GET", body?: unknown, headers?: Record<string, string>) =>
		fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
			method,
			headers: {
				"x-webauth-user": "owner",
				origin: "https://forge.example.com",
				"content-type": "application/json",
				...headers,
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const stranger = { "x-webauth-user": "stranger" };
	const foreignOrigin = { origin: "https://other.example.com" };
	const createEpic = async (title: string, ep = projectId) => {
		const response = await request("epics", "POST", { projectId: ep, title });
		expect(response.status).toBe(201);
		return response.json() as Promise<{ id: string }>;
	};
	const createTicket = async (body: Record<string, unknown>) => {
		const response = await request("tickets", "POST", { projectId, ...body });
		expect(response.status).toBe(201);
		return response.json() as Promise<{ id: string }>;
	};

	// Authorization and origin enforcement on both new owner routes.
	const emptyEpic = await createEpic("Empty");
	expect((await request(`epics/${emptyEpic.id}/archive`, "POST", undefined, stranger)).status).toBe(403);
	expect((await request(`epics/${emptyEpic.id}/archive`, "POST", undefined, foreignOrigin)).status).toBe(403);
	expect((await request(`tickets/TASK-1/parent`, "PATCH", { epicId: null }, stranger)).status).toBe(403);
	expect((await request(`tickets/TASK-1/parent`, "PATCH", { epicId: null }, foreignOrigin)).status).toBe(403);

	// Epic listing validation and filtering.
	for (const query of ["", "1", "TRUE", "True", "true&includeArchived=false"])
		expect((await request(`epics?includeArchived=${query}`)).status).toBe(400);
	expect((await request("epics", "GET", undefined, stranger)).status).toBe(403);
	expect((await request("epics?includeArchived=true")).status).toBe(200);
	expect((await request("epics")).status).toBe(200);

	// Empty epic archives through the owner route and stays readable by ID.
	const archivedEmpty = await request(`epics/${emptyEpic.id}/archive`, "POST");
	expect(archivedEmpty.status).toBe(200);
	const archivedEmptyBody = await archivedEmpty.json();
	expect(archivedEmptyBody).toMatchObject({ id: emptyEpic.id, archivedAt: "2026-11-03T00:00:00.000Z", total: 0 });
	const archivedIds = ((await (await request("epics?includeArchived=true")).json()) as { id: string }[]).map(
		(value) => value.id,
	);
	expect(archivedIds).toEqual([emptyEpic.id]);
	expect(await (await request("epics")).json()).toEqual([]);
	expect((await request(`epics/${emptyEpic.id}`)).status).toBe(200);
	// Repeating the request preserves the original timestamps.
	expect((await (await request(`epics/${emptyEpic.id}/archive`, "POST")).json()).archivedAt).toBe(
		archivedEmptyBody.archivedAt,
	);

	// Parent-only writes work in every workflow state and for archived tickets.
	const epic = await createEpic("Milestone");
	const doneTicket = await createTicket({ title: "Done ticket" });
	await store.move(doneTicket.id, { status: "done" });
	const todoTicket = await createTicket({ title: "Todo ticket" });
	await store.move(todoTicket.id, { status: "todo" });
	const inProgressTicket = await createTicket({ title: "In progress ticket" });
	await store.move(inProgressTicket.id, { status: "in-progress" });
	for (const ticket of [doneTicket, todoTicket, inProgressTicket]) {
		const patched = await request(`tickets/${ticket.id}/parent`, "PATCH", { epicId: epic.id });
		expect(patched.status).toBe(200);
		expect(await patched.json()).toMatchObject({ id: ticket.id, epicId: epic.id });
	}
	const archivedTicket = await createTicket({ title: "Archived ticket" });
	expect((await request(`tickets/${archivedTicket.id}/archive`, "POST")).status).toBe(200);
	const archivedParent = await request(`tickets/${archivedTicket.id}/parent`, "PATCH", { epicId: epic.id });
	expect(archivedParent.status).toBe(200);
	expect(await archivedParent.json()).toMatchObject({
		id: archivedTicket.id,
		epicId: epic.id,
		archivedAt: "2026-11-03T00:00:00.000Z",
	});
	// Only membership changes: status, position, and archive state survive the write.
	expect(await store.get(doneTicket.id)).toMatchObject({ status: "done", epicId: epic.id });
	// Removal detaches while keeping every other field, including for archived tickets.
	expect(
		(await (await request(`tickets/${doneTicket.id}/parent`, "PATCH", { epicId: null })).json()).epicId,
	).toBeNull();
	expect(await store.get(doneTicket.id)).toMatchObject({ status: "done" });
	expect(
		(await (await request(`tickets/${archivedTicket.id}/parent`, "PATCH", { epicId: null })).json()).epicId,
	).toBeNull();
	expect((await (await request(`tickets/${archivedTicket.id}`, "GET")).json()).archivedAt).toBe(
		"2026-11-03T00:00:00.000Z",
	);
	// The epic list reflects the new grouping counts.
	const summaries = ((await (await request("epics")).json()) as { id: string; total: number }[]).filter(
		(value) => value.id === epic.id,
	);
	expect(summaries[0]?.total).toBe(2);

	// Strict body validation, same-project enforcement, and archived destinations.
	for (const body of [{}, { epicId: null, extra: true }, { epicId: 5 }, { epicId: "epic-1" }, { epicId: "EPIC-0" }])
		expect((await request(`tickets/${todoTicket.id}/parent`, "PATCH", body)).status).toBe(400);
	expect((await request(`tickets/TASK-999/parent`, "PATCH", { epicId: null })).status).toBe(404);
	expect((await request(`tickets/nope/parent`, "PATCH", { epicId: null })).status).toBe(400);
	expect((await request(`tickets/${todoTicket.id}/parent`, "PATCH", { epicId: "EPIC-4242" })).status).toBe(400);
	expect((await request(`tickets/${todoTicket.id}/parent`, "PATCH", { epicId: emptyEpic.id })).status).toBe(400);
	const foreignEpic = await createEpic("Foreign", otherProjectId);
	expect((await request(`tickets/${todoTicket.id}/parent`, "PATCH", { epicId: foreignEpic.id })).status).toBe(400);
	// Creating a ticket under an archived epic is rejected.
	expect((await request("tickets", "POST", { title: "Stale", projectId, epicId: emptyEpic.id })).status).toBe(400);
	// Detaching then reattaching an active epic still works after the rejections.
	expect((await (await request(`tickets/${todoTicket.id}/parent`, "PATCH", { epicId: epic.id })).json()).epicId).toBe(
		epic.id,
	);

	// Archive cascade: preflight blocks unsettled children without touching anything, then retries.
	const cascade = await createEpic("Cascade");
	const queuedChild = await createTicket({ title: "Queued child", epicId: cascade.id });
	const doneChild = await createTicket({ title: "Done child", epicId: cascade.id });
	await store.move(doneChild.id, { status: "done" });
	await workflowStore.save({ ticketId: queuedChild.id, phase: "planning", state: "running", mergeAttempts: 0 });
	const blocked = await request(`epics/${cascade.id}/archive`, "POST");
	expect(blocked.status).toBe(409);
	expect(await blocked.json()).toEqual({ error: "ticket-conflict" });
	// Nothing changed: the epic is still active and its children keep their previous state.
	expect(((await (await request("epics")).json()) as { id: string }[]).map((value) => value.id)).toContain(
		cascade.id,
	);
	expect(((await (await request("tickets")).json()) as { id: string }[]).map((value) => value.id)).toContain(
		queuedChild.id,
	);
	expect(await store.get(queuedChild.id)).toMatchObject({ epicId: cascade.id });
	// A manual merge is likewise an unresolved blocker.
	await workflowStore.save({
		ticketId: queuedChild.id,
		phase: "planning",
		state: "idle",
		mergeAttempts: 0,
		manualMergeSha: "a".repeat(40),
	});
	expect((await request(`epics/${cascade.id}/archive`, "POST")).status).toBe(409);
	// Settling the child lets the retry archive the epic and every current child atomically.
	await workflowStore.save({ ticketId: queuedChild.id, phase: "planning", state: "idle", mergeAttempts: 0 });
	const cascadeArchive = await request(`epics/${cascade.id}/archive`, "POST");
	expect(cascadeArchive.status).toBe(200);
	const cascadeBody = await cascadeArchive.json();
	expect(cascadeBody).toMatchObject({ id: cascade.id, archivedAt: "2026-11-03T00:00:00.000Z" });
	expect(wake).toHaveBeenCalled();
	const cascadeChildren = (cascadeBody.children as { id: string; archivedAt?: string }[]).map((value) => [
		value.id,
		value.archivedAt,
	]);
	expect(cascadeChildren).toEqual([
		[queuedChild.id, "2026-11-03T00:00:00.000Z"],
		[doneChild.id, "2026-11-03T00:00:00.000Z"],
	]);
	// The board hides archived children; the inclusive list shows them with the same timestamp.
	const board = ((await (await request("tickets")).json()) as { id: string }[]).map((value) => value.id);
	expect(board).not.toContain(queuedChild.id);
	expect(board).not.toContain(doneChild.id);
	const inclusive = ((await (await request("tickets?includeArchived=true")).json()) as { id: string }[]).map(
		(value) => value.id,
	);
	expect(inclusive).toContain(queuedChild.id);
	expect(inclusive).toContain(doneChild.id);
	// Archived epic details retain every current child while the summary counts only active children.
	const archivedDetail = (await (await request(`epics/${cascade.id}`)).json()) as {
		archivedAt?: string;
		total: number;
		children: unknown[];
	};
	expect(archivedDetail.archivedAt).toBe("2026-11-03T00:00:00.000Z");
	expect(archivedDetail.total).toBe(0);
	expect(archivedDetail.children).toHaveLength(2);
	expect((await request(`epics/${cascade.id}/archive`, "POST", undefined)).status).toBe(200);

	// Races: concurrent creation and parent assignment cannot leave an unarchived ticket on an archived epic.
	const racedEpic = await createEpic("Race");
	const racedChild = await createTicket({ title: "Race child", epicId: racedEpic.id });
	const [racedArchive, racedCreate, racedParent] = await Promise.all([
		request(`epics/${racedEpic.id}/archive`, "POST"),
		request("tickets", "POST", { title: "Late creation", projectId, epicId: racedEpic.id }),
		request(`tickets/${racedChild.id}/parent`, "PATCH", { epicId: racedEpic.id }),
	]);
	expect(racedArchive.status).toBe(200);
	// Each racing write either lands before the cascade (and gets archived with it) or is rejected.
	expect([201, 400]).toContain(racedCreate.status);
	expect([200, 400]).toContain(racedParent.status);
	const afterRace = (await (await request("tickets?includeArchived=true")).json()) as {
		id: string;
		epicId?: string;
		archivedAt?: string;
	}[];
	for (const ticket of afterRace.filter((value) => value.epicId === racedEpic.id))
		expect(ticket.archivedAt).toBeTypeOf("string");
	const racedDetail = (await (await request(`epics/${racedEpic.id}`)).json()) as { archivedAt?: string };
	expect(racedDetail.archivedAt).toBe("2026-11-03T00:00:00.000Z");
});

test("ticket collection exposes compact subtask progress only for planner-subtasks In progress tickets", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-subtask-progress-http-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	const createdAt = "2026-11-03T00:00:00.000Z";
	await projects.insert({ id: projectId, name: "Forge", status: "ready", createdAt });
	const otherProjectId = "123e4567-e89b-42d3-a456-426614174001";
	await projects.insert({ id: otherProjectId, name: "Other", status: "ready", createdAt });
	const store = new TicketStore(db);
	await store.initialize();
	const access = new AccessService({ owner: "owner", origin: "https://forge.example.com" });
	const workflowStore = new TicketWorkflowStore(db);
	await workflowStore.initialize();
	const workflow = new TicketWorkflowService(
		workflowStore,
		store,
		{
			listTicketThreads: async () => [],
			stopTicket: vi.fn(async () => true),
			preemptTicket: vi.fn(async () => true),
			assertRepositoryReady: vi.fn(async () => {}),
			catalogOptions: vi.fn(async () => ({ models: [], skills: [] })),
			createTicketThread: vi.fn(),
			dispatch: vi.fn(),
			steer: vi.fn(),
			get: vi.fn(),
			resume: vi.fn(),
			plan: vi.fn(),
		},
		{
			isMerged: vi.fn(async () => false),
			reviewBase: vi.fn(),
			merge: vi.fn(),
			base: vi.fn(),
			candidate: vi.fn(),
		},
		{ cleanupMerged: vi.fn() },
		new TicketPrompts(),
		access,
	);
	const epics = new EpicStore(db);
	await epics.initialize();
	const service = new TicketService(store, projects, access, () => new Date(createdAt), workflow, epics);
	const epicService = new EpicService(epics, service, access, () => new Date(createdAt), projects);
	const notificationStore = new NotificationStore(db, () => new Date(createdAt));
	await notificationStore.initialize();
	const taskAgents = new TaskAgentStore(db);
	await taskAgents.initialize();
	const notifications = new NotificationService(
		notificationStore,
		service,
		epics,
		projects,
		{ get: async () => undefined, pendingStandaloneRequests: async () => [] },
		access,
	);
	const projectService = new ProjectService(
		projects,
		{
			prepare: async () => {},
			verify: async () => {},
			hasUpstream: async () => false,
			configureUpstream: async () => {},
			upstreamUrl: async () => {
				throw new Error("No upstream");
			},
		},
		access,
		() => projectId,
		() => new Date(),
	);
	const server = createServer(
		new HttpApplication(new ProjectRouter(projectService), access)
			.create([
				new TicketRouter(
					service,
					workflow,
					new TicketHistoryService(new TicketHistoryStore(db), taskAgents),
					notifications,
				),
				new EpicRouter(epicService),
			])
			.callback(),
	);
	cleanups.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const request = (path: string, method = "GET", body?: unknown) =>
		fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
			method,
			headers: {
				"x-webauth-user": "owner",
				origin: "https://forge.example.com",
				"content-type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const structured = {
		goals: "Goal",
		scope: "Scope",
		decisions: "Decision",
		acceptanceCriteria: "Criteria",
		tests: "Tests",
		subtasks: [
			{
				number: 1,
				title: "First",
				files: "a.ts",
				dependencies: "None",
				expectedChanges: "Change",
				exclusions: "None",
				completionCriteria: "Done",
			},
			{
				number: 2,
				title: "Second",
				files: "b.ts",
				dependencies: "None",
				expectedChanges: "Change",
				exclusions: "None",
				completionCriteria: "Done",
			},
			{
				number: 3,
				title: "Third",
				files: "c.ts",
				dependencies: "None",
				expectedChanges: "Change",
				exclusions: "None",
				completionCriteria: "Done",
			},
		],
	};
	const create = async (body: Record<string, unknown>) => {
		const response = await request("tickets", "POST", { description: "", ...body });
		expect(response.status).toBe(201);
		return response.json() as Promise<{ id: string }>;
	};
	const collection = async (query = "") =>
		(await (await request(`tickets${query}`)).json()) as Array<{
			id: string;
			status: string;
			subtaskProgress?: { titles: string[]; completedCount: number; currentState?: string };
		}>;
	const progressOf = async (id: string) => (await collection()).find((ticket) => ticket.id === id)?.subtaskProgress;
	// TASK-1 runs an approved planner-subtasks implementation with one completed subtask.
	const active = await create({ projectId, title: "Active" });
	await store.move(active.id, { status: "in-progress" });
	await workflowStore.save({
		ticketId: active.id,
		phase: "implementation",
		state: "running",
		mergeAttempts: 0,
		plan: { revision: 2, text: "Plan", structured },
		approvedRevision: 2,
		subtaskIndex: 1,
	});
	expect(await progressOf(active.id)).toEqual({
		titles: ["First", "Second", "Third"],
		completedCount: 1,
		currentState: "running",
	});
	// Legacy one-shot settings, an explicit planner-implementer preset, Todo, and Backlog rows stay absent.
	const oneShot = await create({ projectId, title: "One shot", executionSettings: { skipPlanning: true } });
	await store.move(oneShot.id, { status: "in-progress" });
	await workflowStore.save({
		ticketId: oneShot.id,
		phase: "implementation",
		state: "running",
		mergeAttempts: 0,
		plan: { revision: 1, text: "Plan", structured },
		approvedRevision: 1,
		subtaskIndex: 0,
	});
	const implementer = await create({
		projectId,
		title: "Implementer",
		executionSettings: { workflowPreset: "planner-implementer" },
	});
	await store.move(implementer.id, { status: "in-progress" });
	await workflowStore.save({
		ticketId: implementer.id,
		phase: "implementation",
		state: "running",
		mergeAttempts: 0,
		plan: { revision: 1, text: "Plan", structured },
		approvedRevision: 1,
		subtaskIndex: 0,
	});
	const queued = await create({ projectId: otherProjectId, title: "Queued" });
	await store.move(queued.id, { status: "todo" });
	await workflowStore.save({
		ticketId: queued.id,
		phase: "planning",
		state: "queued",
		mergeAttempts: 0,
		plan: { revision: 1, text: "Plan", structured },
	});
	await create({ projectId, title: "Backlog" });
	const archived = await create({ projectId, title: "Archived" });
	await store.move(archived.id, { status: "in-progress" });
	await workflowStore.save({
		ticketId: archived.id,
		phase: "implementation",
		state: "running",
		mergeAttempts: 0,
		plan: { revision: 1, text: "Plan", structured },
		approvedRevision: 1,
		subtaskIndex: 0,
	});
	await store.archive(archived.id, createdAt);
	for (const ticket of await collection())
		if (ticket.id !== active.id) expect(ticket).not.toHaveProperty("subtaskProgress");
	// Archived rows never expose progress, even with the inclusive query.
	for (const ticket of await collection("?includeArchived=true"))
		if (ticket.id !== active.id) expect(ticket).not.toHaveProperty("subtaskProgress");
	// Progress tracks the saved revision and completed subtask count, and only current implementations report state.
	await workflowStore.save({ ...(await workflowStore.get(active.id))!, subtaskIndex: 2 });
	expect(await progressOf(active.id)).toEqual({
		titles: ["First", "Second", "Third"],
		completedCount: 2,
		currentState: "running",
	});
	await workflowStore.save({
		...(await workflowStore.get(active.id))!,
		plan: { revision: 3, text: "Revised plan", structured },
	});
	expect(await progressOf(active.id)).toEqual({ titles: ["First", "Second", "Third"], completedCount: 0 });
	await workflowStore.save({
		...(await workflowStore.get(active.id))!,
		approvedRevision: 3,
		state: "failed",
		subtaskIndex: 0,
	});
	expect(await progressOf(active.id)).toEqual({
		titles: ["First", "Second", "Third"],
		completedCount: 0,
		currentState: "failed",
	});
	await workflowStore.save({ ...(await workflowStore.get(active.id))!, phase: "planning" });
	expect(await progressOf(active.id)).toEqual({ titles: ["First", "Second", "Third"], completedCount: 0 });
	await workflowStore.save({
		...(await workflowStore.get(active.id))!,
		phase: "implementation",
		state: "idle",
		approvedRevision: 3,
		subtaskIndex: 3,
	});
	// Every subtask complete leaves no current state to report.
	expect(await progressOf(active.id)).toEqual({ titles: ["First", "Second", "Third"], completedCount: 3 });
	// Ready rows keep scheduler order across projects, with position ties resolved by ticket key.
	const readyIds = async () =>
		(await collection()).filter((ticket) => ticket.status === "todo").map((ticket) => ticket.id);
	expect(await readyIds()).toEqual([queued.id]);
	const extra = await create({ projectId, title: "Extra" });
	await store.move(extra.id, { status: "todo" });
	await workflowStore.save({
		ticketId: extra.id,
		phase: "planning",
		state: "queued",
		mergeAttempts: 0,
		plan: { revision: 1, text: "Plan" },
	});
	const extraOther = await create({ projectId: otherProjectId, title: "Extra other" });
	await store.move(extraOther.id, { status: "todo" });
	await workflowStore.save({
		ticketId: extraOther.id,
		phase: "planning",
		state: "queued",
		mergeAttempts: 0,
		plan: { revision: 1, text: "Plan" },
	});
	await db.run("UPDATE tickets SET position=7 WHERE status='todo'");
	const tied = [queued.id, extra.id, extraOther.id];
	expect(await readyIds()).toEqual([...tied].sort((left, right) => Number(left.slice(5)) - Number(right.slice(5))));
	expect((await workflowStore.list()).map((job) => job.ticketId).filter((id) => tied.includes(id))).toEqual(
		[...tied].sort((left, right) => Number(left.slice(5)) - Number(right.slice(5))),
	);
	// A board move reorders the collection and the queued scheduler view together.
	await store.move(queued.id, { status: "todo" });
	expect(await readyIds()).toEqual([extra.id, extraOther.id, queued.id]);
	expect((await workflowStore.list()).map((job) => job.ticketId).filter((id) => tied.includes(id))).toEqual([
		extra.id,
		extraOther.id,
		queued.id,
	]);
});

test("ticket dependency writes validate references, cycles, archive state, and concurrency", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ticket-deps-http-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Forge", status: "ready", createdAt: "2026-11-03T00:00:00.000Z" });
	const otherProjectId = "223e4567-e89b-42d3-a456-426614174000";
	await projects.insert({
		id: otherProjectId,
		name: "Other",
		status: "ready",
		createdAt: "2026-11-03T00:00:00.000Z",
	});
	const store = new TicketStore(db);
	await store.initialize();
	const access = new AccessService({ owner: "owner", origin: "https://forge.example.com" });
	const workflowStore = new TicketWorkflowStore(db);
	await workflowStore.initialize();
	const workflow = new TicketWorkflowService(
		workflowStore,
		store,
		{
			listTicketThreads: async () => [],
			stopTicket: vi.fn(async () => true),
			preemptTicket: vi.fn(async () => true),
			assertRepositoryReady: vi.fn(async () => {}),
			catalogOptions: vi.fn(async () => ({ models: [], skills: [] })),
			createTicketThread: vi.fn(),
			dispatch: vi.fn(),
			steer: vi.fn(),
			get: vi.fn(),
			resume: vi.fn(),
			plan: vi.fn(),
		},
		{
			isMerged: vi.fn(async () => false),
			reviewBase: vi.fn(),
			merge: vi.fn(),
			base: vi.fn(),
			candidate: vi.fn(),
		},
		{ cleanupMerged: vi.fn() },
		new TicketPrompts(),
		access,
	);
	const epics = new EpicStore(db);
	await epics.initialize();
	const service = new TicketService(
		store,
		projects,
		access,
		() => new Date("2026-11-03T00:00:00.000Z"),
		workflow,
		epics,
	);
	const taskAgents = new TaskAgentStore(db);
	await taskAgents.initialize();
	const server = createServer(
		new HttpApplication(
			{ create: () => new Router() } as unknown as ConstructorParameters<typeof HttpApplication>[0],
			access,
		)
			.create([
				new TicketRouter(service, workflow, new TicketHistoryService(new TicketHistoryStore(db), taskAgents)),
			])
			.callback(),
	);
	cleanups.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const request = (path: string, method = "GET", body?: unknown) =>
		fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
			method,
			headers: {
				"x-webauth-user": "owner",
				origin: "https://forge.example.com",
				"content-type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const create = async (body: Record<string, unknown>, project = projectId) => {
		const response = await request("tickets", "POST", { projectId: project, ...body });
		expect(response.status).toBe(201);
		return response.json() as Promise<{ id: string; dependencyIds?: string[] }>;
	};
	const patch = async (id: string, body: Record<string, unknown>) => {
		const response = await request(`tickets/${id}`, "PATCH", body);
		expect(response.status).toBe(200);
		return response.json() as Promise<{ id: string; dependencyIds?: string[] }>;
	};
	const boardCount = async () => ((await (await request("tickets?includeArchived=true")).json()) as unknown[]).length;

	// Creation round-trips dependency IDs, including cross-project references; omission stays absent.
	const first = await create({ title: "First", description: "" });
	const second = await create({ title: "Second", description: "" });
	const third = await create({ title: "Third", description: "" });
	await create({ title: "Foreign", description: "" }, otherProjectId);
	expect(first.dependencyIds).toBeUndefined();
	expect(await create({ title: "Dependent", description: "", dependencyIds: ["TASK-1", "TASK-4"] })).toMatchObject({
		id: "TASK-5",
		dependencyIds: ["TASK-1", "TASK-4"],
	});
	const dependent = await request("tickets/TASK-5");
	expect(dependent.status).toBe(200);
	expect(await dependent.json()).toMatchObject({ id: "TASK-5", dependencyIds: ["TASK-1", "TASK-4"] });
	expect(await boardCount()).toBe(5);

	// Updates replace, preserve when omitted, and clear with an explicit empty list.
	expect(
		await patch("TASK-5", { projectId, title: "Dependent", description: "", dependencyIds: ["TASK-2"] }),
	).toMatchObject({
		dependencyIds: ["TASK-2"],
	});
	expect(await patch("TASK-5", { projectId, title: "Renamed", description: "" })).toMatchObject({
		title: "Renamed",
		dependencyIds: ["TASK-2"],
	});
	expect(await patch("TASK-5", { projectId, title: "Renamed", description: "", dependencyIds: [] })).toMatchObject({
		dependencyIds: [],
	});
	expect(await (await request("tickets/TASK-5")).json()).toMatchObject({ dependencyIds: [] });

	// Invalid writes fail without changing saved scope or dependencies.
	expect(
		(
			await request("tickets/TASK-5", "PATCH", {
				projectId,
				title: "x",
				description: "",
				dependencyIds: ["TASK-999"],
			})
		).status,
	).toBe(400);
	expect(
		(
			await request("tickets/TASK-1", "PATCH", {
				projectId,
				title: "x",
				description: "",
				dependencyIds: ["TASK-1"],
			})
		).status,
	).toBe(400);
	expect(
		(
			await request("tickets", "POST", {
				projectId,
				title: "Duplicate",
				description: "",
				dependencyIds: ["TASK-1", "TASK-1"],
			})
		).status,
	).toBe(400);
	expect(await boardCount()).toBe(5);
	expect(await (await request("tickets/TASK-5")).json()).toMatchObject({ title: "Renamed", dependencyIds: [] });

	// Direct and indirect cycles back to the edited ticket are rejected.
	expect(
		await patch("TASK-1", { projectId, title: "First", description: "", dependencyIds: ["TASK-2"] }),
	).toMatchObject({
		dependencyIds: ["TASK-2"],
	});
	expect(
		(
			await request("tickets/TASK-2", "PATCH", {
				projectId,
				title: "x",
				description: "",
				dependencyIds: ["TASK-1"],
			})
		).status,
	).toBe(400);
	expect(
		await patch("TASK-2", { projectId, title: "Second", description: "", dependencyIds: ["TASK-3"] }),
	).toMatchObject({
		dependencyIds: ["TASK-3"],
	});
	expect(
		(
			await request("tickets/TASK-3", "PATCH", {
				projectId,
				title: "x",
				description: "",
				dependencyIds: ["TASK-1"],
			})
		).status,
	).toBe(400);
	expect(await (await request("tickets/TASK-2")).json()).toMatchObject({
		title: "Second",
		dependencyIds: ["TASK-3"],
	});
	expect((await (await request("tickets/TASK-3")).json()).dependencyIds).toBeUndefined();

	// An existing archived unfinished reference may be retained while other selections are edited.
	const retaining = await create({ title: "Retaining", description: "", dependencyIds: ["TASK-3"] });
	expect(retaining.id).toBe("TASK-6");
	expect((await request(`tickets/${third.id}/archive`, "POST")).status).toBe(200);
	expect(await patch("TASK-6", { projectId, title: "Retained", description: "" })).toMatchObject({
		title: "Retained",
		dependencyIds: ["TASK-3"],
	});
	expect(
		await patch("TASK-6", { projectId, title: "Retained", description: "", dependencyIds: ["TASK-3"] }),
	).toMatchObject({
		dependencyIds: ["TASK-3"],
	});
	// A new selection of the archived unfinished target is rejected and leaves saved state untouched.
	expect(
		(await request("tickets", "POST", { projectId, title: "Newer", description: "", dependencyIds: ["TASK-3"] }))
			.status,
	).toBe(400);
	expect(
		(
			await request("tickets/TASK-6", "PATCH", {
				projectId,
				title: "x",
				description: "",
				dependencyIds: ["TASK-3", "TASK-999"],
			})
		).status,
	).toBe(400);
	expect(await boardCount()).toBe(6);

	// An archived Done prerequisite is an acceptable reference.
	await store.move(second.id, { status: "done" });
	expect((await request(`tickets/${second.id}/archive`, "POST")).status).toBe(200);
	expect(
		await patch("TASK-5", { projectId, title: "Renamed", description: "", dependencyIds: ["TASK-2"] }),
	).toMatchObject({
		dependencyIds: ["TASK-2"],
	});
	expect(
		(
			await request("tickets/TASK-5", "PATCH", {
				projectId,
				title: "x",
				description: "",
				dependencyIds: ["TASK-2", "TASK-3"],
			})
		).status,
	).toBe(400);
	expect(await (await request("tickets/TASK-5")).json()).toMatchObject({ dependencyIds: ["TASK-2"] });

	// Concurrent reciprocal edits serialize through the service so at most one succeeds.
	const results = await Promise.all([
		request("tickets/TASK-1", "PATCH", { projectId, title: "First", description: "", dependencyIds: ["TASK-4"] }),
		request("tickets/TASK-4", "PATCH", {
			projectId: otherProjectId,
			title: "Foreign",
			description: "",
			dependencyIds: ["TASK-1"],
		}),
	]);
	expect(results.map((response) => response.status).filter((status) => status === 200)).toHaveLength(1);
	const firstBody = (await (await request("tickets/TASK-1")).json()) as { dependencyIds?: string[] };
	const foreignBody = (await (await request("tickets/TASK-4")).json()) as { dependencyIds?: string[] };
	expect([firstBody.dependencyIds, foreignBody.dependencyIds]).toEqual(expect.arrayContaining([undefined]));
	expect(firstBody.dependencyIds ?? foreignBody.dependencyIds).toHaveLength(1);
});

test("ticket priority and global moves preserve the scheduler's cross-project Ready order", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ticket-priority-http-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Forge", status: "ready", createdAt: "2026-11-03T00:00:00.000Z" });
	const store = new TicketStore(db);
	await store.initialize();
	const access = new AccessService({ owner: "owner", origin: "https://forge.example.com" });
	const workflowStore = new TicketWorkflowStore(db);
	await workflowStore.initialize();
	const wake = vi.fn();
	const workflow = new TicketWorkflowService(
		workflowStore,
		store,
		{
			listTicketThreads: async () => [],
			stopTicket: vi.fn(async () => true),
			preemptTicket: vi.fn(async () => true),
			assertRepositoryReady: vi.fn(async () => {}),
			catalogOptions: vi.fn(async () => ({ models: [], skills: [] })),
			createTicketThread: vi.fn(),
			dispatch: vi.fn(),
			steer: vi.fn(),
			get: vi.fn(),
			resume: vi.fn(),
			plan: vi.fn(),
		},
		{ isMerged: vi.fn(async () => false), reviewBase: vi.fn(), merge: vi.fn(), base: vi.fn(), candidate: vi.fn() },
		{ cleanupMerged: vi.fn() },
		new TicketPrompts(),
		access,
		wake,
	);
	const epics = new EpicStore(db);
	await epics.initialize();
	const service = new TicketService(
		store,
		projects,
		access,
		() => new Date("2026-11-03T00:00:00.000Z"),
		workflow,
		epics,
	);
	const taskAgents = new TaskAgentStore(db);
	await taskAgents.initialize();
	const server = createServer(
		new HttpApplication(
			new TicketRouter(service, workflow, new TicketHistoryService(new TicketHistoryStore(db), taskAgents)),
			access,
		)
			.create([])
			.callback(),
	);
	cleanups.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const request = (path: string, method = "GET", body?: unknown) =>
		fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
			method,
			headers: {
				"x-webauth-user": "owner",
				origin: "https://forge.example.com",
				"content-type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	const created = await request("tickets", "POST", { projectId, title: "Priority" });
	expect(created.status).toBe(201);
	const ticket = (await created.json()) as { id: string; priority: string };
	expect(ticket.priority).toBe("P3");
	for (const headers of [
		{ "x-webauth-user": "stranger", origin: "https://forge.example.com" },
		{ "x-webauth-user": "owner", origin: "https://other.example.com" },
	])
		expect(
			(
				await fetch(`http://127.0.0.1:${address.port}/api/tickets/${ticket.id}/priority`, {
					method: "PATCH",
					headers: { ...headers, "content-type": "application/json" },
					body: JSON.stringify({ priority: "P0" }),
				})
			).status,
		).toBe(403);
	expect(wake).not.toHaveBeenCalled();
	for (const body of [
		undefined,
		{},
		{ priority: "P5" },
		{ priority: "p0" },
		{ priority: 0 },
		{ priority: "P0", title: "x" },
	])
		expect((await request(`tickets/${ticket.id}/priority`, "PATCH", body)).status).toBe(400);
	expect((await request("tickets/TASK-999/priority", "PATCH", { priority: "P0" })).status).toBe(404);
	expect((await request("tickets/invalid/priority", "PATCH", { priority: "P0" })).status).toBe(400);
	expect(wake).not.toHaveBeenCalled();
	const edited = await request(`tickets/${ticket.id}`, "PATCH", { title: "Renamed", description: "", projectId });
	expect(edited.status).toBe(200);
	expect((await edited.json()).priority).toBe("P3");
	expect(await (await request(`tickets/${ticket.id}`)).json()).toMatchObject({ title: "Renamed", priority: "P3" });
	wake.mockClear();
	for (const [status, priority] of [
		["backlog", "P0"],
		["todo", "P1"],
		["in-progress", "P4"],
	] as const) {
		await store.move(ticket.id, { status });
		const response = await request(`tickets/${ticket.id}/priority`, "PATCH", { priority });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ id: ticket.id, status, priority });
		expect((await store.get(ticket.id))?.priority).toBe(priority);
	}
	expect(wake).toHaveBeenCalledTimes(3);
	await store.move(ticket.id, { status: "done" });
	expect((await request(`tickets/${ticket.id}/priority`, "PATCH", { priority: "P0" })).status).toBe(409);
	await store.archive(ticket.id, "2026-11-03T00:00:00.000Z");
	expect((await request(`tickets/${ticket.id}/priority`, "PATCH", { priority: "P0" })).status).toBe(409);
	expect(wake).toHaveBeenCalledTimes(3);

	const createdAt = "2026-11-03T00:00:00.000Z";
	const otherProject = "123e4567-e89b-42d3-a456-426614174001";
	await projects.insert({ id: otherProject, name: "Other", status: "ready", createdAt });
	const first = await store.insert({ projectId, title: "First", description: "" }, createdAt);
	const second = await store.insert({ projectId: otherProject, title: "Second", description: "" }, createdAt);
	const urgent = await store.insert({ projectId, title: "Urgent", description: "", priority: "P1" }, createdAt);
	for (const value of [first, second, urgent]) {
		await workflowStore.save(
			{ ticketId: value.id, phase: "planning", state: "queued", mergeAttempts: 0 },
			{ status: "todo" },
		);
	}
	const path = `tickets/${second.id}/move`;
	const move = { status: "todo", beforeId: first.id };
	expect((await request(path, "POST", move)).status).toBe(409);
	expect((await request(path, "POST", { ...move, scope: "global", beforeId: urgent.id })).status).toBe(409);
	const moved = await request(path, "POST", { ...move, scope: "global" });
	expect(moved.status).toBe(200);
	expect(await moved.json()).toMatchObject({ projectId: otherProject, priority: "P3", status: "todo" });
	expect((await workflowStore.readyList()).map(({ ticketId }) => ticketId)).toEqual([urgent.id, second.id, first.id]);
});

test("bounded archive pages enforce authorization, query validation, project isolation, and keyset ordering", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-archive-pages-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanups.push(() => db.close());
	await db.initialize();
	const createdAt = "2026-11-03T00:00:00.000Z";
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Forge", status: "ready", createdAt });
	const otherProjectId = "223e4567-e89b-42d3-a456-426614174000";
	const emptyProjectId = "323e4567-e89b-42d3-a456-426614174000";
	await projects.insert({ id: otherProjectId, name: "Other", status: "ready", createdAt });
	await projects.insert({ id: emptyProjectId, name: "Empty", status: "ready", createdAt });
	const store = new TicketStore(db);
	await store.initialize();
	const access = new AccessService({ owner: "owner", origin: "https://forge.example.com" });
	const workflowStore = new TicketWorkflowStore(db);
	await workflowStore.initialize();
	const workflow = new TicketWorkflowService(
		workflowStore,
		store,
		{
			listTicketThreads: async () => [],
			stopTicket: vi.fn(async () => true),
			preemptTicket: vi.fn(async () => true),
			assertRepositoryReady: vi.fn(async () => {}),
			catalogOptions: vi.fn(async () => ({ models: [], skills: [] })),
			createTicketThread: vi.fn(),
			dispatch: vi.fn(),
			steer: vi.fn(),
			get: vi.fn(),
			resume: vi.fn(),
			plan: vi.fn(),
		},
		{ isMerged: vi.fn(async () => false), reviewBase: vi.fn(), merge: vi.fn(), base: vi.fn(), candidate: vi.fn() },
		{ cleanupMerged: vi.fn() },
		new TicketPrompts(),
		access,
	);
	const epics = new EpicStore(db);
	await epics.initialize();
	const service = new TicketService(store, projects, access, () => new Date(createdAt), workflow, epics);
	const epicService = new EpicService(epics, service, access, () => new Date(createdAt), projects);
	const taskAgents = new TaskAgentStore(db);
	await taskAgents.initialize();
	const server = createServer(
		new HttpApplication(
			{ create: () => new Router() } as unknown as ConstructorParameters<typeof HttpApplication>[0],
			access,
		)
			.create([
				new TicketRouter(service, workflow, new TicketHistoryService(new TicketHistoryStore(db), taskAgents)),
				new EpicRouter(epicService),
			])
			.callback(),
	);
	cleanups.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const request = (path: string, headers?: Record<string, string>) =>
		fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
			headers: { "x-webauth-user": "owner", origin: "https://forge.example.com", ...headers },
		});

	// Fixtures: 150 archived tickets and 120 archived epics in Forge, 10 archived tickets elsewhere.
	const epic = await epics.insert({ projectId, title: "Milestone" }, createdAt);
	const child = await store.insert({ projectId, title: "Child", description: "" }, createdAt);
	await store.update(child.id, { projectId, title: "Child", description: "", epicId: epic.id });
	await store.archive(child.id, createdAt);
	for (let index = 1; index < 150; index++) {
		const ticket = await store.insert({ projectId, title: `T${index}`, description: "" }, createdAt);
		await store.archive(ticket.id, createdAt);
	}
	for (let index = 0; index < 10; index++) {
		const ticket = await store.insert(
			{ projectId: otherProjectId, title: `O${index}`, description: "" },
			createdAt,
		);
		await store.archive(ticket.id, createdAt);
	}
	for (let index = 0; index < 120; index++) {
		const value = await epics.insert({ projectId, title: `E${index}` }, createdAt);
		await epics.archive(value.id, createdAt);
	}

	// Authorization on both owner-only archive collections.
	const stranger = { "x-webauth-user": "stranger" };
	for (const path of [`tickets/archived?projectId=${projectId}`, `epics/archived?projectId=${projectId}`]) {
		expect((await request(path, stranger)).status).toBe(403);
	}

	// Malformed or repeated query values are rejected through the existing 400 handling.
	for (const query of [
		"",
		"projectId=abc",
		`projectId=${projectId}&projectId=${projectId}`,
		`projectId=${projectId}&after=abc`,
		`projectId=${projectId}&after=-1`,
		`projectId=${projectId}&after=1.5`,
		`projectId=${projectId}&after=true`,
		`projectId=${projectId}&extra=1`,
	]) {
		for (const path of ["tickets", "epics"])
			expect((await request(`${path}/archived${query ? `?${query}` : ""}`)).status).toBe(400);
	}

	// Ticket archive pages: at most 100 items, keyset ordering, terminating cursor, project isolation.
	const first = archivedTicketPageSchema.parse(
		await (await request(`tickets/archived?projectId=${projectId}`)).json(),
	);
	expect(first.items).toHaveLength(100);
	expect(first.nextCursor).toBe(100);
	const seen = [first.items.map((ticket) => ticket.id)];
	let cursor: number | null = first.nextCursor;
	let pages = 1;
	while (cursor !== null) {
		const page = archivedTicketPageSchema.parse(
			await (await request(`tickets/archived?projectId=${projectId}&after=${cursor}`)).json(),
		);
		expect(page.items.length).toBeLessThanOrEqual(100);
		expect(Number(page.items[0]!.id.slice("TASK-".length))).toBeGreaterThan(
			Number(seen.at(-1)!.at(-1)!.slice("TASK-".length)),
		);
		seen.push(page.items.map((ticket) => ticket.id));
		cursor = page.nextCursor;
		pages++;
	}
	expect(seen.map((ids) => ids.length)).toEqual([100, 50]);
	expect(new Set(seen.flat()).size).toBe(150);
	expect(pages).toBe(2);
	// The archived child keeps its archived parent summary even though the epic page is separate.
	expect(first.parentEpics.map((value) => value.id)).toContain(epic.id);
	// Archived epics page through the same keyset contract.
	const epicPages: number[][] = [];
	let epicCursor: number | null = null;
	do {
		const page = archivedEpicPageSchema.parse(
			await (
				await request(
					`epics/archived?projectId=${projectId}${epicCursor !== null ? `&after=${epicCursor}` : ""}`,
				)
			).json(),
		);
		expect(page.items.length).toBeLessThanOrEqual(100);
		epicPages.push(page.items.map((value) => Number(value.id.slice("EPIC-".length))));
		epicCursor = page.nextCursor;
	} while (epicCursor !== null);
	expect(epicPages.map((numbers) => numbers.length)).toEqual([100, 20]);
	// Project isolation: only the other project's archived tickets appear, and the empty project has none.
	const other = archivedTicketPageSchema.parse(
		await (await request(`tickets/archived?projectId=${otherProjectId}`)).json(),
	);
	expect(other.items).toHaveLength(10);
	expect(other.items.every((ticket) => ticket.projectId === otherProjectId)).toBe(true);
	expect(other.nextCursor).toBeNull();
	const empty = archivedTicketPageSchema.parse(
		await (await request(`tickets/archived?projectId=${emptyProjectId}`)).json(),
	);
	expect(empty).toEqual({ items: [], nextCursor: null, parentEpics: [] });
	const emptyEpics = archivedEpicPageSchema.parse(
		await (await request(`epics/archived?projectId=${emptyProjectId}`)).json(),
	);
	expect(emptyEpics).toEqual({ items: [], nextCursor: null });
	// Compatibility: the existing inclusive list still exposes every archived record.
	const inclusive = (await (await request(`tickets?includeArchived=true`)).json()) as { id: string }[];
	expect(inclusive.length).toBeGreaterThanOrEqual(150);
	// Cursor beyond the last record terminates without a cursor.
	const beyond = archivedTicketPageSchema.parse(
		await (await request(`tickets/archived?projectId=${projectId}&after=${Number.MAX_SAFE_INTEGER}`)).json(),
	);
	expect(beyond).toEqual({ items: [], nextCursor: null, parentEpics: [] });
});

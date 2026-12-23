import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { afterEach, expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { EpicStore } from "../epics/epic-store.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { TicketHistoryStore } from "./ticket-history-store.ts";
import { TicketStore } from "./ticket-store.ts";
import { TicketWorkflowStore } from "./ticket-workflow-store.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const otherId = "123e4567-e89b-42d3-a456-426614174001";
const createdAt = "2026-11-03T00:00:00.000Z";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

test("resolves historical workspace branches only in the ticket's project", async () => {
	const db = new SqliteDatabase(":memory:");
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	for (const id of [projectId, otherId]) await projects.insert({ id, name: "Project", status: "ready", createdAt });
	const tickets = new TicketStore(db);
	await tickets.initialize();
	const workflows = new TicketWorkflowStore(db);
	await workflows.initialize();
	const ticket = await tickets.insert({ projectId, title: "Task", description: "" }, createdAt);
	const workspaceId = "123e4567-e89b-42d3-a456-426614174002";
	const branch = `forge/workspace/${workspaceId}`;
	const record = { ticketId: ticket.id, phase: "implementation", state: "idle", mergeAttempts: 0 } as const;
	await workflows.save(record, { status: "in-progress" });
	await workflows.save({ ...record, workspaceId });
	await workflows.save(record, { status: "done" });
	expect((await workflows.get(ticket.id))?.workspaceId).toBeUndefined();
	expect(await tickets.findByWorkspaceBranch(projectId, branch)).toMatchObject({ id: ticket.id, status: "done" });
	expect(await tickets.findByWorkspaceBranch(otherId, branch)).toBeUndefined();
	expect(await tickets.findByWorkspaceBranch(projectId, `refs/heads/${branch}`)).toBeUndefined();
	expect(await tickets.findByWorkspaceBranch(projectId, `${branch}/extra`)).toBeUndefined();
	expect(await tickets.findByWorkspaceBranch(projectId, `forge/workspace/${otherId}`)).toBeUndefined();
});

test("migrates legacy ownership without changing ticket keys or epic membership", async () => {
	const db = new SqliteDatabase(":memory:");
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	for (const id of [otherId, projectId]) await projects.insert({ id, name: "Project", status: "ready", createdAt });
	await db.transaction([
		{
			sql: "CREATE TABLE epics (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('EPIC-' || number) STORED UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL, createdAt TEXT NOT NULL)",
		},
		{
			sql: "CREATE TABLE tickets (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('TASK-' || number) STORED UNIQUE, epicId TEXT REFERENCES epics(id), title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'backlog', position INTEGER NOT NULL, createdAt TEXT NOT NULL, archivedAt TEXT, executionSettings TEXT)",
		},
		{
			sql: "CREATE TABLE ticket_repositories (ticketId TEXT REFERENCES tickets(id), repositoryId TEXT REFERENCES projects(id), position INTEGER NOT NULL)",
		},
		{
			sql: "INSERT INTO epics(title,description,createdAt) VALUES ('Mixed','',?), ('Empty','',?), ('One project','',?)",
			parameters: [createdAt, createdAt, createdAt],
		},
		{
			sql: "INSERT INTO tickets(epicId,title,description,position,createdAt) VALUES ('EPIC-1','Multiple','',1,?), ('EPIC-1','Unassigned','',2,?), ('EPIC-3','Single','',3,?)",
			parameters: [createdAt, createdAt, createdAt],
		},
		{
			sql: "INSERT INTO ticket_repositories VALUES ('TASK-1',?,1), ('TASK-1',?,0), ('TASK-3',?,0)",
			parameters: [projectId, otherId, otherId],
		},
	]);
	const tickets = new TicketStore(db);
	await tickets.initialize();
	await tickets.initialize();
	expect((await tickets.list()).map(({ id, projectId, epicId }) => [id, projectId, epicId])).toEqual([
		["TASK-1", otherId, "EPIC-1"],
		["TASK-2", projectId, "EPIC-1"],
		["TASK-3", otherId, "EPIC-3"],
	]);
	const epics = new EpicStore(db);
	await epics.initialize();
	expect((await epics.list()).map((epic) => epic.projectId)).toEqual([projectId, projectId, otherId]);
	expect(await db.all("PRAGMA foreign_key_check")).toEqual([]);
	expect(await db.all("SELECT name FROM sqlite_schema WHERE name='ticket_repositories'")).toEqual([]);
	expect((await tickets.insert({ projectId, title: "Next", description: "" }, createdAt)).id).toBe("TASK-4");
});

test("the first project claims legacy records that had no project during startup", async () => {
	const db = new SqliteDatabase(":memory:");
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	const tickets = new TicketStore(db);
	await tickets.initialize();
	await db.run("INSERT INTO epics(title,description,createdAt) VALUES('Legacy','',?)", [createdAt]);
	await db.run("INSERT INTO tickets(epicId,title,description,position,createdAt) VALUES('EPIC-1','Legacy','',1,?)", [
		createdAt,
	]);
	expect((await tickets.get("TASK-1"))?.projectId).toBeNull();
	await projects.insert({ id: projectId, name: "First", status: "creating", createdAt });
	expect(await tickets.get("TASK-1")).toMatchObject({ projectId, epicId: "EPIC-1" });
	expect((await new EpicStore(db).get("EPIC-1"))?.projectId).toBe(projectId);
});

test("SQLite allocates global sequential ticket keys, preserves global order and survives reopening", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-tickets-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "forge.sqlite");
	const db = new SqliteDatabase(path);
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	for (const id of [projectId, otherId]) await projects.insert({ id, name: "Project", status: "ready", createdAt });
	const store = new TicketStore(db);
	await store.initialize();
	const epic = await new EpicStore(db).insert({ title: "Epic", description: "", projectId }, createdAt);
	const input = { title: "Task", description: "Details" };
	const [a, b, c] = await Promise.all([
		store.insert({ ...input, projectId }, createdAt),
		store.insert({ ...input, projectId }, createdAt),
		new TicketStore(db).insert({ ...input, projectId: otherId }, createdAt),
	]);
	expect(await store.get(a.id)).toStrictEqual(a);
	expect([a.id, b.id, c.id]).toEqual(["TASK-1", "TASK-2", "TASK-3"]);
	expect(a.status).toBe("backlog");
	await store.move(b.id, { status: "backlog", beforeId: a.id });
	expect((await store.list()).map((ticket) => ticket.id)).toEqual([b.id, a.id, c.id]);
	await store.move(b.id, { status: "done" });
	await store.update(a.id, { title: "Edited", description: "Updated", epicId: epic.id, projectId });
	expect(await store.listForCost()).toContainEqual({ id: a.id, title: "Edited", status: "backlog", epicId: epic.id });
	expect(await store.listForCost()).toContainEqual({ id: b.id, title: "Task", status: "done" });
	await store.updateSettings(a.id, {
		skipPlanning: true,
		acceptRecommendations: true,
		model: "catalog-model",
		reasoningEffort: "high",
		permissions: "approve-for-me",
		implementation: { mode: "custom", providerId: otherId, model: "implementation-model", reasoningEffort: "low" },
	});
	await db.close();
	const reopened = new SqliteDatabase(path);
	cleanups.push(() => reopened.close());
	await reopened.initialize();
	const persisted = new TicketStore(reopened);
	await persisted.initialize();
	expect(await persisted.get(b.id)).toMatchObject({ status: "done", projectId });
	expect(await persisted.get(a.id)).toMatchObject({ title: "Edited", description: "Updated", status: "backlog" });
	expect((await persisted.get(a.id))?.executionSettings).toEqual({
		implementation: { mode: "custom", providerId: otherId, model: "implementation-model", reasoningEffort: "low" },
		skipPlanning: true,
		acceptRecommendations: true,
		model: "catalog-model",
		reasoningEffort: "high",
		permissions: "approve-for-me",
	});
	await persisted.updateSettings(a.id, {});
	expect((await persisted.get(a.id))?.executionSettings).toEqual({});
	expect(await persisted.list()).toHaveLength(3);
	expect((await persisted.get(c.id))?.projectId).toBe(otherId);
	await expect(
		persisted.insert({ ...input, projectId: "123e4567-e89b-42d3-a456-426614174099" }, createdAt),
	).rejects.toThrow("ticket-unavailable");
	expect(await persisted.list()).toHaveLength(3);
	expect(await persisted.get("TASK-999")).toBeUndefined();
	expect((await persisted.insert({ ...input, projectId }, createdAt)).id).toBe("TASK-4");
	await expect(persisted.update(a.id, { title: "", description: "", projectId })).rejects.toThrow(
		"ticket-unavailable",
	);
	expect((await persisted.get(a.id))?.title).toBe("Edited");
	await expect(persisted.insert({ ...input, projectId }, "invalid timestamp")).rejects.toThrow("ticket-unavailable");
	expect(await persisted.list()).toHaveLength(4);
});

test("Done tickets expose recorded completion times and ignore bootstrapped status dates", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-tickets-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	const completedAt = "2026-11-05T00:00:00.000Z";
	const legacyCompletion = "2026-11-04T00:00:00.000Z";
	const store = new TicketStore(db, () => new Date(completedAt));
	await store.initialize();
	const input = { title: "Task", description: "Details", projectId };
	const current = await store.insert(input, createdAt);
	const legacy = await store.insert(input, createdAt);
	const unfinished = await store.insert(input, createdAt);
	await store.move(current.id, { status: "done" });
	await store.move(legacy.id, { status: "done" });
	await db.run("UPDATE ticket_history SET bootstrapped=1 WHERE ticketId=? AND status='done'", [legacy.id]);
	expect(await store.get(legacy.id)).not.toHaveProperty("completedAt");
	await db.run("INSERT INTO ticket_completions(ticketId,completedAt) VALUES (?,?)", [legacy.id, legacyCompletion]);
	expect(await store.list()).toEqual([
		{ ...current, status: "done", completedAt },
		{ ...legacy, status: "done", completedAt: legacyCompletion },
		unfinished,
	]);
});

test("archiving an existing ticket retains its contents and frees board capacity across restarts", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ticket-archive-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "forge.sqlite");
	const db = new SqliteDatabase(path);
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	const store = new TicketStore(db);
	await store.initialize();
	await db.run(
		"WITH RECURSIVE positions(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM positions WHERE n<1000) INSERT INTO tickets(title,description,position,createdAt) SELECT 'Original','Scope',n,? FROM positions",
		[createdAt],
	);
	await expect(store.insert({ title: "Over capacity", description: "", projectId }, createdAt)).rejects.toThrow(
		"ticket-unavailable",
	);
	expect(await store.list()).toHaveLength(1000);
	const original = await store.get("TASK-1000");
	expect(original?.executionSettings).toBeUndefined();
	expect(original).toMatchObject({ title: "Original", description: "Scope" });
	const archivedAt = "2026-11-04T00:00:00.000Z";
	await store.archive("TASK-1000", archivedAt);
	await store.archive("TASK-1000", "2026-11-05T00:00:00.000Z");
	await db.close();

	const reopened = new SqliteDatabase(path);
	cleanups.push(() => reopened.close());
	await reopened.initialize();
	const persisted = new TicketStore(reopened);
	await persisted.initialize();
	expect(await persisted.get("TASK-1000")).toEqual({ ...original, archivedAt });
	expect(await persisted.list()).toHaveLength(999);
	expect(await persisted.list(false)).toHaveLength(999);
	const included = await persisted.list(true);
	expect(included).toHaveLength(1000);
	expect(included.at(-1)).toEqual({ ...original, archivedAt });
	expect(included.filter((ticket) => !ticket.archivedAt)).toEqual(await persisted.list());
	const created = await persisted.insert({ projectId, title: "New task", description: "" }, createdAt);
	expect(created.id).toBe("TASK-1001");
	expect((await persisted.list()).at(-1)).toEqual(created);
	const otherProject = "123e4567-e89b-42d3-a456-426614174099";
	await new ProjectStore(reopened).insert({ id: otherProject, name: "Other", status: "ready", createdAt });
	await persisted.archive("TASK-1", archivedAt);
	const otherTicket = await persisted.insert(
		{ projectId: otherProject, title: "Other task", description: "" },
		createdAt,
	);
	const costTickets = await persisted.listForCost();
	expect(costTickets).toHaveLength(1002);
	expect(costTickets).toContainEqual({
		id: otherTicket.id,
		title: "Other task",
		status: "backlog",
	});
	expect(costTickets).toContainEqual({
		id: "TASK-1000",
		title: "Original",
		status: "backlog",
		archivedAt,
	});
	expect(costTickets).toContainEqual({ id: created.id, title: "New task", status: "backlog" });
});
test("counts only non-archived tickets on the In progress column", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-in-progress-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	for (const id of [projectId, otherId]) await projects.insert({ id, name: "Project", status: "ready", createdAt });
	const store = new TicketStore(db);
	await store.initialize();
	expect(await store.countInProgress()).toBe(0);
	const [a, b] = await Promise.all([
		store.insert({ projectId, title: "Task", description: "" }, createdAt),
		store.insert({ projectId: otherId, title: "Task", description: "" }, createdAt),
	]);
	await store.move(a.id, { status: "in-progress" });
	expect(await store.countInProgress()).toBe(1);
	await store.move(b.id, { status: "in-progress" });
	expect(await store.countInProgress()).toBe(2);
	await store.move(a.id, { status: "todo" });
	expect(await store.countInProgress()).toBe(1);
	await store.archive(b.id, "2026-11-04T00:00:00.000Z");
	expect(await store.countInProgress()).toBe(0);
	await store.move(a.id, { status: "in-progress" });
	expect(await store.countInProgress()).toBe(1);
	await store.move(a.id, { status: "done" });
	expect(await store.countInProgress()).toBe(0);
});

test("creation and configuration edits append history facts exactly once", async () => {
	const db = new SqliteDatabase(":memory:");
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	const store = new TicketStore(db, () => new Date(createdAt));
	await store.initialize();
	const history = new TicketHistoryStore(db, () => new Date(createdAt));
	const plannerId = "123e4567-e89b-42d3-a456-426614174101";
	const implementerId = "123e4567-e89b-42d3-a456-426614174102";
	const ticket = await store.insert(
		{
			projectId,
			title: "Task",
			description: "Scope",
			executionSettings: {
				workflowPreset: "one-shot",
				plannerAgentId: plannerId,
				implementerAgentId: implementerId,
			},
		},
		createdAt,
	);
	const facts = async () =>
		(await history.read(ticket.id)).events.map(({ type, reason }) => `${type}:${reason ?? ""}`);
	expect(await facts()).toEqual([
		"status:",
		"ticket-created:",
		"workflow-selected:one-shot",
		`agent-assigned:Planner: ${plannerId}`,
		`agent-assigned:Implementer: ${implementerId}`,
	]);
	// No-op and rejected mutations append nothing.
	await store.update(ticket.id, { projectId, title: "Task", description: "Scope" });
	await store.updateSettings(ticket.id, {
		workflowPreset: "one-shot",
		plannerAgentId: plannerId,
		implementerAgentId: implementerId,
	});
	await expect(store.update("TASK-9999", { projectId, title: "Renamed", description: "" })).rejects.toThrow(
		"ticket-not-found",
	);
	await expect(store.updateSettings("TASK-9999", {})).rejects.toThrow("ticket-not-found");
	expect(await facts()).toHaveLength(5);
	// Only the fields that actually changed are recorded.
	await store.update(ticket.id, { projectId, title: "Renamed", description: "Scope" });
	expect(await facts()).toEqual([
		"status:",
		"ticket-created:",
		"workflow-selected:one-shot",
		`agent-assigned:Planner: ${plannerId}`,
		`agent-assigned:Implementer: ${implementerId}`,
		"title-updated:",
	]);
	await store.update(ticket.id, { projectId, title: "Renamed", description: "Rescoped" });
	expect(await facts()).toHaveLength(7);
	// A preset change and an agent removal are recorded together; an agent addition too.
	await store.updateSettings(ticket.id, { workflowPreset: "planner-implementer", plannerAgentId: plannerId });
	expect(await facts()).toHaveLength(9);
	expect(await facts()).toEqual([
		"status:",
		"ticket-created:",
		"workflow-selected:one-shot",
		`agent-assigned:Planner: ${plannerId}`,
		`agent-assigned:Implementer: ${implementerId}`,
		"title-updated:",
		"description-updated:",
		"workflow-selected:planner-implementer",
		"agent-assigned:Implementer: removed",
	]);
	await store.updateSettings(ticket.id, { workflowPreset: "planner-subtasks", implementerAgentId: plannerId });
	expect(await facts()).toEqual([
		"status:",
		"ticket-created:",
		"workflow-selected:one-shot",
		`agent-assigned:Planner: ${plannerId}`,
		`agent-assigned:Implementer: ${implementerId}`,
		"title-updated:",
		"description-updated:",
		"workflow-selected:planner-implementer",
		"agent-assigned:Implementer: removed",
		"workflow-selected:planner-subtasks",
		`agent-assigned:Planner: removed`,
		`agent-assigned:Implementer: ${plannerId}`,
	]);
	// Reassignment while In progress stays on the current visit.
	await store.move(ticket.id, { status: "in-progress" });
	await store.updateSettings(ticket.id, {});
	const events = (await history.read(ticket.id)).events;
	const start = events.findLastIndex(({ type, status }) => type === "status" && status === "in-progress");
	expect(start).toBeGreaterThanOrEqual(0);
	expect(events.slice(start + 1).every(({ visitId }) => visitId === events[start]!.id)).toBe(true);
	// Empty settings resolve to the Planner + subtasks default, so the preset stays unchanged.
	expect(events.slice(start + 1).map(({ type }) => type)).toEqual(["agent-assigned"]);
});

test("returning to Backlog settles the previous visit and same-column reorder records nothing", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ticket-visits-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "forge.sqlite");
	const db = new SqliteDatabase(path);
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	const store = new TicketStore(db, () => new Date(createdAt));
	await store.initialize();
	const history = new TicketHistoryStore(db, () => new Date(createdAt));
	const ticket = await store.insert({ projectId, title: "Task", description: "" }, createdAt);
	const other = await store.insert({ projectId, title: "Other", description: "" }, createdAt);
	await store.move(ticket.id, { status: "in-progress" });
	await store.move(ticket.id, { status: "backlog" });
	await store.move(ticket.id, { status: "backlog", beforeId: other.id });
	const events = (await history.read(ticket.id)).events;
	expect(events.map(({ type, outcome, status }) => [type, outcome, status])).toEqual([
		["status", "completed", "backlog"],
		["ticket-created", "completed", "backlog"],
		["status", "completed", "in-progress"],
		["canceled", "canceled", "in-progress"],
		["status", "completed", "backlog"],
	]);
	const backlogVisits = events
		.filter(({ type, status }) => type === "status" && status === "backlog")
		.map(({ visitId }) => visitId);
	expect(backlogVisits).toHaveLength(2);
	expect(backlogVisits[0]).not.toBe(backlogVisits[1]);
	expect((await store.list()).map(({ id }) => id)).toEqual([ticket.id, other.id]);
	await db.close();
	const reopened = new SqliteDatabase(path);
	cleanups.push(() => reopened.close());
	await reopened.initialize();
	const persisted = new TicketHistoryStore(reopened, () => new Date(createdAt));
	expect((await persisted.read(ticket.id)).events).toEqual(events);
});

test("dependency lists persist, survive omitted updates and clear on an explicit empty list", async () => {
	const db = new SqliteDatabase(":memory:");
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	const store = new TicketStore(db);
	await store.initialize();
	const first = await store.insert({ projectId, title: "First", description: "" }, createdAt);
	expect((await store.get(first.id))?.dependencyIds).toBeUndefined();
	expect((await store.list()).every((ticket) => ticket.dependencyIds === undefined)).toBe(true);
	const second = await store.insert({ projectId, title: "Second", description: "" }, createdAt);
	const dependent = await store.insert(
		{ projectId, title: "Dependent", description: "", dependencyIds: [first.id, second.id] },
		createdAt,
	);
	expect((await store.get(dependent.id))?.dependencyIds).toEqual([first.id, second.id]);
	expect((await store.list()).find(({ id }) => id === dependent.id)?.dependencyIds).toEqual([first.id, second.id]);
	// An omitted update preserves the saved list.
	await store.update(dependent.id, { projectId, title: "Renamed", description: "" });
	expect((await store.get(dependent.id))?.dependencyIds).toEqual([first.id, second.id]);
	// An explicit empty list clears it, and a later list replaces the saved value.
	await store.update(dependent.id, { projectId, title: "Renamed", description: "", dependencyIds: [] });
	expect((await store.get(dependent.id))?.dependencyIds).toEqual([]);
	await store.update(dependent.id, { projectId, title: "Renamed", description: "", dependencyIds: [first.id] });
	expect((await store.get(dependent.id))?.dependencyIds).toEqual([first.id]);
	// An invalid list fails without changing the saved dependencies.
	await expect(
		store.update(dependent.id, {
			projectId,
			title: "Renamed",
			description: "",
			dependencyIds: [first.id, first.id],
		}),
	).rejects.toThrow("ticket-unavailable");
	expect((await store.get(dependent.id))?.dependencyIds).toEqual([first.id]);
	await expect(
		store.insert({ projectId, title: "Blocked", description: "", dependencyIds: [first.id, first.id] }, createdAt),
	).rejects.toThrow("ticket-unavailable");
	expect((await store.list()).map(({ id }) => id)).toEqual([first.id, second.id, dependent.id]);
});

test("legacy tickets tables gain a dependency column without losing existing rows", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ticket-deps-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "forge.sqlite");
	const db = new SqliteDatabase(path);
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	await db.transaction([
		{
			sql: "CREATE TABLE epics (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('EPIC-' || number) STORED UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL, createdAt TEXT NOT NULL)",
		},
		{
			sql: "CREATE TABLE tickets (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('TASK-' || number) STORED UNIQUE, epicId TEXT REFERENCES epics(id), title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'backlog', position INTEGER NOT NULL, createdAt TEXT NOT NULL, archivedAt TEXT, executionSettings TEXT)",
		},
		{
			sql: "INSERT INTO tickets(title,description,position,createdAt) VALUES ('Legacy','',1,?), ('Another','',2,?)",
			parameters: [createdAt, createdAt],
		},
	]);
	const store = new TicketStore(db);
	await store.initialize();
	await store.initialize();
	expect((await store.list()).map((ticket) => [ticket.id, ticket.dependencyIds])).toEqual([
		["TASK-1", undefined],
		["TASK-2", undefined],
	]);
	const created = await store.insert(
		{ projectId, title: "New", description: "", dependencyIds: ["TASK-1"] },
		createdAt,
	);
	expect(created.dependencyIds).toEqual(["TASK-1"]);
	await db.close();
	const reopened = new SqliteDatabase(path);
	cleanups.push(() => reopened.close());
	await reopened.initialize();
	const reopenedStore = new TicketStore(reopened);
	await reopenedStore.initialize();
	expect((await reopenedStore.get("TASK-1"))?.dependencyIds).toBeUndefined();
	expect((await reopenedStore.get(created.id))?.dependencyIds).toEqual(["TASK-1"]);
});

test("priorities default to P3, accept every wire value and survive unrelated edits and restarts", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ticket-priority-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "forge.sqlite");
	const db = new SqliteDatabase(path);
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	const store = new TicketStore(db);
	await store.initialize();
	await store.initialize();
	expect((await store.insert({ projectId, title: "Default", description: "" }, createdAt)).priority).toBe("P3");
	for (const priority of ["P0", "P1", "P2", "P3", "P4"] as const)
		expect(
			(await store.insert({ projectId, title: `Task ${priority}`, description: "", priority }, createdAt))
				.priority,
		).toBe(priority);
	expect((await store.list()).map(({ priority }) => priority)).toEqual(["P3", "P0", "P1", "P2", "P3", "P4"]);
	expect((await store.get("TASK-2"))?.priority).toBe("P0");
	await expect(
		store.insert({ projectId, title: "Invalid", description: "", priority: "P5" as "P3" }, createdAt),
	).rejects.toThrow("ticket-unavailable");
	// The constrained column rejects invalid values even when written outside the schema.
	await expect(db.run("UPDATE tickets SET priority='P5' WHERE id='TASK-1'")).rejects.toThrow(
		"Database operation failed",
	);
	expect((await store.get("TASK-1"))?.priority).toBe("P3");
	// Unrelated edits keep the saved priority.
	await store.update("TASK-2", { projectId, title: "Renamed", description: "Rescoped" });
	await store.updateSettings("TASK-2", { skipPlanning: true });
	await store.updateParent("TASK-2", null);
	await store.move("TASK-2", { status: "in-progress" });
	await store.archive("TASK-3", createdAt);
	expect((await store.get("TASK-2"))?.priority).toBe("P0");
	expect((await store.get("TASK-3"))?.priority).toBe("P1");
	await db.close();
	const reopened = new SqliteDatabase(path);
	cleanups.push(() => reopened.close());
	await reopened.initialize();
	const persisted = new TicketStore(reopened);
	await persisted.initialize();
	await persisted.initialize();
	expect((await persisted.list(true)).map(({ priority }) => priority)).toEqual(["P3", "P0", "P1", "P2", "P3", "P4"]);
	expect(
		(await persisted.insert({ projectId, title: "Critical", description: "", priority: "P0" }, createdAt)).priority,
	).toBe("P0");
});

test("legacy databases add the constrained priority column and default every existing row to P3", async () => {
	const db = new SqliteDatabase(":memory:");
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	await db.transaction([
		{
			sql: "CREATE TABLE tickets (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('TASK-' || number) STORED UNIQUE, epicId TEXT, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'backlog', position INTEGER NOT NULL, createdAt TEXT NOT NULL, archivedAt TEXT)",
		},
		{
			sql: "INSERT INTO tickets(epicId,title,description,position,createdAt,archivedAt) VALUES (NULL,'Legacy','',1,?,NULL), (NULL,'Legacy archived','',2,?,?)",
			parameters: [createdAt, createdAt, createdAt],
		},
	]);
	const store = new TicketStore(db);
	await store.initialize();
	await store.initialize();
	expect(await db.all("SELECT name FROM pragma_table_info('tickets') WHERE name='priority'")).toHaveLength(1);
	expect((await store.list(true)).map(({ priority }) => priority)).toEqual(["P3", "P3"]);
	expect(await db.all("PRAGMA foreign_key_check")).toEqual([]);
	await expect(db.run("UPDATE tickets SET priority='P5' WHERE id='TASK-1'")).rejects.toThrow(
		"Database operation failed",
	);
	const saved = await store.insert({ projectId, title: "Critical", description: "", priority: "P0" }, createdAt);
	expect(saved.priority).toBe("P0");
	expect((await store.list(true)).map(({ priority }) => priority)).toEqual(["P3", "P3", "P0"]);
	expect((await store.list()).map(({ priority }) => priority)).toEqual(["P3", "P0"]);
});

test("archived keyset pages, batch id reads, and epic-scoped child reads stay bounded on legacy indexes", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ticket-archive-page-"));
	const path = join(root, "forge.sqlite");
	const db = new SqliteDatabase(path);
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
		await projects.insert({ id: otherId, name: "Other", status: "ready", createdAt });
		// A legacy tickets table predates projectId; initialization must migrate and index it.
		await db.run(
			"CREATE TABLE tickets (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('TASK-' || number) STORED UNIQUE, epicId TEXT, title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'backlog', position INTEGER NOT NULL, createdAt TEXT NOT NULL, archivedAt TEXT)",
		);
		const store = new TicketStore(db);
		await store.initialize();
		await store.initialize();
		const indexes = (await db.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='tickets'")) as {
			name: string;
		}[];
		expect(indexes.map((row) => row.name)).toEqual(
			expect.arrayContaining(["tickets_active_list", "tickets_epic_active", "tickets_archive_project"]),
		);

		const epic = await new EpicStore(db).insert({ projectId, title: "Milestone" }, createdAt);
		for (let index = 0; index < 250; index++)
			await store.insert({ projectId, title: `T${index}`, description: "" }, createdAt);
		for (let index = 0; index < 10; index++)
			await store.insert({ projectId: otherId, title: `O${index}`, description: "" }, createdAt);
		for (const ticket of await store.list()) await store.archive(ticket.id, createdAt);

		// Archived pages cap at 100 and continue by numeric keyset until exhausted.
		const first = await store.archivedPage(projectId);
		expect(first.items).toHaveLength(100);
		expect(first.items.map(({ id }) => id)).toEqual(Array.from({ length: 100 }, (_, index) => `TASK-${index + 1}`));
		expect(first.nextCursor).toBe(100);
		const second = await store.archivedPage(projectId, first.nextCursor);
		expect(second.items.map(({ id }) => id)).toEqual(
			Array.from({ length: 100 }, (_, index) => `TASK-${index + 101}`),
		);
		expect(second.nextCursor).toBe(200);
		const third = await store.archivedPage(projectId, second.nextCursor);
		expect(third.items.map(({ id }) => id)).toEqual(
			Array.from({ length: 50 }, (_, index) => `TASK-${index + 201}`),
		);
		expect(third.nextCursor).toBeUndefined();
		expect(await store.archivedPage(projectId, Number.MAX_SAFE_INTEGER)).toEqual({ items: [] });
		// Project isolation keeps other archives out of every page.
		const other = await store.archivedPage(otherId);
		expect(other.items).toHaveLength(10);
		expect(other.items.every(({ projectId: project }) => project === otherId)).toBe(true);
		expect(other.nextCursor).toBeUndefined();

		// Batch id reads return the requested subset in numeric key order.
		const byKey = await store.listByIds(["TASK-7", "TASK-250", "TASK-100"]);
		expect(byKey.map(({ id }) => id)).toEqual(["TASK-7", "TASK-100", "TASK-250"]);
		expect(await store.listByIds([])).toEqual([]);

		// Epic-scoped child reads filter in SQL and honor the archive flag.
		const child = await store.insert({ projectId, title: "Child", description: "" }, createdAt);
		await store.update(child.id, { projectId, title: "Child", description: "", epicId: epic.id });
		await store.archive(child.id, createdAt);
		expect(await store.listByEpic(epic.id)).toEqual([]);
		expect((await store.listByEpic(epic.id, true)).map(({ id }) => id)).toEqual([child.id]);
		expect(await store.listByEpic("EPIC-404")).toEqual([]);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

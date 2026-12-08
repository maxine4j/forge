import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { afterEach, expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { EpicStore } from "../epics/epic-store.ts";
import { ProjectStore } from "../projects/project-store.ts";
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
	expect((await new EpicStore(db).list()).map((epic) => epic.projectId)).toEqual([projectId, projectId, otherId]);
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

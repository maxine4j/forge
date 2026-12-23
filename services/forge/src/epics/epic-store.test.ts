import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { TicketStore } from "../tickets/ticket-store.ts";
import { EpicStore } from "./epic-store.ts";

test("epic allocation survives concurrent stores and restart; foreign keys protect membership and atomic edits", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-epics-"));
	const path = join(root, "forge.sqlite");
	let db = new SqliteDatabase(path);
	const createdAt = "2026-11-03T00:00:00.000Z";
	try {
		await db.initialize();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const projects = new ProjectStore(db);
		await projects.initialize();
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
		const store = new EpicStore(db);
		await store.initialize();
		const tickets = new TicketStore(db);
		await tickets.initialize();
		const other = new EpicStore(db);
		const epics = await Promise.all(
			Array.from({ length: 20 }, (_, index) =>
				(index % 2 ? store : other).insert({ projectId, title: `Epic ${index}` }, createdAt),
			),
		);
		expect(new Set(epics.map((epic) => epic.id)).size).toBe(20);
		expect((await store.list()).map((epic) => epic.id)).toEqual(
			Array.from({ length: 20 }, (_, index) => `EPIC-${index + 1}`),
		);
		const ticket = await tickets.insert({ projectId, title: "Standalone", description: "" }, createdAt);
		expect(ticket).toMatchObject({ id: "TASK-1", epicId: null });
		await tickets.update(ticket.id, { projectId, title: "Assigned", description: "", epicId: "EPIC-1" });
		await expect(
			tickets.update(ticket.id, { projectId, title: "Must roll back", description: "", epicId: "EPIC-999" }),
		).rejects.toThrow("ticket-unavailable");
		expect(await tickets.get(ticket.id)).toMatchObject({ title: "Assigned", epicId: "EPIC-1" });
		await expect(db.run("DELETE FROM epics WHERE id=?", ["EPIC-1"])).rejects.toThrow();
		await db.close();
		db = new SqliteDatabase(path);
		await db.initialize();
		const reopened = new EpicStore(db);
		await reopened.initialize();
		expect((await reopened.insert({ projectId, title: "After restart" }, createdAt)).id).toBe("EPIC-21");
		expect(await new TicketStore(db).get(ticket.id)).toMatchObject({ epicId: "EPIC-1" });
		await expect(reopened.update("EPIC-999", { title: "Missing" })).rejects.toThrow("epic-not-found");
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

const createdAt = "2026-11-03T00:00:00.000Z";
const projectId = "123e4567-e89b-42d3-a456-426614174000";

const openStore = async (path: string) => {
	const db = new SqliteDatabase(path);
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
	const tickets = new TicketStore(db);
	await tickets.initialize();
	const store = new EpicStore(db);
	await store.initialize();
	return { db, store, tickets };
};

test("legacy databases migrate to the nullable archive column and survive repeat initialization", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-epics-legacy-"));
	const path = join(root, "forge.sqlite");
	const db = new SqliteDatabase(path);
	try {
		await db.initialize();
		await db.run(
			"CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL, createdAt TEXT NOT NULL, source TEXT)",
		);
		await db.run("INSERT INTO projects(id,name,status,createdAt) VALUES(?, 'Project', 'ready', ?)", [
			projectId,
			createdAt,
		]);
		await db.run(
			"CREATE TABLE epics (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('EPIC-' || number) STORED UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL, createdAt TEXT NOT NULL, projectId TEXT REFERENCES projects(id))",
		);
		await db.run("INSERT INTO epics(title,description,createdAt,projectId) VALUES('Legacy','Scope',?,?)", [
			createdAt,
			projectId,
		]);
		const store = new EpicStore(db);
		await store.initialize();
		await store.initialize();
		expect(await store.list()).toEqual([
			{ id: "EPIC-1", title: "Legacy", description: "Scope", projectId, createdAt },
		]);
		expect(await store.get("EPIC-1")).toMatchObject({ id: "EPIC-1" });
		await db.close();
		const reopened = new SqliteDatabase(path);
		await reopened.initialize();
		const store2 = new EpicStore(reopened);
		await store2.initialize();
		expect((await store2.list(true)).map((epic) => epic.id)).toEqual(["EPIC-1"]);
		await reopened.close();
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("archive hides the epic and its children, stays idempotent, and preserves earlier stamps", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-epics-archive-"));
	const path = join(root, "forge.sqlite");
	let db: SqliteDatabase | undefined;
	try {
		const opened = await openStore(path);
		db = opened.db;
		const { store, tickets } = opened;
		const epic = await store.insert({ projectId, title: "Archived", description: "" }, createdAt);
		await store.insert({ projectId, title: "Other", description: "" }, createdAt);
		const child = await tickets.insert({ projectId, title: "Child", description: "" }, createdAt);
		await tickets.update(child.id, { projectId, title: "Child", description: "", epicId: epic.id });
		const archivedAt = "2026-11-04T00:00:00.000Z";
		await store.archive(epic.id, archivedAt);
		await store.archive(epic.id, "2026-11-05T00:00:00.000Z");
		expect((await store.list()).map((value) => value.id)).toEqual(["EPIC-2"]);
		const inclusive = await store.list(true);
		expect(inclusive.map((value) => value.id)).toEqual(["EPIC-1", "EPIC-2"]);
		expect(inclusive[0]).toMatchObject({ id: "EPIC-1", archivedAt });
		expect(inclusive[1]).not.toHaveProperty("archivedAt");
		expect(await store.get(epic.id)).toMatchObject({ id: "EPIC-1", archivedAt });
		expect(await tickets.get(child.id)).toMatchObject({ id: child.id, epicId: epic.id, archivedAt });
		await expect(store.update(epic.id, { title: "Edited after archive", description: "" })).rejects.toThrow(
			"epic-not-found",
		);
		await db.run("UPDATE epics SET archivedAt=NULL WHERE id=?", [epic.id]);
		await db.run("UPDATE tickets SET archivedAt=NULL WHERE id=?", [child.id]);
		const earlier = "2026-11-02T00:00:00.000Z";
		await tickets.archive(child.id, earlier);
		await store.archive(epic.id, archivedAt);
		expect(await tickets.get(child.id)).toMatchObject({ archivedAt: earlier });
		await db.close();
		const reopened = new SqliteDatabase(path);
		await reopened.initialize();
		db = reopened;
		expect(await new EpicStore(reopened).get(epic.id)).toMatchObject({ archivedAt });
	} finally {
		await db?.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("archive rolls back entirely when a child write fails", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-epics-rollback-"));
	const path = join(root, "forge.sqlite");
	let db!: SqliteDatabase;
	try {
		({ db } = await openStore(path));
		const store = new EpicStore(db);
		const tickets = new TicketStore(db);
		const epic = await store.insert({ projectId, title: "Blocked", description: "" }, createdAt);
		const child = await tickets.insert({ projectId, title: "Child", description: "" }, createdAt);
		await tickets.update(child.id, { projectId, title: "Child", description: "", epicId: epic.id });
		await db.run(
			"CREATE TRIGGER block_ticket_archive BEFORE UPDATE ON tickets WHEN NEW.archivedAt IS NOT NULL BEGIN SELECT RAISE(ABORT,'blocked child'); END",
		);
		await expect(store.archive(epic.id, "2026-11-04T00:00:00.000Z")).rejects.toThrow("epic-unavailable");
		expect(await store.get(epic.id)).not.toHaveProperty("archivedAt");
		expect(await tickets.get(child.id)).not.toHaveProperty("archivedAt");
		await db.run("DROP TRIGGER block_ticket_archive");
		await store.archive(epic.id, "2026-11-04T00:00:00.000Z");
		expect(await store.get(epic.id)).toMatchObject({ archivedAt: "2026-11-04T00:00:00.000Z" });
		expect(await tickets.get(child.id)).toMatchObject({ archivedAt: "2026-11-04T00:00:00.000Z" });
	} finally {
		await db?.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("childCounts groups unarchived children in one read and archivedPage keyset-pages each project", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-epics-counts-"));
	const path = join(root, "forge.sqlite");
	let opened: SqliteDatabase | undefined;
	let store!: EpicStore;
	let tickets!: TicketStore;
	try {
		({ db: opened, store, tickets } = await openStore(path));
		const otherProjectId = "123e4567-e89b-42d3-a456-426614174001";
		const projects = new ProjectStore(opened);
		await projects.insert({ id: otherProjectId, name: "Other", status: "ready", createdAt });
		const first = await store.insert({ projectId, title: "First", description: "" }, createdAt);
		const empty = await store.insert({ projectId, title: "Empty", description: "" }, createdAt);
		const archivedEpic = await store.insert({ projectId, title: "Archived", description: "" }, createdAt);
		const otherEpic = await store.insert({ projectId: otherProjectId, title: "Other", description: "" }, createdAt);
		const child = async (epicId: string, project = projectId) => {
			const ticket = await tickets.insert({ projectId: project, title: "Child", description: "" }, createdAt);
			await tickets.update(ticket.id, { projectId: project, title: "Child", description: "", epicId });
			return ticket;
		};
		await child(first.id);
		const inProgress = await child(first.id);
		await tickets.move(inProgress.id, { status: "in-progress" });
		const done = await child(first.id);
		await tickets.move(done.id, { status: "done" });
		await child(otherEpic.id, otherProjectId);
		const removed = await child(archivedEpic.id);
		await tickets.archive(removed.id, createdAt);
		const counts = await store.childCounts();
		expect(counts.get(first.id)).toEqual({ backlog: 1, todo: 0, "in-progress": 1, done: 1 });
		expect(counts.get(otherEpic.id)).toEqual({ backlog: 1, todo: 0, "in-progress": 0, done: 0 });
		// Empty epics and epics whose children are all archived have no group to zero-fill.
		expect(counts.has(empty.id)).toBe(false);
		expect(counts.has(archivedEpic.id)).toBe(false);

		// Archived epics page per project in numeric key order with a terminating cursor.
		for (let index = 0; index < 150; index++) {
			const epic = await store.insert({ projectId, title: `Bulk ${index}` }, createdAt);
			await store.archive(epic.id, createdAt);
		}
		for (let index = 0; index < 5; index++) {
			const epic = await store.insert({ projectId: otherProjectId, title: `Other ${index}` }, createdAt);
			await store.archive(epic.id, createdAt);
		}
		const firstPage = await store.archivedPage(projectId);
		expect(firstPage.items).toHaveLength(100);
		expect(firstPage.items.map((epic) => epic.id)).toEqual(
			Array.from({ length: 100 }, (_, index) => `EPIC-${index + 5}`),
		);
		expect(firstPage.nextCursor).toBe(104);
		const secondPage = await store.archivedPage(projectId, firstPage.nextCursor);
		expect(secondPage.items).toHaveLength(50);
		expect(secondPage.nextCursor).toBeUndefined();
		const otherPage = await store.archivedPage(otherProjectId);
		expect(otherPage.items.map((epic) => epic.id)).toEqual([
			"EPIC-155",
			"EPIC-156",
			"EPIC-157",
			"EPIC-158",
			"EPIC-159",
		]);
		expect(otherPage.nextCursor).toBeUndefined();
		expect(await store.archivedPage(projectId, Number.MAX_SAFE_INTEGER)).toEqual({ items: [] });
		const byKey = await store.listByIds([first.id, "EPIC-404", archivedEpic.id]);
		expect(byKey.map((epic) => epic.id)).toEqual([first.id, archivedEpic.id]);
		expect(await store.listByIds([])).toEqual([]);
		// Legacy-safe indexes exist for the active list and archive cursor reads.
		const indexes = (await opened.all(
			"SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='epics'",
		)) as { name: string }[];
		expect(indexes.map((row) => row.name)).toEqual(
			expect.arrayContaining(["epics_active_list", "epics_archive_project"]),
		);
	} finally {
		await opened?.close();
		await rm(root, { recursive: true, force: true });
	}
});

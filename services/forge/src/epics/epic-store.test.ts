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

import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { normalizeChatExcerpt, NotificationStore, workflowNotificationKeys } from "./notification-store.ts";

test("additive metadata bootstrap preserves time across restart and gives recurring conditions new identities", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-notifications-"));
	let database = new SqliteDatabase(join(root, "db.sqlite"));
	let at = "2026-11-14T01:00:00.000Z";
	try {
		await database.initialize();
		await database.run(
			"CREATE TABLE ticket_notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, condition TEXT NOT NULL, at TEXT NOT NULL, UNIQUE(source,condition))",
		);
		let store = new NotificationStore(database, () => new Date(at));
		await store.initialize();
		await store.sync("workflow:TASK-1", ["failed:attempt-1"]);
		await store.archive((await store.read())[0]!.id);
		const original = await store.read();
		expect(original[0]!.archivedAt).toBe(at);
		at = "2026-11-14T02:00:00.000Z";
		await store.archive(original[0]!.id);
		await store.initialize();
		await store.sync("workflow:TASK-1", ["failed:attempt-1"]);
		expect(await store.read()).toEqual(original);
		await database.close();
		database = new SqliteDatabase(join(root, "db.sqlite"));
		await database.initialize();
		store = new NotificationStore(database, () => new Date(at));
		await store.initialize();
		await store.sync("workflow:TASK-1", ["failed:attempt-1"]);
		expect(await store.read()).toEqual(original);
		await store.sync("workflow:TASK-1", []);
		expect(await store.read()).toEqual([]);
		await store.sync("workflow:TASK-1", ["failed:attempt-1"]);
		const recurring = (await store.read())[0]!;
		expect(recurring.id).not.toBe(original[0]!.id);
		expect(recurring.at).toBe(at);
		expect(recurring.archivedAt).toBeNull();
		await store.archive(original[0]!.id);
		expect((await store.read())[0]!.archivedAt).toBeNull();
		await store.sync("agent:one", ["approval-handle-1", "questions-handle-2"]);
		await store.sync("agent:one", ["questions-handle-2"]);
		expect((await store.read()).some((item) => item.condition === "approval-handle-1")).toBe(false);
		expect((await store.read()).filter((item) => item.source === "agent:one")).toHaveLength(1);
	} finally {
		await database.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("workflow identities distinguish revisions and attempts and clear resolved conditions", () => {
	const job = {
		ticketId: "TASK-1",
		phase: "planning" as const,
		state: "idle" as const,
		mergeAttempts: 0,
		plan: { revision: 1, text: "Plan" },
	};
	expect(workflowNotificationKeys(job)).toEqual(["plan:1"]);
	expect(workflowNotificationKeys(job, "backlog")).toEqual([]);
	expect(workflowNotificationKeys({ ...job, plan: { ...job.plan, revision: 2 } })).toEqual(["plan:2"]);
	expect(workflowNotificationKeys({ ...job, approvedRevision: 1 })).toEqual([]);
	expect(workflowNotificationKeys({ ...job, state: "queued" })).toEqual([]);
	expect(workflowNotificationKeys({ ...job, state: "failed", turnId: "one" })).not.toEqual(
		workflowNotificationKeys({ ...job, state: "failed", turnId: "two" }),
	);
	expect(workflowNotificationKeys({ ...job, state: "resetting", resetError: "Busy" })).toHaveLength(1);
});

test("chat completion rows migrate additively, deduplicate by turn and preserve decisions across restart", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-notifications-"));
	const excerptRows = (database: SqliteDatabase) =>
		database.all(
			"SELECT source, condition, at, archivedAt, excerpt FROM ticket_notifications ORDER BY id",
		) as Promise<Record<string, string | null>[]>;
	let database = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await database.initialize();
		// Preserve an archived occurrence when adding the excerpt column.
		await database.run(
			"CREATE TABLE ticket_notifications (id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, condition TEXT NOT NULL, at TEXT NOT NULL, archivedAt TEXT, UNIQUE(source,condition))",
		);
		await database.run("INSERT INTO ticket_notifications(source,condition,at,archivedAt) VALUES(?,?,?,?)", [
			"chat-completion:chat-2",
			"turn-2",
			"2026-11-14T01:30:00.000Z",
			"2026-11-14T01:30:00.000Z",
		]);
		const store = new NotificationStore(database, () => new Date("2026-11-14T03:00:00.000Z"));
		await store.initialize();
		await store.sync("workflow:TASK-1", ["failed:attempt-1"]);
		await store.archive((await store.read()).find((item) => item.source === "workflow:TASK-1")!.id);
		expect((await store.read()).find((item) => item.source === "workflow:TASK-1")).toMatchObject({
			condition: "failed:attempt-1",
			at: "2026-11-14T03:00:00.000Z",
			archivedAt: "2026-11-14T03:00:00.000Z",
		});
		await store.recordChatCompletion("chat-1", "turn-1", "2026-11-14T01:00:00.000Z", {
			kind: "deliver",
			excerpt: "First answer",
		});
		await store.recordChatCompletion("chat-1", "turn-1", "2026-11-14T02:00:00.000Z", { kind: "suppress" });
		await store.recordChatCompletion("chat-2", "turn-2", "2026-11-14T02:00:00.000Z", { kind: "deliver" });
		// Unrelated request cleanup must not evict chat completion rows.
		await store.sync("workflow:TASK-1", []);
		const rows = await excerptRows(database);
		expect(rows).toHaveLength(2);
		expect(rows[1]).toEqual({
			source: "chat-completion:chat-1",
			condition: "turn-1",
			at: "2026-11-14T01:00:00.000Z",
			archivedAt: null,
			excerpt: "First answer",
		});
		expect(rows[0]).toEqual({
			source: "chat-completion:chat-2",
			condition: "turn-2",
			at: "2026-11-14T01:30:00.000Z",
			archivedAt: "2026-11-14T01:30:00.000Z",
			excerpt: null,
		});
		await database.close();
		database = new SqliteDatabase(join(root, "db.sqlite"));
		await database.initialize();
		const restarted = new NotificationStore(database, () => new Date("2026-11-14T04:00:00.000Z"));
		await restarted.initialize();
		expect(await excerptRows(database)).toEqual(rows);
		await restarted.recordChatCompletion("chat-1", "turn-1", "2026-11-14T04:00:00.000Z", {
			kind: "deliver",
			excerpt: "Later answer",
		});
		expect(await excerptRows(database)).toEqual(rows);
	} finally {
		await database.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("chat completion excerpts normalize control characters, whitespace and Unicode length", () => {
	expect(normalizeChatExcerpt("  hello\u0000\u0007  world\n\n\tdone  ")).toBe("hello world done");
	expect(normalizeChatExcerpt(undefined)).toBe("Response complete");
	expect(normalizeChatExcerpt("   ")).toBe("Response complete");
	expect(normalizeChatExcerpt("\u0000\u0001\u0002")).toBe("Response complete");
	const bounded = normalizeChatExcerpt("\u{1F600}".repeat(300));
	expect(Array.from(bounded)).toHaveLength(240);
	expect(bounded.endsWith("…")).toBe(true);
	expect(Array.from(normalizeChatExcerpt("\u{1F600}".repeat(240)))).toHaveLength(240);
});

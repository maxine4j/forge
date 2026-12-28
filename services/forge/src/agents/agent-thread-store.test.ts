import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { defaultMaxHandoffs } from "@forge/contracts/model-providers";
import { expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { NotificationStore } from "../tickets/notification-store.ts";
import { WorkspaceStore } from "../workspaces/workspace-store.ts";
import { AgentThreadStore, legacyStandaloneProviderId } from "./agent-thread-store.ts";

test("identifies legacy routing only when exactly one provider matches", () => {
	const routing = { kind: "ollama", endpoint: "http://local/v1", model: "local" } as const;
	const provider = {
		id: "123e4567-e89b-42d3-a456-426614174011",
		kind: "ollama",
		endpoint: routing.endpoint,
		name: "Local",
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: defaultMaxHandoffs,
	} as const;
	expect(legacyStandaloneProviderId(routing, [provider])).toBe(provider.id);
	expect(legacyStandaloneProviderId(routing, [provider, { ...provider, retired: true, id: "old" }])).toBeUndefined();
	expect(legacyStandaloneProviderId(undefined, [provider])).toBeUndefined();
});

test("resolves roles from current and previous workflow thread associations", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-agent-roles-"));
	const db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const store = new AgentThreadStore(db);
		expect(await store.role("old")).toBeUndefined();
		await db.run("CREATE TABLE ticket_workflows (record TEXT NOT NULL)");
		await db.run("INSERT INTO ticket_workflows VALUES (?)", [
			JSON.stringify({ plannerId: "planner", implementerId: "current", previousImplementerIds: ["old"] }),
		]);
		expect(await store.role("planner")).toBe("planning");
		expect(await store.role("current")).toBe("implementation");
		expect(await store.role("old")).toBe("implementation");
		expect(await store.role("missing")).toBeUndefined();
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("persists thread identities and approvals; startup makes execution uncertain and invalidates requests", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-agents-"));
	const path = join(root, "db.sqlite");
	let db = new SqliteDatabase(path);
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const id = "123e4567-e89b-42d3-a456-426614174000";
		const createdAt = "2026-11-03T00:00:00.000Z";
		await projects.insert({ id, name: "Project", status: "ready", createdAt });
		const workspaces = new WorkspaceStore(db);
		await workspaces.initialize();
		await workspaces.insert({
			id,
			projectId: id,
			name: "Chat",
			branch: `forge/workspace/${id}`,
			status: "ready",
			createdAt,
		});
		let notifications = new NotificationStore(db, () => new Date(createdAt));
		await notifications.initialize();
		let store = new AgentThreadStore(db, notifications);
		await store.initialize();
		const record = {
			managed: true,
			id,
			projectId: id,
			workspaceId: id,
			title: "Chat",
			status: "running" as const,
			codexId: "codex-id",
			provider: { kind: "ollama" as const, endpoint: "http://ollama.internal/v1", model: "local:latest" },
			turnId: "turn",
			createdAt,
			requests: [{ id: "request", kind: "file" as const, description: "Edit", questions: [] }],
		};
		await store.insert(record);
		const standalone = {
			...record,
			managed: false,
			id: "123e4567-e89b-42d3-a456-426614174010",
			capacityProviderId: "123e4567-e89b-42d3-a456-426614174011",
		};
		expect(await store.list(id)).toEqual([]);
		await store.insert(standalone);
		expect(await store.list(id)).toEqual([standalone]);
		await store.archive(standalone.id);
		expect(await store.archived(id)).toEqual([standalone.id]);
		await store.touch(standalone.id, "2026-11-04T00:00:00.000Z");
		expect(await store.interactions(id)).toEqual({ [standalone.id]: "2026-11-04T00:00:00.000Z" });
		const pending = await notifications.read();
		expect(pending.map(({ source }) => source)).toEqual([`agent:${id}`, `agent:${standalone.id}`]);
		await db.close();
		db = new SqliteDatabase(path);
		await db.initialize();
		notifications = new NotificationStore(db, () => new Date("2026-11-14T00:00:00.000Z"));
		await notifications.initialize();
		store = new AgentThreadStore(db, notifications);
		await store.initialize();
		expect(await store.archived(id)).toEqual([standalone.id]);
		expect(await store.interactions(id)).toEqual({ [standalone.id]: "2026-11-04T00:00:00.000Z" });
		await store.update(standalone);
		expect(await store.archived(id)).toEqual([standalone.id]);
		expect(await store.get(id)).toEqual(record);
		expect(await notifications.read()).toEqual(pending);
		await store.recover();
		expect(await store.countClaims(standalone.capacityProviderId)).toBe(1);
		expect(await store.countClaims(id)).toBe(0);
		expect(await store.get(standalone.id)).toMatchObject({ status: "uncertain" });
		await store.update({ ...standalone, status: "interrupted", capacityProviderId: undefined, requests: [] });
		expect(await store.countClaims(standalone.capacityProviderId)).toBe(0);
		expect(await notifications.read()).toEqual([]);
		expect(await store.get(id)).toEqual({ ...record, status: "uncertain", requests: [] });
		await store.update({ ...record, status: "completed", requests: [] });
		await store.recover();
		expect((await store.get(id))?.status).toBe("completed");
		expect(await store.get("missing")).toBeUndefined();
		await expect(store.update({ ...record, id: "123e4567-e89b-42d3-a456-426614174001" })).rejects.toThrow(
			"agent-not-found",
		);
		await db.run(
			`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1001)
			 INSERT INTO agent_threads(id,projectId,workspaceId,record)
			 SELECT printf('123e4567-e89b-42d3-a456-%012d',i), ?, ?,
			        json_set(?, '$.id', printf('123e4567-e89b-42d3-a456-%012d',i), '$.status', 'uncertain')
			 FROM n`,
			[id, id, JSON.stringify({ ...record, requests: [] })],
		);
		const candidateIds = new Set(
			Array.from({ length: 500 }, (_, i) => `123e4567-e89b-42d3-a456-${String(i + 1).padStart(12, "0")}`),
		);
		await store.update({ ...standalone, status: "uncertain", requests: [] });
		const recovery = await store.listForRecovery(candidateIds);
		expect(new Set(recovery.map(({ id }) => id))).toEqual(new Set([...candidateIds, standalone.id]));
		expect(recovery).toHaveLength(501);
		expect((await store.list(id)).map((thread) => thread.id)).toEqual([standalone.id]);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

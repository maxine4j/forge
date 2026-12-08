import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import Router from "@koa/router";
import { expect, test, vi } from "vitest";

import { AccessService } from "../../src/auth/access-service.ts";
import type { Actor } from "../../src/auth/types.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { BoardSettingsRouter } from "../../src/tickets/board-settings-router.ts";
import { BoardSettingsService, ProjectBoardSettingsService } from "../../src/tickets/board-settings-service.ts";
import { BoardSettingsStore } from "../../src/tickets/board-settings-store.ts";

test("upgrades legacy board settings with auto sync disabled", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-board-migration-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	try {
		await db.initialize();
		await db.run(
			"CREATE TABLE board_settings (id INTEGER PRIMARY KEY, dispatch TEXT NOT NULL, maxAgents INTEGER NOT NULL)",
		);
		await db.run("INSERT INTO board_settings VALUES (1, 'paused', 3)");
		const store = new BoardSettingsStore(db);
		await store.initialize();
		await store.initialize();
		expect(await store.load()).toEqual({ dispatch: "paused", maxInProgressTickets: 3, autoSyncMain: false });
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("owner can adjust and persist board dispatch and stop active agents", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-board-settings-"));
	const path = join(root, "forge.sqlite");
	let db = new SqliteDatabase(path);
	const access = new AccessService({ owner: "owner", origin: "https://forge.example" });
	const agents = { stopAll: vi.fn(async () => ({ requested: 2, recovered: 1, failed: 1 })) };
	const wake = vi.fn();
	const projectId = "123e4567-e89b-42d3-a456-426614174000";
	const secondProject = "123e4567-e89b-42d3-a456-426614174001";
	const workflow = { path: ".github/workflows/ci.yml", name: "CI" };
	let available = true;
	const settingsService = async () => {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		for (const [index, id] of [projectId, secondProject].entries()) {
			if (!(await projects.get(id)))
				await projects.insert({
					id,
					name: `Project ${index}`,
					status: "ready",
					createdAt: new Date().toISOString(),
				});
		}
		const store = new BoardSettingsStore(db);
		await store.initialize();
		const service = new BoardSettingsService(store, agents, access, wake);
		await service.initialize();
		const projectSettings = new ProjectBoardSettingsService(
			store,
			{ requiredWorkflows: async () => ({ workflows: available ? [workflow] : [], unavailableReason: null }) },
			access,
			(operation) => operation(),
			wake,
		);
		return new BoardSettingsRouter(service, projectSettings);
	};
	const servers: ReturnType<typeof createServer>[] = [];
	const listen = async (router: BoardSettingsRouter) => {
		const app = new HttpApplication({ create: () => new Router<{ actor: Actor }>() }, access);
		const server = createServer(app.create([router]).callback());
		servers.push(server);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No listener");
		return (suffix = "", method = "GET", body?: unknown, origin = "https://forge.example", user = "owner") =>
			fetch(
				`http://127.0.0.1:${address.port}/api${suffix.startsWith("/projects/") ? suffix : `/board/settings${suffix}`}`,
				{
					method,
					headers: { "x-webauth-user": user, origin, "content-type": "application/json" },
					...(body === undefined ? {} : { body: JSON.stringify(body) }),
				},
			);
	};
	try {
		const request = await listen(await settingsService());
		const defaults = await request();
		expect(defaults.status).toBe(200);
		expect(await defaults.json()).toEqual({
			dispatch: "running",
			maxInProgressTickets: 3,
			autoSyncMain: false,
		});
		expect((await request("", "GET", undefined, undefined, "guest")).status).toBe(403);
		expect((await request("/stop", "POST", undefined, "https://elsewhere.example")).status).toBe(403);
		expect((await request("", "PATCH", { maxAgents: 2 })).status).toBe(400);
		expect((await request("", "PATCH", { dispatch: "stopped" })).status).toBe(400);
		for (const body of [
			{ maxInProgressTickets: 0 },
			{ maxInProgressTickets: -1 },
			{ maxInProgressTickets: 1.5 },
			{ maxInProgressTickets: "3" },
			{ maxInProgressTickets: 5, unknown: 1 },
		])
			expect((await request("", "PATCH", body)).status).toBe(400);
		expect((await request("", "PATCH", { autoSyncMain: "true" })).status).toBe(400);
		expect((await request("", "PATCH", { autoSyncMain: true }, "https://elsewhere.example")).status).toBe(403);
		expect((await request("", "PATCH", { autoSyncMain: true }, undefined, "guest")).status).toBe(403);
		expect(await (await request("", "PATCH", { autoSyncMain: true })).json()).toEqual({
			dispatch: "running",
			maxInProgressTickets: 3,
			autoSyncMain: true,
		});
		expect(agents.stopAll).not.toHaveBeenCalled();
		expect(await (await request("", "PATCH", { dispatch: "paused" })).json()).toEqual({
			dispatch: "paused",
			maxInProgressTickets: 3,
			autoSyncMain: true,
		});
		expect(wake).toHaveBeenCalledOnce();
		expect(await (await request("/stop", "POST")).json()).toEqual({
			settings: { dispatch: "stopped", maxInProgressTickets: 3, autoSyncMain: true },
			requested: 2,
			recovered: 1,
			failed: 1,
		});
		expect(agents.stopAll).toHaveBeenCalledWith({ username: "owner" });
		expect(await (await request("", "PATCH", { maxInProgressTickets: 5 })).json()).toEqual({
			dispatch: "stopped",
			maxInProgressTickets: 5,
			autoSyncMain: true,
		});
		const projectPath = `/projects/${projectId}/board/settings`;
		const otherPath = `/projects/${secondProject}/board/settings`;
		const selection = { requiredWorkflowPath: workflow.path };
		expect(await (await request(projectPath)).json()).toEqual({
			requiredWorkflowPath: null,
			workflows: [workflow],
			unavailableReason: null,
		});
		expect((await request(projectPath, "GET", undefined, undefined, "guest")).status).toBe(403);
		expect((await request(projectPath, "PATCH", selection, "https://elsewhere.example")).status).toBe(403);
		expect(
			(await request(projectPath, "PATCH", { requiredWorkflowPath: ".github/workflows/review.yml" })).status,
		).toBe(400);
		expect((await request(projectPath, "PATCH", selection)).status).toBe(200);
		expect(await (await request(otherPath)).json()).toMatchObject({ requiredWorkflowPath: null });

		// Reopen the old schema with a persisted dispatch choice and no limit column.
		await db.run("ALTER TABLE board_settings ADD COLUMN maxAgents INTEGER NOT NULL DEFAULT 3");
		await db.run("ALTER TABLE board_settings DROP COLUMN maxInProgressTickets");
		await db.close();
		db = new SqliteDatabase(path);
		const afterRestart = await listen(await settingsService());
		expect(await (await afterRestart(projectPath)).json()).toMatchObject(selection);
		available = false;
		expect((await afterRestart(projectPath, "PATCH", selection)).status).toBe(400);
		expect(await (await afterRestart(projectPath)).json()).toMatchObject({
			...selection,
			workflows: [],
			unavailableReason: expect.stringContaining("saved workflow"),
		});
		expect(await (await afterRestart(projectPath, "PATCH", { requiredWorkflowPath: null })).json()).toEqual({
			requiredWorkflowPath: null,
			workflows: [],
			unavailableReason: null,
		});
		expect(await (await afterRestart()).json()).toEqual({
			dispatch: "stopped",
			maxInProgressTickets: 3,
			autoSyncMain: true,
		});
		expect(await db.all("SELECT name FROM pragma_table_info('board_settings')")).toEqual([
			{ name: "id" },
			{ name: "dispatch" },
			{ name: "autoSyncMain" },
			{ name: "maxInProgressTickets" },
		]);
		wake.mockClear();
		expect(await (await afterRestart("", "PATCH", { dispatch: "running" })).json()).toEqual({
			dispatch: "running",
			maxInProgressTickets: 3,
			autoSyncMain: true,
		});
		expect(await (await afterRestart("", "PATCH", { autoSyncMain: false })).json()).toEqual({
			dispatch: "running",
			maxInProgressTickets: 3,
			autoSyncMain: false,
		});
		expect(wake).toHaveBeenCalledOnce();
		expect(await (await afterRestart("", "PATCH", { maxInProgressTickets: 4 })).json()).toEqual({
			dispatch: "running",
			maxInProgressTickets: 4,
			autoSyncMain: false,
		});
		await db.close();
		db = new SqliteDatabase(path);
		const persisted = await listen(await settingsService());
		expect(await (await persisted()).json()).toEqual({
			dispatch: "running",
			maxInProgressTickets: 4,
			autoSyncMain: false,
		});
	} finally {
		await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import * as files from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { expect, test, vi } from "vitest";

import { AccountProcess } from "../../src/accounts/account-process.ts";
import { CodexConnection } from "../../src/accounts/codex-connection.ts";
import { AgentExecutionTracker } from "../../src/agents/agent-execution-tracker.ts";
import { AgentService } from "../../src/agents/agent-service.ts";
import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import { AgentError } from "../../src/agents/errors.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import { CodexAgentClient } from "../../src/codex/codex-agent-client.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { releaseProviderConcurrencyLocks } from "../../src/model-providers/provider-concurrency-locks.ts";
import { ProjectService } from "../../src/projects/project-service.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { GitDiffClient } from "../../src/repositories/git-diff-client.ts";
import { GitTransport } from "../../src/repositories/git-transport.ts";
import { RepositoryClient } from "../../src/repositories/repository-client.ts";
import { WorkspaceClient } from "../../src/workspaces/workspace-client.ts";
import { WorkspaceDiffClient } from "../../src/workspaces/workspace-diff-client.ts";
import { WorkspaceService } from "../../src/workspaces/workspace-service.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

test("released chat claims survive stale writes and restart, and can be acquired again", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-claim-release-"));
	const path = join(root, "forge.sqlite");
	let db = new SqliteDatabase(path);
	await db.initialize();
	try {
		await db.run("CREATE TABLE projects (id TEXT PRIMARY KEY)");
		await db.run("CREATE TABLE workspaces (id TEXT PRIMARY KEY)");
		await db.run("CREATE TABLE ticket_workflows (record TEXT NOT NULL)");
		const projectId = randomUUID();
		const workspaceId = randomUUID();
		const providerId = randomUUID();
		await db.run("INSERT INTO projects VALUES (?)", [projectId]);
		await db.run("INSERT INTO workspaces VALUES (?)", [workspaceId]);
		let store = new AgentThreadStore(db);
		await store.initialize();
		const stale = {
			id: randomUUID(),
			projectId,
			workspaceId,
			title: "Chat",
			createdAt: new Date().toISOString(),
			status: "running" as const,
			requests: [],
			capacityProviderId: providerId,
		};
		await store.insert(stale);
		await releaseProviderConcurrencyLocks(db, providerId);
		await store.update(stale);
		expect(await store.get(stale.id)).toMatchObject({ status: "running", capacityClaimReleased: true });
		expect((await store.get(stale.id))?.capacityProviderId).toBeUndefined();
		await db.close();
		db = new SqliteDatabase(path);
		await db.initialize();
		store = new AgentThreadStore(db);
		await store.recover();
		expect(await store.get(stale.id)).toMatchObject({ status: "uncertain", capacityClaimReleased: true });
		const resolveProvider = vi.fn(async () => providerId);
		const reconcile = vi.fn(async () => ({ state: "inactive" as const }));
		const client = { subscribe: () => () => {}, reconcile } as unknown as ConstructorParameters<
			typeof AgentService
		>[1];
		const projects = { list: async () => [{ id: projectId }] } as unknown as ConstructorParameters<
			typeof AgentService
		>[3];
		const service = new AgentService(
			store,
			client,
			{} as ConstructorParameters<typeof AgentService>[2],
			projects,
			new AccessService({ owner: "owner", origin: "https://forge.example" }),
			randomUUID,
			() => new Date(),
			new AgentExecutionTracker(),
			undefined,
			undefined,
			undefined,
			true,
			undefined,
			{
				serialize: async (operation) => operation(),
				providerId: resolveProvider,
				check: async () => ({ available: true }),
			},
		);
		await service.seed({ username: "owner" });
		expect(resolveProvider).not.toHaveBeenCalled();
		await service.recover({ username: "owner" });
		expect(reconcile).toHaveBeenCalledOnce();
		expect(await store.get(stale.id)).toMatchObject({ status: "interrupted", capacityClaimReleased: true });
		await service.shutdown();
		await store.update({ ...stale, status: "creating" }, undefined, true);
		expect(await store.get(stale.id)).toMatchObject({ capacityProviderId: providerId, status: "creating" });
		expect((await store.get(stale.id))?.capacityClaimReleased).toBeUndefined();
		await store.update({ ...stale, status: "creating", capacityClaimReleased: true });
		expect((await store.get(stale.id))?.capacityClaimReleased).toBeUndefined();
	} finally {
		await db.close();
		await files.rm(root, { recursive: true, force: true });
	}
});

test("real Git/SQLite and a stdio peer run concurrent agents only in owned worktrees and retain interrupted intent", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-agent-integration-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	const git = new GitTransport();
	const executable = join(root, "agent-peer");
	await files.writeFile(
		executable,
		`#!${process.execPath}\n${await files.readFile(fileURLToPath(new URL("../fixtures/agent-peer.mjs", import.meta.url)))}`,
		{ mode: 0o700 },
	);
	const connection = new CodexConnection(
		new AccountProcess(
			{
				dataDirectory: root,
				path: process.env["PATH"] ?? "",
				codexExecutable: executable,
				githubExecutable: "gh",
			},
			sleep,
		),
		sleep,
	);
	let agents: AgentService | undefined;
	try {
		await db.initialize();
		const access = new AccessService({ owner: "owner", origin: "https://forge.example" });
		const owner = { username: "owner" };
		const projectStore = new ProjectStore(db);
		await projectStore.initialize();
		const repositories = new RepositoryClient(root, [], files, git);
		const projects = new ProjectService(projectStore, repositories, access, randomUUID, () => new Date());
		const project = await projects.create(owner, { name: "Project" });
		const workspaceStore = new WorkspaceStore(db);
		await workspaceStore.initialize();
		const workspaceClient = new WorkspaceClient(root, files, git, repositories);
		const workspaces = new WorkspaceService(
			workspaceStore,
			workspaceClient,
			projects,
			access,
			randomUUID,
			() => new Date(),
			new WorkspaceDiffClient(workspaceClient, git, files, new GitDiffClient(git)),
		);
		const store = new AgentThreadStore(db);
		await store.initialize();
		agents = new AgentService(
			store,
			new CodexAgentClient(connection, files.realpath, randomUUID),
			workspaces,
			projects,
			access,
			randomUUID,
			() => new Date(),
			new AgentExecutionTracker(),
		);
		const one = await agents.create(owner, project.id, "One");
		const two = await agents.create(owner, project.id, "Two");
		const paths = await Promise.all(
			[one, two].map(async (view) => {
				const { path, workspace } = await workspaces.resolve(owner, view.thread.workspaceId);
				expect(await git.run(["-C", path, "symbolic-ref", "--short", "HEAD"])).toBe(`${workspace.branch}\n`);
				expect(await git.run(["-C", path, "rev-parse", "--is-inside-work-tree"])).toBe("true\n");
				return path;
			}),
		);
		expect(paths[0]).not.toBe(paths[1]);
		await files.writeFile(join(paths[0]!, "README.md"), "# Project\n");
		expect(await agents.files(owner, one.thread.id, "")).toContain("README.md");
		await Promise.all([agents.send(owner, one.thread.id, "First"), agents.send(owner, two.thread.id, "Second")]);
		expect((await agents.get(owner, one.thread.id)).thread.status).toBe("running");
		expect((await agents.get(owner, two.thread.id)).items).toEqual(
			expect.arrayContaining([expect.objectContaining({ text: "Working" })]),
		);
		const managed = await agents.createTicketThread(owner, project.id, "Ticket implementation");
		const running = await agents.dispatch(owner, managed.thread.id, "Keep working", {
			ticketId: "TASK-1",
			phase: "implementation",
		});
		const turnId = running.thread.turnId!;
		await expect(agents.steer(owner, managed.thread.id, "stale", "Feedback")).rejects.toThrow("agent-conflict");
		await agents.steer(owner, managed.thread.id, turnId, "Focus on tests");
		await expect
			.poll(async () =>
				(await agents!.get(owner, managed.thread.id)).items.some((item) => item.text === "Focus on tests"),
			)
			.toBe(true);
		expect((await agents.get(owner, managed.thread.id)).thread.turnId).toBe(turnId);
		await agents.interrupt(owner, managed.thread.id);
		await expect(agents.steer(owner, managed.thread.id, turnId, "Too late")).rejects.toThrow("agent-conflict");
		const restored = await agents.resume(owner, managed.thread.id);
		expect(restored.items).toEqual(
			expect.arrayContaining([expect.objectContaining({ role: "user", text: "Focus on tests" })]),
		);
		await agents.interrupt(owner, one.thread.id);
		expect((await agents.get(owner, one.thread.id)).thread.status).toBe("interrupted");
		await agents.shutdown();
		await store.recover();
		expect((await store.get(two.thread.id))?.status).toBe("uncertain");
		const missingId = randomUUID();
		await store.insert({
			...(await store.get(two.thread.id))!,
			id: missingId,
			codexId: randomUUID(),
			turnId: undefined,
		});
		let recoveredPool = new AgentExecutionTracker();
		const restart = async () => {
			await agents!.shutdown();
			await store.recover();
			recoveredPool = new AgentExecutionTracker();
			agents = new AgentService(
				store,
				new CodexAgentClient(connection, files.realpath, randomUUID),
				workspaces,
				projects,
				access,
				randomUUID,
				() => new Date(),
				recoveredPool,
			);
			await agents.seed(owner);
			await agents.recover(owner);
		};
		await restart();
		expect((await store.get(missingId))?.status).toBe("interrupted");
		expect(recoveredPool.activeIds()).toEqual([two.thread.id]);
		expect(await agents.stopAll(owner)).toEqual({ requested: 1, recovered: 1, failed: 0 });
		expect((await store.get(two.thread.id))?.status).toBe("interrupted");
		await restart();
		expect(recoveredPool.activeIds()).toEqual([]);
		expect((await store.get(two.thread.id))?.status).toBe("interrupted");
		expect(await files.readFile(join(paths[0]!, ".git"))).toContain("gitdir:");
	} finally {
		await agents?.shutdown();
		await connection.close();
		await git.close();
		await db.close();
		await files.rm(root, { recursive: true, force: true });
	}
});

test("cache pressure bounds settled views while release, reopening and follow-ups keep persistent history authoritative", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-agent-pressure-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	const git = new GitTransport();
	const executable = join(root, "agent-peer");
	await files.writeFile(
		executable,
		`#!${process.execPath}\n${await files.readFile(fileURLToPath(new URL("../fixtures/agent-peer.mjs", import.meta.url)))}`,
		{ mode: 0o700 },
	);
	const connection = new CodexConnection(
		new AccountProcess(
			{
				dataDirectory: root,
				path: process.env["PATH"] ?? "",
				codexExecutable: executable,
				githubExecutable: "gh",
			},
			sleep,
		),
		sleep,
	);
	let agents: AgentService | undefined;
	try {
		await db.initialize();
		const access = new AccessService({ owner: "owner", origin: "https://forge.example" });
		const owner = { username: "owner" };
		const projectStore = new ProjectStore(db);
		await projectStore.initialize();
		const repositories = new RepositoryClient(root, [], files, git);
		const projects = new ProjectService(projectStore, repositories, access, randomUUID, () => new Date());
		const project = await projects.create(owner, { name: "Pressure" });
		const workspaceStore = new WorkspaceStore(db);
		await workspaceStore.initialize();
		let failRelease = false;
		const client = new CodexAgentClient(connection, files.realpath, randomUUID);
		const workspaceClient = new WorkspaceClient(root, files, git, repositories, async (path) => {
			if (failRelease) throw new Error("release blocked for retry");
			await client.releaseWorktree(path, async () => {});
		});
		const workspaces = new WorkspaceService(
			workspaceStore,
			workspaceClient,
			projects,
			access,
			randomUUID,
			() => new Date(),
			new WorkspaceDiffClient(workspaceClient, git, files, new GitDiffClient(git)),
		);
		const store = new AgentThreadStore(db);
		await store.initialize();
		agents = new AgentService(
			store,
			client,
			workspaces,
			projects,
			access,
			randomUUID,
			() => new Date(),
			new AgentExecutionTracker(),
		);
		const resident = (codexId: string) => {
			try {
				client.read(codexId);
				return true;
			} catch (err) {
				expect(err).toBeInstanceOf(AgentError);
				return false;
			}
		};
		const settled = async (views: { thread: { id: string } }[]) =>
			expect
				.poll(
					async () => {
						const statuses = await Promise.all(
							views.map(async (view) => (await store.get(view.thread.id))?.status),
						);
						return statuses.every((status) => status === "completed");
					},
					{ timeout: 30000 },
				)
				.toBe(true);

		// Settling more chats than the eligible budget forces least-recent eviction.
		const count = 40;
		const chats = [];
		for (let index = 0; index < count; index++)
			chats.push(await agents.create(owner, project.id, `Pressure ${index}`));
		const early = chats[0]!;
		const evictedThread = early.thread.id;
		await agents.send(owner, evictedThread, "TASK84_PRESSURE pressure chat 0");
		await settled([early]);
		const initial = await agents.updates(owner, evictedThread);
		if (initial.kind !== "snapshot" || !initial.cursor) throw new Error("Expected an initial transcript cursor");
		const evictedCodexId = (await store.get(evictedThread))!.codexId!;
		// The connection bounds in-flight RPCs; dispatch in batches so backpressure never rejects a send.
		for (let start = 1; start < count; start += 8) {
			await Promise.all(
				chats
					.slice(start, start + 8)
					.map((view, offset) =>
						agents!.send(owner, view.thread.id, `TASK84_PRESSURE pressure chat ${start + offset}`),
					),
			);
		}
		await settled(chats);
		// Settlement persistence drains asynchronously; holds must drain to zero once it settles.
		await expect.poll(() => client.cacheStats().protected).toBe(0);
		const stats = client.cacheStats();
		expect(stats).toEqual({ views: 32, journals: 32, eligible: 32, protected: 0 });
		const codexIds = new Map<string, string>();
		for (const view of chats) codexIds.set(view.thread.id, (await store.get(view.thread.id))!.codexId!);
		const evicted = [...codexIds].filter(([, codexId]) => !resident(codexId));
		expect(evicted.length).toBeGreaterThan(0);
		expect(evicted.length).toBe(count - stats.views);
		expect(evicted).toContainEqual([evictedThread, evictedCodexId]);
		expect(client.transcriptCursor(evictedCodexId)).toBeUndefined();

		const reopened = await agents.updates(owner, evictedThread, initial.cursor);
		if (reopened.kind !== "snapshot" || !reopened.cursor) throw new Error("Expected a reopened transcript cursor");
		expect(reopened.cursor.split(":")[2]).not.toBe(initial.cursor.split(":")[2]);
		expect(reopened.view.thread.status).toBe("completed");
		expect(reopened.view.items).toEqual(initial.view.items);
		expect(reopened.view.items).toEqual(
			expect.arrayContaining([expect.objectContaining({ text: '{"status":"complete"}' })]),
		);
		// Dispatch on the reopened transcript before the service follow-up replaces it through resume.
		const location = await workspaces.resolve(owner, early.thread.workspaceId);
		await client.send(evictedCodexId, location.path, "TASK84_PRESSURE reopened transcript");
		await expect
			.poll(async () => agents!.updates(owner, evictedThread, reopened.cursor!), { timeout: 30000 })
			.toMatchObject({
				kind: "delta",
				base: reopened.cursor,
				upserts: expect.arrayContaining([
					expect.objectContaining({ item: expect.objectContaining({ text: '{"status":"complete"}' }) }),
				]),
			});
		const before = (await agents.get(owner, evictedThread)).items.length;
		await agents.send(owner, evictedThread, "TASK84_PRESSURE follow-up");
		await expect.poll(async () => (await store.get(evictedThread))?.status).toBe("completed");
		await expect
			.poll(async () => (await agents!.get(owner, evictedThread)).items.length, { timeout: 30000 })
			.toBeGreaterThan(before);

		// Further chat lifecycles keep the bound instead of accumulating resident views.
		const extra = [];
		for (let index = 0; index < 8; index++)
			extra.push(await agents.create(owner, project.id, `Pressure extra ${index}`));
		for (let start = 0; start < extra.length; start += 4) {
			await Promise.all(
				extra
					.slice(start, start + 4)
					.map((view, offset) =>
						agents!.send(owner, view.thread.id, `TASK84_PRESSURE churn ${start + offset}`),
					),
			);
		}
		await settled(extra);
		await expect.poll(() => client.cacheStats()).toEqual(stats);

		// A failed release preserves the checkout's view for retry; success evicts it.
		const target = extra.at(-1)!;
		const targetCodexId = (await store.get(target.thread.id))!.codexId!;
		expect(resident(targetCodexId)).toBe(true);
		const targetCursor = client.transcriptCursor(targetCodexId)!;
		failRelease = true;
		await expect(workspaces.cleanupAbandoned(owner, target.thread.workspaceId)).rejects.toThrow();
		expect(resident(targetCodexId)).toBe(true);
		expect(client.readUpdates(targetCodexId, targetCursor).upserts).toEqual([]);
		expect(client.cacheStats()).toEqual(stats);
		failRelease = false;
		await workspaces.cleanupAbandoned(owner, target.thread.workspaceId);
		await expect.poll(() => resident(targetCodexId)).toBe(false);
		expect(client.transcriptCursor(targetCodexId)).toBeUndefined();
		expect(client.cacheStats()).toEqual({ views: 31, journals: 31, eligible: 31, protected: 0 });

		// A removed checkout still reopens read-only history from Codex persistence.
		const released = await agents.get(owner, target.thread.id);
		expect(released.thread.status).toBe("completed");
		expect(released.items).toEqual(
			expect.arrayContaining([expect.objectContaining({ text: '{"status":"complete"}' })]),
		);
	} finally {
		await agents?.shutdown();
		await connection.close();
		await git.close();
		await db.close();
		await files.rm(root, { recursive: true, force: true });
	}
}, 120_000);

test("pinned Codex starts and resumes a Plan mode turn without an inner sandbox or live credentials", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-agent-protocol-"));
	const path = join(root, "worktrees", "probe");
	await files.mkdir(path, { recursive: true });
	const git = new GitTransport();
	const connection = new CodexConnection(
		new AccountProcess(
			{
				dataDirectory: root,
				path: process.env["PATH"] ?? "",
				codexExecutable: fileURLToPath(new URL("../../node_modules/.bin/codex", import.meta.url)),
				githubExecutable: "gh",
			},
			sleep,
		),
		sleep,
	);
	try {
		await git.run(["init", "--bare", join(root, "repository.git")]);
		const tree = (
			await git.run(["-C", join(root, "repository.git"), "hash-object", "-w", "-t", "tree", "/dev/null"])
		).trim();
		const commit = (
			await git.run([
				"-C",
				join(root, "repository.git"),
				"-c",
				"user.name=Probe",
				"-c",
				"user.email=probe@example.test",
				"commit-tree",
				tree,
				"-m",
				"Initial",
			])
		).trim();
		await git.run(["-C", join(root, "repository.git"), "worktree", "add", "-b", "probe", path, commit]);
		const client = new CodexAgentClient(connection, files.realpath, randomUUID);
		await files.writeFile(join(path, "probe.ts"), "export const probe = true;\n");
		expect((await client.options(path)).models.length).toBeGreaterThan(0);
		expect(await client.reconcile()).toEqual({ state: "inactive" });
		expect(await new CodexAgentClient(connection, files.realpath, randomUUID).reconcile()).toEqual({
			state: "unavailable",
		});
		expect(await client.files(path, "probe")).toContain("probe.ts");
		const rpc = vi.spyOn(connection, "request");
		const id = await client.start(path);
		await expect(rpc.mock.results.at(-1)!.value).resolves.toMatchObject({
			sandbox: { type: "dangerFullAccess" },
			approvalPolicy: "on-request",
		});
		expect(client.read(id).status).toBe("idle");
		const result = await connection.request("thread/read", { threadId: id, includeTurns: false });
		expect(result).toMatchObject({ thread: { id, cwd: await files.realpath(path) } });
		await client.send(
			id,
			path,
			"Protocol probe with no credentials",
			{ permissions: "approve-for-me" },
			{
				projectId: "probe",
				ticketId: "TASK-1",
				phase: "planning",
			},
		);
		await expect.poll(() => client.read(id).items.length).toBeGreaterThan(0);
		await client.interrupt(id, client.read(id).turnId!);
		await expect.poll(() => client.read(id).status).toBe("interrupted");
		expect(await client.resume(id, path)).toMatchObject({ status: "interrupted" });
		expect(client.read(id).items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ role: "user", text: "Protocol probe with no credentials" }),
			]),
		);
		expect(rpc).toHaveBeenCalledWith("thread/turns/list", {
			threadId: id,
			limit: 20,
			sortDirection: "desc",
			itemsView: "notLoaded",
		});
		expect(rpc).toHaveBeenCalledWith("thread/items/list", {
			threadId: id,
			limit: 20,
			sortDirection: "desc",
		});
		const resumeIndex = rpc.mock.calls.findIndex(([method]) => method === "thread/resume");
		await expect(rpc.mock.results.at(resumeIndex)!.value).resolves.toMatchObject({
			sandbox: { type: "dangerFullAccess" },
			approvalPolicy: "on-request",
		});
		expect(await client.reconcile(id, path)).toEqual({ state: "inactive" });
		expect(await client.reconcile(randomUUID(), path)).toEqual({ state: "missing" });
	} finally {
		await connection.close();
		await git.close();
		await files.rm(root, { recursive: true, force: true });
	}
});

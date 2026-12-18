import { afterEach, expect, test, vi } from "vitest";

import { AccessService } from "../auth/access-service.ts";
import { SqliteDatabase } from "../database/sqlite-database.ts";
import type { ProjectRecord } from "../projects/types.ts";
import type { UpstreamSyncResult } from "./types.ts";
import { UpstreamRecoveryService } from "./upstream-recovery-service.ts";
import { UpstreamRecoveryStore } from "./upstream-recovery-store.ts";
import type { IUpstreamSyncClient } from "./upstream-sync-client.ts";
import { UpstreamSyncService } from "./upstream-sync-service.ts";

const owner = { username: "owner" };
const project: ProjectRecord = {
	id: "123e4567-e89b-42d3-a456-426614174000",
	name: "Renamed project",
	status: "ready",
	source: "https://github.com/Maxine4j/Forge",
	createdAt: "2026-11-01T00:00:00.000Z",
};
const setup = (record: ProjectRecord = project, recovery?: UpstreamRecoveryService) => {
	const access = new AccessService({ owner: owner.username, origin: "https://forge.example" });
	const client = {
		status: vi.fn<IUpstreamSyncClient["status"]>().mockResolvedValue({ branch: "main", ahead: 2, behind: 1 }),
		sync: vi
			.fn<IUpstreamSyncClient["sync"]>()
			.mockResolvedValue({ outcome: "synced", branch: "main", head: "a".repeat(40) }),
	};
	const store = { get: vi.fn().mockResolvedValue(record) };
	const repositories = { hasUpstream: vi.fn().mockResolvedValue(true) };
	return {
		service: new UpstreamSyncService(client, store, access, repositories, recovery),
		client,
		store,
		repositories,
	};
};

test("uses actual upstream presence and enforces owner access", async () => {
	const { service, store } = setup();
	await expect(service.status({ username: "stranger" }, project.id)).rejects.toThrow();
	expect(store.get).not.toHaveBeenCalled();
	expect(await service.status(owner, project.id)).toEqual({ state: "ready", branch: "main", ahead: 2, behind: 1 });
	expect(await service.sync(owner, project.id)).toEqual({ outcome: "synced", branch: "main", head: "a".repeat(40) });
});

test.each([undefined, "https://github.com/maxine4j/different", "https://other.example/maxine4j/forge"])(
	"saved source %s alone does not enable sync",
	async (source) => {
		const { source: _source, ...record } = project;
		const { service, client, repositories } = setup({ ...record, name: "Forge", ...(source ? { source } : {}) });
		repositories.hasUpstream.mockResolvedValue(false);
		expect(await service.status(owner, project.id)).toEqual({ state: "unconfigured" });
		expect(await service.sync(owner, project.id)).toEqual({ outcome: "unconfigured" });
		expect(await service.afterMerge(owner, project.id, "a".repeat(40))).toEqual({ outcome: "unconfigured" });
		expect(client.status).not.toHaveBeenCalled();
		expect(client.sync).not.toHaveBeenCalled();
	},
);

test.each([undefined, "https://example.com/team/repository"])(
	"upstream presence qualifies arbitrary source %s",
	async (source) => {
		const { source: _source, ...record } = project;
		const { service } = setup({ ...record, ...(source ? { source } : {}) });
		expect(await service.status(owner, project.id)).toMatchObject({ state: "ready", branch: "main" });
	},
);

test("reports unavailable reads safely and allows retry after an unsuccessful sync", async () => {
	const { service, client } = setup();
	client.status.mockRejectedValueOnce(new Error("private diagnostic"));
	client.sync.mockRejectedValueOnce(new Error("private diagnostic"));
	expect(await service.status(owner, project.id)).toEqual({ state: "unavailable" });
	expect(await service.sync(owner, project.id)).toEqual({ outcome: "unavailable" });
	expect(await service.sync(owner, project.id)).toMatchObject({ outcome: "synced" });
});

test("deduplicates drift reads and rejects concurrent syncs for the Forge remote", async () => {
	const { service, client } = setup();
	const reads = await Promise.all([service.status(owner, project.id), service.status(owner, project.id)]);
	expect(reads).toEqual(Array(2).fill({ state: "ready", branch: "main", ahead: 2, behind: 1 }));
	expect(client.status).toHaveBeenCalledTimes(1);
	const operation = Promise.withResolvers<UpstreamSyncResult>();
	const started = Promise.withResolvers<void>();
	client.sync.mockImplementationOnce(() => {
		started.resolve();
		return operation.promise;
	});
	const first = service.sync(owner, project.id);
	await started.promise;
	try {
		expect(await service.sync(owner, project.id)).toEqual({ outcome: "busy" });
		expect(await service.sync(owner, project.id, true)).toEqual({ outcome: "busy" });
	} finally {
		operation.resolve({ outcome: "synced", branch: "main", head: "a".repeat(40) });
		await first;
	}
	expect(client.sync).toHaveBeenCalledTimes(1);
});

const recoveryId = "123e4567-e89b-42d3-a456-426614174001";

test("post-merge sync waits for the shared slot and serializes candidates", async () => {
	const { service, client } = setup();
	const pending = Promise.withResolvers<UpstreamSyncResult>();
	const started = Promise.withResolvers<void>();
	client.sync.mockImplementationOnce(() => {
		started.resolve();
		return pending.promise;
	});
	const manual = service.sync(owner, project.id);
	await started.promise;
	const first = service.afterMerge(owner, project.id, "a".repeat(40));
	const second = service.afterMerge(owner, project.id, "b".repeat(40));
	expect(client.sync).toHaveBeenCalledTimes(1);
	pending.resolve({ outcome: "synced", branch: "main", head: "a".repeat(40) });
	await Promise.all([manual, first, second]);
	expect(client.sync).toHaveBeenNthCalledWith(2, project.id, false, "a".repeat(40));
	expect(client.sync).toHaveBeenNthCalledWith(3, project.id, false, "b".repeat(40));
});

test("an automatic sync publishes the landed SHA and keeps the queue moving after a no-op result", async () => {
	const { service, client } = setup();
	client.sync.mockResolvedValueOnce({ outcome: "changed" });
	expect(await service.afterMerge(owner, project.id, "a".repeat(40))).toEqual({ outcome: "changed" });
	expect(client.sync).toHaveBeenLastCalledWith(project.id, false, "a".repeat(40));
	expect(await service.afterMerge(owner, project.id, "b".repeat(40))).toMatchObject({ outcome: "synced" });
	expect(client.sync).toHaveBeenLastCalledWith(project.id, false, "b".repeat(40));
	expect(await service.sync(owner, project.id)).toMatchObject({ outcome: "synced" });
});
const agentId = "123e4567-e89b-42d3-a456-426614174002";
const workspaceId = "123e4567-e89b-42d3-a456-426614174003";
const threadId = "123e4567-e89b-42d3-a456-426614174004";
const target = {
	url: "https://github.com/example/private",
	branch: "main",
	localHead: "a".repeat(40),
	remoteHead: "b".repeat(40),
};
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

async function recoveryFixture() {
	const database = new SqliteDatabase(":memory:");
	cleanup.push(() => database.close());
	await database.initialize();
	await database.run("CREATE TABLE projects (id TEXT PRIMARY KEY)");
	await database.run("INSERT INTO projects VALUES (?)", [project.id]);
	const recoveryStore = new UpstreamRecoveryStore(database);
	await recoveryStore.initialize();
	const git = {
		matches: vi.fn().mockResolvedValue(true),
		publish: vi.fn().mockImplementation(async (_id, _target, _path, _idle, begin) => {
			await begin();
			return { outcome: "synced", head: "c".repeat(40), branch: "main" };
		}),
	};
	const workspace = {
		create: vi.fn().mockImplementation(async (_actor, _project, _input, allocated) => {
			await allocated(workspaceId);
			return { id: workspaceId };
		}),
		withRecoveryCheckout: vi
			.fn()
			.mockImplementation((_actor, _id, use) => use("/private/worktree", async () => {})),
	};
	const agents = {
		createRecoveryThread: vi.fn().mockResolvedValue(threadId),
		dispatchRecovery: vi.fn().mockResolvedValue("turn"),
		recoveryTurn: vi.fn().mockResolvedValue({ status: "running", turnId: "turn" }),
		finalAnswer: vi.fn().mockResolvedValue('Summary\n{"status":"complete"}\n'),
		interruptRecovery: vi.fn().mockResolvedValue(undefined),
	};
	const catalog = {
		resolve: vi.fn().mockImplementation(async (_actor, id) => {
			if (id !== agentId) throw new Error("Unavailable");
			return { model: "selected-model" };
		}),
	};
	const recovery = new UpstreamRecoveryService(
		recoveryStore,
		git,
		workspace,
		agents,
		catalog,
		() => recoveryId,
		(ms, signal) =>
			import("@forge/backend-infrastructure/sleep").then(({ sleep }) => sleep(Math.min(ms, 10), signal)),
	);
	cleanup.push(() => recovery.close());
	const { service, client } = setup(project, recovery);
	const offer = async () => {
		client.sync.mockResolvedValueOnce({ outcome: "conflict", target });
		expect(await service.sync(owner, project.id)).toEqual({ outcome: "conflict", recoveryId });
	};
	const start = (selected = agentId) => service.startRecovery(owner, project.id, recoveryId, selected);
	const status = () => service.recoveryStatus(owner, project.id);
	return { service, offer, start, status, recovery, recoveryStore, git, workspace, agents, catalog };
}

test("a persisted offer is owner-only, requires a valid selection and is rechecked before allocation", async () => {
	const { service, offer, start, status, git, workspace } = await recoveryFixture();
	expect(await status()).toBeNull();
	expect(await start()).toBe("missing");
	await offer();
	expect(await status()).toEqual({ id: recoveryId, branch: "main", phase: "offered" });
	await expect(service.recoveryStatus({ username: "other" }, project.id)).rejects.toThrow();
	await expect(service.startRecovery({ username: "other" }, project.id, recoveryId, agentId)).rejects.toThrow();
	expect(await start(threadId)).toBe("agent-unavailable");
	git.matches.mockResolvedValue(false);
	expect(await start()).toBe("stale");
	expect(await start()).toBe("stale");
	expect(workspace.create).not.toHaveBeenCalled();
});

test("duplicate starts share one checkout and turn and block both sync modes until publication settles", async () => {
	const { service, offer, start, status, agents, workspace, git, recoveryStore } = await recoveryFixture();
	await offer();
	const [first, second] = await Promise.all([start(), start()]);
	expect(first).toMatchObject({ id: recoveryId, phase: "starting" });
	expect(second).toMatchObject({ id: recoveryId });
	await vi.waitFor(async () =>
		expect(await status()).toEqual({ id: recoveryId, branch: "main", phase: "running", threadId }),
	);
	expect(await recoveryStore.get(project.id)).toMatchObject({ workspaceId, threadId, turnId: "turn" });
	expect(await start()).toMatchObject({ threadId, phase: "running" });
	expect(workspace.create).toHaveBeenCalledTimes(1);
	expect(agents.dispatchRecovery).toHaveBeenCalledTimes(1);
	expect(agents.dispatchRecovery).toHaveBeenCalledWith(owner, threadId, expect.stringContaining(target.remoteHead), {
		model: "selected-model",
	});
	expect(await service.sync(owner, project.id)).toEqual({ outcome: "busy" });
	expect(await service.sync(owner, project.id, true)).toEqual({ outcome: "busy" });
	expect(await service.afterMerge(owner, project.id, "a".repeat(40))).toEqual({ outcome: "busy" });
	expect(await service.sync(owner, threadId)).toMatchObject({ outcome: "synced" });
	const push = Promise.withResolvers<UpstreamSyncResult>();
	git.publish.mockImplementationOnce(async (_id, _target, _path, _idle, begin) => {
		await begin();
		return push.promise;
	});
	try {
		agents.recoveryTurn.mockResolvedValue({ status: "completed", turnId: "turn" });
		await vi.waitFor(async () => expect(await status()).toMatchObject({ phase: "publishing", threadId }));
		expect(await service.sync(owner, project.id)).toEqual({ outcome: "busy" });
		expect(await service.sync(owner, project.id, true)).toEqual({ outcome: "busy" });
	} finally {
		push.resolve({ outcome: "synced", branch: "main", head: "c".repeat(40) });
	}
	await vi.waitFor(async () => expect(await status()).toMatchObject({ phase: "synced", threadId }));
	expect(agents.finalAnswer).toHaveBeenCalledWith(owner, threadId, "turn");
	expect(git.publish).toHaveBeenCalledTimes(1);
	expect(await start()).toBe("stale");
	expect(await service.sync(owner, project.id)).toMatchObject({ outcome: "synced" });
});

test.each([
	["completed", "other-turn", '{"status":"complete"}', "failed"],
	["completed", "turn", "malformed", "failed"],
	["completed", "turn", '{"status":"incomplete"}', "failed"],
	["failed", "turn", '{"status":"complete"}', "failed"],
	["interrupted", "turn", '{"status":"complete"}', "interrupted"],
])("withholds publication for %s with report %s / %s", async (turnStatus, turnId, report, phase) => {
	const { offer, start, status, agents, git } = await recoveryFixture();
	await offer();
	agents.recoveryTurn.mockResolvedValue({ status: turnStatus, turnId });
	agents.finalAnswer.mockResolvedValue(report);
	await start();
	await vi.waitFor(async () => expect(await status()).toMatchObject({ phase }));
	expect(git.publish).not.toHaveBeenCalled();
});

test.each([
	["running", "interrupted"],
	["publishing", "publication-uncertain"],
] as const)("restores %s recovery after restart without publishing", async (phase, settled) => {
	const { recoveryStore, recovery, status, agents, git } = await recoveryFixture();
	await recoveryStore.save({
		...target,
		id: recoveryId,
		projectId: project.id,
		phase,
		workspaceId,
		threadId,
		turnId: "turn",
	});
	await recovery.recover(owner);
	expect(await status()).toEqual({ id: recoveryId, branch: "main", phase: settled, threadId });
	expect(agents.interruptRecovery).toHaveBeenCalledWith(owner, threadId);
	expect(agents.dispatchRecovery).not.toHaveBeenCalled();
	expect(git.publish).not.toHaveBeenCalled();
});

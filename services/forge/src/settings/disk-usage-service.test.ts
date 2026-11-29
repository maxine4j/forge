import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import type { PipelineRun } from "@forge/contracts/pipelines";
import { expect, test, vi } from "vitest";

import { AccessService } from "../auth/access-service.ts";
import type { WorkspaceRecord } from "../workspaces/types.ts";
import { DiskFiles } from "./disk-files.ts";
import { DiskUsageService } from "./disk-usage-service.ts";

const owner = { username: "owner" };
const access = new AccessService({ owner: owner.username, origin: "https://forge.test" });
const ids = [
	"123e4567-e89b-42d3-a456-426614174001",
	"123e4567-e89b-42d3-a456-426614174002",
	"123e4567-e89b-42d3-a456-426614174003",
	"123e4567-e89b-42d3-a456-426614174004",
] as const;
const [orphan, failed, ready, active] = ids;
const record = (id: string, status: WorkspaceRecord["status"]): WorkspaceRecord => ({
	id,
	projectId: active,
	branch: `forge/workspace/${id}`,
	name: status,
	status,
	createdAt: "2026-11-12T00:00:00.000Z",
});

const fixture = async (root: string) => {
	const records = new Map<string, WorkspaceRecord>([
		[failed, record(failed, "failed")],
		[ready, record(ready, "ready")],
	]);
	const states = new Map<string, PipelineRun["state"]>([
		[failed, "failed"],
		[active, "running"],
	]);
	const live = new Set<string>();
	const mounts: string[] = [];
	let pipelineBusy = false;
	const purge = vi.fn(async (workspace: WorkspaceRecord) => {
		await files.rm(join(root, "worktrees", workspace.id), { recursive: true, force: true });
	});
	const exclusive = <T>(work: () => Promise<T>) => work();
	const diskFiles = new DiskFiles(root, files);
	const service = new DiskUsageService(
		access,
		diskFiles,
		{ pinnedWorkspaces: async () => new Set(), pipelineState: async (id) => states.get(id) },
		{ list: async () => [...records.values()], get: async (id) => records.get(id), exclusive, purge },
		{
			storageBusy: () => pipelineBusy,
			withStorageMaintenance: async (work) => {
				if (pipelineBusy) throw new Error("Pipeline is busy");
				pipelineBusy = true;
				try {
					return await work();
				} finally {
					pipelineBusy = false;
				}
			},
		},
		{ liveWorkspaceIds: () => live, withStorageMaintenance: (work) => work(live) },
		async () => [],
		() => false,
		async () => mounts,
	);
	for (const id of [orphan, failed, active]) {
		await files.mkdir(join(root, "artifacts", id), { recursive: true });
		await files.writeFile(join(root, "artifacts", id, "diagnostics.jsonl"), "details");
	}
	for (const id of ids) await files.mkdir(join(root, "worktrees", id), { recursive: true });
	const claim = { id: orphan, projectId: active, branch: `forge/workspace/${orphan}` };
	await files.writeFile(join(root, "worktrees", `.${orphan}.claim`), JSON.stringify(claim));
	return { service, states, purge, live, mounts };
};

test("only eligible artifacts and owned worktrees are removed, and recorded state is rechecked", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-disk-"));
	try {
		const { service, states, purge, live, mounts } = await fixture(root);
		const initial = await service.read(owner);
		expect(initial.entries.filter((item) => item.kind !== "data" && item.kind !== "cache")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: orphan, kind: "artifact", status: "orphaned", canDelete: true }),
				expect.objectContaining({ id: active, kind: "artifact", status: "in-use", canDelete: false }),
				expect.objectContaining({ id: failed, kind: "worktree", status: "failed", canDelete: true }),
				expect.objectContaining({ id: ready, kind: "worktree", status: "ready", canDelete: false }),
				expect.objectContaining({ id: active, kind: "worktree", status: "orphaned", canDelete: false }),
			]),
		);
		expect(await service.cleanup(owner, { mode: "orphaned" })).toEqual({ removed: 2, skipped: 0, failures: [] });
		expect((await files.readdir(join(root, "artifacts"))).sort()).toEqual([failed, active]);
		expect(purge).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: orphan, projectId: active }));
		states.set(failed, "running");
		live.add(failed);
		for (const kind of ["worktree", "artifact"])
			expect(await service.cleanup(owner, { mode: "item", target: { kind, id: failed } })).toEqual({
				removed: 0,
				skipped: 1,
				failures: [],
			});
		expect(await files.readdir(join(root, "artifacts", failed))).toEqual(["diagnostics.jsonl"]);
		states.set(failed, "failed");
		mounts.push(join(root, "artifacts", failed, "source"));
		expect((await service.read(owner)).entries).toContainEqual(
			expect.objectContaining({ id: failed, kind: "artifact", status: "in-use", canDelete: false }),
		);
		expect(await service.cleanup(owner, { mode: "unused" })).toMatchObject({ removed: 0 });
		expect(await files.readdir(join(root, "artifacts", failed))).toEqual(["diagnostics.jsonl"]);
		await expect(service.cleanup({ username: "guest" }, { mode: "unused" })).rejects.toThrow("Access denied");
		await expect(
			service.cleanup(owner, { mode: "item", target: { kind: "artifact", id: "../codex" } }),
		).rejects.toThrow("invalid-request");
	} finally {
		await files.rm(root, { recursive: true, force: true });
	}
});

test("cache cleanup never follows a symlinked storage root or deletes through links inside a cache", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-disk-"));
	try {
		const disk = new DiskFiles(root, files);
		const data = join(root, "codex");
		const cache = join(root, ".cache", "ms-playwright");
		await files.mkdir(data);
		await files.mkdir(join(root, ".cache"));
		await files.writeFile(join(data, "history"), "retain");
		await files.symlink(data, cache);
		await expect(disk.remove("cache", "playwright")).rejects.toThrow("Unexpected storage path");
		await files.rm(cache);
		await files.mkdir(cache);
		await files.symlink(data, join(cache, "linked"));
		expect(await disk.remove("cache", "playwright")).toBe(true);
		expect(await files.readFile(join(data, "history"))).toBe("retain");
	} finally {
		await files.rm(root, { recursive: true, force: true });
	}
});

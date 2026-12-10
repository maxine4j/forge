import { randomUUID } from "node:crypto";

import { expect, test, vi } from "vitest";

import { AccessService } from "../auth/access-service.ts";
import type { IProjectService } from "../projects/project-service.ts";
import type { IWorkspaceClient } from "./workspace-client.ts";
import type { IWorkspaceDiffClient } from "./workspace-diff-client.ts";
import { WorkspaceService } from "./workspace-service.ts";

test("owner authorization precedes every workspace lookup", async () => {
	const store = { get: vi.fn(), list: vi.fn(), insert: vi.fn(), update: vi.fn() };
	const client: IWorkspaceClient = {
		prepare: vi.fn(),
		verify: vi.fn(),
		removeMerged: vi.fn(),
		removeAbandoned: vi.fn(),
		location: vi.fn(),
		head: vi.fn(),
		tree: vi.fn(),
		read: vi.fn(),
		createFile: vi.fn(),
		saveFile: vi.fn(),
		stage: vi.fn(),
		commit: vi.fn(),
		checkpoint: vi.fn(),
		assertGitIdle: vi.fn(),
		repositoryLocation: vi.fn(),
	};
	const projects: IProjectService = {
		create: vi.fn(),
		list: vi.fn(),
		get: vi.fn(),
		retry: vi.fn(),
		recover: vi.fn(),
	};
	const differences: IWorkspaceDiffClient = { diff: vi.fn(), changeSummary: vi.fn() };
	const service = new WorkspaceService(
		store,
		client,
		projects,
		new AccessService({ owner: "owner", origin: "https://forge.example" }),
		() => "",
		() => new Date(),
		differences,
	);
	await expect(service.get({ username: "outsider" }, "bad")).rejects.toThrow("Access denied");
	expect(store.get).not.toHaveBeenCalled();
});

test("merged cleanup forwards the recorded squash SHA as the merged-state proof", async () => {
	const id = randomUUID();
	const record = {
		id,
		projectId: randomUUID(),
		name: "Task",
		branch: `forge/workspace/${id}`,
		createdAt: "2026-12-10T00:00:00.000Z",
		status: "ready" as const,
	};
	const store = { get: vi.fn(async () => record), list: vi.fn(), insert: vi.fn(), update: vi.fn() };
	const client: IWorkspaceClient = {
		prepare: vi.fn(),
		verify: vi.fn(),
		removeMerged: vi.fn(),
		removeAbandoned: vi.fn(),
		location: vi.fn(),
		head: vi.fn(),
		tree: vi.fn(),
		read: vi.fn(),
		createFile: vi.fn(),
		saveFile: vi.fn(),
		stage: vi.fn(),
		commit: vi.fn(),
		checkpoint: vi.fn(),
		assertGitIdle: vi.fn(),
		repositoryLocation: vi.fn(),
	};
	const service = new WorkspaceService(
		store,
		client,
		{ create: vi.fn(), list: vi.fn(), get: vi.fn(), retry: vi.fn(), recover: vi.fn() },
		new AccessService({ owner: "owner", origin: "https://forge.example" }),
		() => id,
		() => new Date("2026-12-10T00:00:00.000Z"),
		{ diff: vi.fn(), changeSummary: vi.fn() },
	);
	await service.cleanupMerged({ username: "owner" }, id, "a".repeat(40), "b".repeat(40), true);
	expect(client.removeMerged).toHaveBeenCalledWith(record, "a".repeat(40), "b".repeat(40), true);
	expect(store.update).toHaveBeenCalledWith(expect.objectContaining({ status: "archived" }));
});

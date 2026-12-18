import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import Router from "@koa/router";
import { expect, test, vi } from "vitest";

import type { IAgentWorkspaces } from "../../src/agents/agent-service.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import type { Actor } from "../../src/auth/types.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { GitTransport } from "../../src/repositories/git-transport.ts";
import { RepositoryClient } from "../../src/repositories/repository-client.ts";
import type { UpstreamSyncResult } from "../../src/repositories/types.ts";
import { UpstreamSyncClient } from "../../src/repositories/upstream-sync-client.ts";
import { UpstreamSyncRouter } from "../../src/repositories/upstream-sync-router.ts";
import { UpstreamSyncService } from "../../src/repositories/upstream-sync-service.ts";
import { WorkspaceMergeClient } from "../../src/workspaces/workspace-merge-client.ts";

test("post-merge sync publishes the squash commit a ticket merge landed on main", async () => {
	const id = "123e4567-e89b-42d3-a456-426614174000";
	const root = await files.mkdtemp(join(tmpdir(), "forge-auto-sync-"));
	const git = new GitTransport();
	try {
		const repositories = new RepositoryClient(root, ["github.com"], files, git);
		await repositories.prepare(id);
		const url = "https://github.com/example/project.git";
		await repositories.configureUpstream(id, url);
		const local = join(root, "repositories", `${id}.git`);
		const remote = join(root, "remote.git");
		const seed = join(root, "seed");
		const identity = [
			"-c",
			"user.name=Owner",
			"-c",
			"user.email=owner@example.com",
			"-c",
			"protocol.file.allow=always",
		];
		await git.run(["init", "--bare", "--initial-branch=main", remote]);
		await git.run(["init", "--initial-branch=main", seed]);
		await files.writeFile(join(seed, "file"), "base");
		await git.run(["-C", seed, ...identity, "add", "file"]);
		await git.run(["-C", seed, ...identity, "commit", "-m", "base"]);
		const base = (await git.run(["-C", seed, "rev-parse", "HEAD"])).trim();
		await git.run(["-C", seed, ...identity, "push", local, "HEAD:refs/heads/main"]);
		await git.run(["-C", seed, ...identity, "push", remote, "HEAD:refs/heads/main"]);
		// Ticket worktrees are linked worktrees of the hosted repository, so a merge advances its main ref.
		const worktree = join(root, "worktree");
		await git.run(["-C", local, "worktree", "add", "-b", "forge/workspace/task", worktree, base]);
		await files.writeFile(join(worktree, "file"), "ticket");
		await git.run(["-C", worktree, ...identity, "commit", "-am", "ticket"]);
		const candidate = (await git.run(["-C", worktree, "rev-parse", "HEAD"])).trim();
		const workspaces = {
			resolve: async () => ({
				path: worktree,
				workspace: {
					id: "workspace",
					projectId: id,
					name: "Task",
					branch: "forge/workspace/task",
					status: "ready" as const,
					createdAt: "2026-11-03T00:00:00.000Z",
					baseSha: base,
				},
			}),
		} as unknown as IAgentWorkspaces;
		const merged = await new WorkspaceMergeClient(workspaces, git).merge(
			{ username: "owner" },
			"workspace",
			candidate,
		);
		// The squash commit is the only one reachable from main; the verified candidate is not.
		expect(merged).toEqual({ status: "merged", sha: expect.any(String) });
		const landed = merged.sha!;
		expect(landed).not.toBe(candidate);
		expect((await git.run(["-C", local, "rev-parse", "refs/heads/main"])).trim()).toBe(landed);
		const remoteGit = {
			run: (args: string[]) =>
				git.run(["-c", "protocol.file.allow=always", ...args.map((arg) => (arg === url ? remote : arg))]),
		};
		const client = new UpstreamSyncClient(root, repositories, git, remoteGit, files);
		const access = new AccessService({ owner: "owner", origin: "https://forge.example" });
		const service = new UpstreamSyncService(
			client,
			{
				get: async () => ({
					id,
					name: "Project",
					status: "ready",
					createdAt: "2026-11-01T00:00:00.000Z",
					source: url,
				}),
			},
			access,
			repositories,
		);
		expect(await service.afterMerge({ username: "owner" }, id, landed)).toEqual({
			outcome: "synced",
			branch: "main",
			head: landed,
		});
		expect((await git.run(["-C", remote, "rev-parse", "refs/heads/main"])).trim()).toBe(landed);
		expect(await service.status({ username: "owner" }, id)).toEqual({
			state: "ready",
			branch: "main",
			ahead: 0,
			behind: 0,
		});
	} finally {
		await git.close();
		await files.rm(root, { recursive: true, force: true });
	}
});

test("upstream sync HTTP enforces the owner and origin and reports safe outcomes", async () => {
	const id = "123e4567-e89b-42d3-a456-426614174000";
	const origin = "https://forge.example";
	const recoveryId = "123e4567-e89b-42d3-a456-426614174001";
	const agentId = "123e4567-e89b-42d3-a456-426614174002";
	const threadId = "123e4567-e89b-42d3-a456-426614174003";
	const access = new AccessService({ owner: "owner", origin });
	const client = {
		status: vi.fn().mockResolvedValue({ branch: "main", ahead: 1, behind: 2 }),
		sync: vi.fn<(projectId: string, force?: boolean) => Promise<UpstreamSyncResult>>(),
	};
	const recovery = {
		beforeSync: vi.fn().mockResolvedValue(true),
		offer: vi.fn().mockResolvedValue(recoveryId),
		status: vi.fn().mockResolvedValue(null),
		start: vi.fn().mockResolvedValue("missing"),
	};
	const service = new UpstreamSyncService(
		client,
		{
			get: async () => ({
				id,
				name: "Forge",
				status: "ready",
				createdAt: "2026-11-01T00:00:00.000Z",
				source: "https://github.com/maxine4j/forge.git",
			}),
		},
		access,
		{ hasUpstream: async () => true },
		recovery,
	);
	const application = new HttpApplication({ create: () => new Router<{ actor: Actor }>() }, access);
	const server = createServer(application.create([new UpstreamSyncRouter(service)]).callback());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Missing HTTP listener");
		const url = `http://127.0.0.1:${address.port}/api/projects/${id}/repository/upstream-sync`;
		const headers = { "x-webauth-user": "owner", origin, "content-type": "application/json" };
		const post = (body = "{}") => fetch(url, { method: "POST", headers, body });
		const recoveryUrl = `${url}/recovery`;
		const start = (requestHeaders = headers, body = JSON.stringify({ recoveryId, agentId })) =>
			fetch(recoveryUrl, { method: "POST", headers: requestHeaders, body });
		expect((await fetch(url)).status).toBe(403);
		expect(
			(await fetch(url, { method: "POST", headers: { ...headers, origin: "https://other.example" } })).status,
		).toBe(403);
		expect((await post('{"branch":"other"}')).status).toBe(400);
		expect((await post('{"force":"true"}')).status).toBe(400);
		expect(
			(
				await fetch(url, {
					method: "POST",
					headers: { ...headers, "x-webauth-user": "other" },
					body: '{"force":true}',
				})
			).status,
		).toBe(403);
		expect(client.sync).not.toHaveBeenCalled();
		const status = await fetch(url, { headers });
		expect(status.status).toBe(200);
		expect(await status.json()).toEqual({ state: "ready", branch: "main", ahead: 1, behind: 2 });

		client.sync.mockResolvedValueOnce({ outcome: "conflict" });
		const conflict = await post();
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toEqual({ error: "upstream-sync-conflict" });

		const head = "a".repeat(40);
		expect((await fetch(recoveryUrl)).status).toBe(403);
		expect((await start({ ...headers, "x-webauth-user": "other" })).status).toBe(403);
		expect((await start({ ...headers, origin: "https://other.example" })).status).toBe(403);
		expect((await start(headers, '{"recoveryId":"bad"}')).status).toBe(400);
		expect(recovery.start).not.toHaveBeenCalled();
		expect(await (await fetch(recoveryUrl, { headers })).json()).toBeNull();
		const missing = await start();
		expect(missing.status).toBe(409);
		expect(await missing.json()).toEqual({ error: "upstream-recovery-missing" });
		client.sync.mockResolvedValueOnce({
			outcome: "conflict",
			target: {
				url: "https://github.com/example/private",
				branch: "main",
				localHead: head,
				remoteHead: "b".repeat(40),
			},
		});
		expect(await (await post()).json()).toEqual({ error: "upstream-sync-conflict", recoveryId });
		const active = { id: recoveryId, branch: "main", phase: "running", threadId };
		recovery.start.mockResolvedValueOnce(active);
		recovery.status.mockResolvedValueOnce(active);
		expect(await (await start()).json()).toEqual(active);
		expect(recovery.start).toHaveBeenLastCalledWith(
			{ username: "owner" },
			id,
			recoveryId,
			agentId,
			expect.any(Function),
		);
		expect(await (await fetch(recoveryUrl, { headers })).json()).toEqual(active);

		client.sync.mockResolvedValueOnce({ outcome: "push-failed", head, localUpdated: true });
		const failed = await post();
		expect(failed.status).toBe(502);
		expect(await failed.json()).toEqual({ error: "upstream-sync-push-failed-local-updated" });

		client.sync.mockResolvedValueOnce({ outcome: "synced", branch: "main", head });
		const synced = await fetch(url, { method: "POST", headers: { "x-webauth-user": "owner", origin } });
		expect(synced.status).toBe(200);
		expect(await synced.json()).toEqual({ head, branch: "main" });
		expect(client.sync).toHaveBeenLastCalledWith(id, false);

		client.sync.mockResolvedValueOnce({ outcome: "synced", branch: "main", head });
		const forced = await post('{"force":true}');
		expect(forced.status).toBe(200);
		expect(await forced.json()).toEqual({ head, branch: "main" });
		expect(client.sync).toHaveBeenLastCalledWith(id, true);
		for (const [outcome, status, error] of [
			["unavailable", 503, "upstream-sync-unavailable"],
			["unconfigured", 404, "upstream-sync-unconfigured"],
			["busy", 409, "upstream-sync-busy"],
			["changed", 409, "upstream-sync-changed"],
		] as const) {
			vi.spyOn(service, "sync").mockResolvedValueOnce({ outcome });
			const response = await post();
			expect(response.status).toBe(status);
			expect(await response.json()).toEqual({ error });
		}
		client.sync.mockResolvedValueOnce({ outcome: "push-failed", head, localUpdated: false });
		const rejected = await post();
		expect(rejected.status).toBe(502);
		expect(await rejected.json()).toEqual({ error: "upstream-sync-push-failed" });
		expect((await fetch(url.replace("upstream-sync", "github-sync"), { headers })).status).toBe(404);
	} finally {
		server.close();
		await once(server, "close");
	}
});

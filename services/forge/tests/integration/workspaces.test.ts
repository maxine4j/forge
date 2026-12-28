import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { afterEach, expect, test } from "vitest";

import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import type { IDockerClient } from "../../src/docker/docker-client.ts";
import type { IDockerResetChannel } from "../../src/docker/docker-reset-channel.ts";
import { DockerRouter } from "../../src/docker/docker-router.ts";
import { DockerService } from "../../src/docker/docker-service.ts";
import { HttpApplication, type IHttpRouter } from "../../src/http/http-application.ts";
import { PipelineStore } from "../../src/pipelines/pipeline-store.ts";
import { ProjectRouter } from "../../src/projects/project-router.ts";
import { ProjectService } from "../../src/projects/project-service.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { GitDiffClient } from "../../src/repositories/git-diff-client.ts";
import { GitTransport } from "../../src/repositories/git-transport.ts";
import { RepositoryBrowserClient } from "../../src/repositories/repository-browser-client.ts";
import { RepositoryBrowserRouter } from "../../src/repositories/repository-browser-router.ts";
import { RepositoryBrowserService } from "../../src/repositories/repository-browser-service.ts";
import { RepositoryClient } from "../../src/repositories/repository-client.ts";
import { DiskCatalog } from "../../src/settings/disk-catalog.ts";
import { DiskFiles } from "../../src/settings/disk-files.ts";
import { DiskUsageRouter } from "../../src/settings/disk-usage-router.ts";
import { DiskUsageService } from "../../src/settings/disk-usage-service.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";
import { WorkspaceClient } from "../../src/workspaces/workspace-client.ts";
import { WorkspaceDiffClient } from "../../src/workspaces/workspace-diff-client.ts";
import { WorkspaceRouter } from "../../src/workspaces/workspace-router.ts";
import { WorkspaceService } from "../../src/workspaces/workspace-service.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});
const owner = { username: "owner" };
const setup = async (release?: (path: string) => Promise<void>) => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-workspaces-"));
	cleanup.push(() => files.rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	await db.initialize();
	cleanup.push(() => db.close());
	const git = new GitTransport();
	cleanup.push(() => git.close());
	const access = new AccessService({ owner: "owner", origin: "https://forge.example" });
	const repositories = new RepositoryClient(root, [], files, git);
	const projectStore = new ProjectStore(db);
	await projectStore.initialize();
	const projects = new ProjectService(projectStore, repositories, access, randomUUID, () => new Date());
	const project = await projects.create(owner, { name: "Example" });
	const store = new WorkspaceStore(db);
	await store.initialize();
	const client = new WorkspaceClient(root, files, git, repositories, release);
	const service = new WorkspaceService(
		store,
		client,
		projects,
		access,
		randomUUID,
		() => new Date(),
		new WorkspaceDiffClient(client, git, files, new GitDiffClient(git)),
	);
	return { root, db, git, store, client, service, project, projects, access };
};

test("ticket checkout recovery reattaches at the exact tip and preserves the index and files", async () => {
	const { git, service, project } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Ticket" });
	const { path } = await service.resolve(owner, workspace.id, project.id);
	const run = (...args: string[]) => git.run(["-C", path, ...args]);
	const ref = `refs/heads/${workspace.branch}`;
	expect((await run("symbolic-ref", "HEAD")).trim()).toBe(ref);
	await files.writeFile(join(path, "change"), "Keep this change\n");
	await run("add", "change");
	await run("-c", "user.name=Owner", "-c", "user.email=owner@example.com", "commit", "-m", "Implement");
	const head = (await run("rev-parse", "HEAD")).trim();
	await run("switch", "--detach", "HEAD^");
	await run("switch", "--detach", head);
	const index = join((await run("rev-parse", "--absolute-git-dir")).trim(), "index");
	const before = await files.readFileBytes(index);
	await expect(service.resolve(owner, workspace.id, randomUUID())).rejects.toThrow("different repository");
	expect((await run("rev-parse", "--symbolic-full-name", "HEAD")).trim()).toBe("HEAD");
	await expect(service.resolve(owner, workspace.id, project.id)).resolves.toMatchObject({ path });
	expect((await run("symbolic-ref", "HEAD")).trim()).toBe(ref);
	expect((await run("rev-parse", "HEAD")).trim()).toBe(head);
	expect(await files.readFileBytes(index)).toEqual(before);
	expect(await files.readFile(join(path, "change"))).toBe("Keep this change\n");
});

test.each([
	["wrong tip", "differs from the task branch tip"],
	["missing branch", "task branch is missing"],
	["local changes", "has local changes"],
	["Git operation", "Git operation is in progress"],
	["checked out elsewhere", "checked out elsewhere"],
	["wrong branch", "attached to a different branch"],
])("ticket checkout recovery preserves an unsafe checkout with %s", async (scenario, message) => {
	const { git, service, project, root } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Ticket" });
	const { path } = await service.resolve(owner, workspace.id);
	const run = (...args: string[]) => git.run(["-C", path, ...args]);
	const ref = `refs/heads/${workspace.branch}`;
	await run("switch", "--detach", "HEAD");
	const head = (await run("rev-parse", "HEAD")).trim();
	switch (scenario) {
		case "wrong tip":
			await run(
				"-c",
				"user.name=Owner",
				"-c",
				"user.email=owner@example.com",
				"commit",
				"--allow-empty",
				"-m",
				"Other",
			);
			break;
		case "missing branch":
			await run("update-ref", "-d", ref);
			break;
		case "local changes":
			await files.writeFile(join(path, "untracked"), "Keep this file");
			break;
		case "Git operation":
			await files.writeFile(
				join((await run("rev-parse", "--absolute-git-dir")).trim(), "CHERRY_PICK_HEAD"),
				head,
			);
			break;
		case "checked out elsewhere":
			await run("worktree", "add", join(root, "other-checkout"), workspace.branch);
			break;
		case "wrong branch":
			await run("switch", "-c", "other-branch");
			break;
	}
	const before = await run("rev-parse", "HEAD", "--symbolic-full-name", "HEAD");
	await expect(service.resolve(owner, workspace.id, project.id)).rejects.toThrow(message);
	expect(await run("rev-parse", "HEAD", "--symbolic-full-name", "HEAD")).toBe(before);
	if (scenario === "local changes") expect(await files.readFile(join(path, "untracked"))).toBe("Keep this file");
});

test("cleanup awaits runtime release and retains the checkout if closure fails", async () => {
	let fail = true;
	let released = "";
	const { service, project, store } = await setup(async (path) => {
		expect((await files.stat(path)).isDirectory()).toBe(true);
		released = path;
		if (fail) throw new Error("Runtime still closing");
	});
	const workspace = await service.create(owner, project.id, { name: "Ticket" });
	const { path } = await service.resolve(owner, workspace.id);
	await expect(service.cleanupAbandoned(owner, workspace.id)).rejects.toThrow();
	expect(released).toBe(await files.realpath(path));
	expect((await files.stat(path)).isDirectory()).toBe(true);
	expect((await store.get(workspace.id))?.status).toBe("ready");
	fail = false;
	await service.cleanupAbandoned(owner, workspace.id);
	expect((await store.get(workspace.id))?.status).toBe("archived");
	await expect(files.stat(path)).rejects.toThrow();
});

test("merged cleanup finishes after Git loses the checkout registration and preserves local files", async () => {
	const { service, project, store, git, root } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Merged ticket" });
	const { path } = await service.resolve(owner, workspace.id);
	const repo = join(root, "repositories", `${project.id}.git`);
	const candidate = (await git.run(["-C", path, "rev-parse", "HEAD"])).trim();
	const gitDir = (await git.run(["-C", path, "rev-parse", "--absolute-git-dir"])).trim();
	await files.rm(gitDir, { recursive: true });
	const localFile = join(path, "local-notes.txt");
	await files.writeFile(localFile, "keep");

	await service.cleanupMerged(owner, workspace.id, candidate);
	await service.cleanupMerged(owner, workspace.id, candidate);
	expect(await files.readFile(localFile)).toBe("keep");
	expect(await git.run(["-C", repo, "branch", "--list", workspace.branch])).toBe("");
	expect(await store.get(workspace.id)).toMatchObject({ status: "archived" });
});

test("merged cleanup succeeds when workspace metadata or runtime resources are already absent", async () => {
	const { service, project, store, git, root } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Merged ticket" });
	const { path } = await service.resolve(owner, workspace.id);
	const repo = join(root, "repositories", `${project.id}.git`);
	const candidate = (await git.run(["-C", path, "rev-parse", "HEAD"])).trim();
	await git.run(["-C", repo, "worktree", "unlock", path]);
	await git.run(["-C", repo, "worktree", "remove", path]);
	await files.rm(join(root, "worktrees"), { recursive: true });

	await service.cleanupMerged(owner, workspace.id, candidate);
	await service.cleanupMerged(owner, randomUUID(), candidate);
	expect(await git.run(["-C", repo, "branch", "--list", workspace.branch])).toBe("");
	expect(await store.get(workspace.id)).toMatchObject({ status: "archived" });
});

test("Config checkout cleanup is origin-protected and removes the linked checkout while keeping its branch", async () => {
	const { access, client, root, db, service, project, projects, store, git } = await setup();
	await new TicketStore(db).initialize();
	await new TicketWorkflowStore(db).initialize();
	await new AgentThreadStore(db).initialize();
	await new PipelineStore(db).initialize();
	const workspace = await service.create(owner, project.id, { name: "Archived checkout" });
	const { path } = await service.resolve(owner, workspace.id);
	await files.writeFile(join(path, "local.txt"), "discard");
	await service.archive(owner, workspace.id);
	const disk = new DiskUsageService(
		access,
		new DiskFiles(root, files),
		new DiskCatalog(db),
		{
			list: () => store.list(),
			get: (id) => store.get(id),
			exclusive: (work) => service.withStorageMaintenance(work),
			purge: (record) => client.purgeCheckout(record),
		},
		{ storageBusy: () => false, withStorageMaintenance: (work) => work() },
		{ liveWorkspaceIds: () => new Set(), withStorageMaintenance: (work) => work(new Set()) },
		async () => [],
		() => false,
		async () => [],
	);
	const unavailable = () => {
		throw new Error("Docker unavailable");
	};
	const router = new DiskUsageRouter(disk, {
		cleanup: unavailable,
		operation: unavailable,
		overview: unavailable,
		reset: unavailable,
		resetSupported: () => false,
		ticketReset: unavailable,
	});
	const app = new HttpApplication(new ProjectRouter(projects), access).create([router]);
	const server = createServer(app.callback());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const url = `http://127.0.0.1:${address.port}/api/settings/disk-usage`;
	const headers = { "x-webauth-user": owner.username, "content-type": "application/json" };
	const inventory = await fetch(url, { headers });
	expect(inventory.status).toBe(200);
	expect((await inventory.json()).entries).toContainEqual(
		expect.objectContaining({
			id: workspace.id,
			status: "archived",
			canDelete: true,
		}),
	);
	const remove = (origin: string) =>
		fetch(`${url}/cleanup`, {
			method: "POST",
			headers: { ...headers, origin },
			body: JSON.stringify({ mode: "item", target: { kind: "worktree", id: workspace.id } }),
		});
	expect((await remove("https://elsewhere.example")).status).toBe(403);
	expect(await files.readFile(join(path, "local.txt"))).toBe("discard");
	const result = await remove("https://forge.example");
	expect(result.status).toBe(200);
	expect(await result.json()).toEqual({ removed: 1, skipped: 0, failures: [] });
	await expect(files.stat(path)).rejects.toMatchObject({ code: "ENOENT" });
	expect((await store.get(workspace.id))?.status).toBe("archived");
	const repo = join(root, "repositories", `${project.id}.git`);
	expect((await git.run(["-C", repo, "rev-parse", `refs/heads/${workspace.branch}`])).trim()).toBe(workspace.head);
});

test("abandonment clears an empty claim from an allocation that never created a checkout", async () => {
	const { root, project, store, service, git } = await setup();
	await service.create(owner, project.id, { name: "Seed" });
	const id = randomUUID();
	const record = {
		id,
		projectId: project.id,
		name: "Interrupted allocation",
		branch: `forge/workspace/${id}`,
		createdAt: new Date().toISOString(),
		status: "failed" as const,
	};
	await store.insert(record);
	const worktrees = join(root, "worktrees");
	const claim = join(worktrees, `.${id}.claim`);
	const checkout = join(worktrees, id);
	await files.writeFile(claim, "");
	await files.mkdir(checkout);
	const data = join(checkout, "local.txt");
	await files.writeFile(data, "keep");

	await expect(service.cleanupAbandoned(owner, id)).rejects.toThrow("workspace-unavailable");
	expect(await files.readFile(data)).toBe("keep");
	expect(await files.readFile(claim)).toBe("");
	expect((await store.get(id))?.status).toBe("failed");

	await files.rm(checkout, { recursive: true });
	const repo = join(root, "repositories", `${project.id}.git`);
	await git.run(["-C", repo, "worktree", "add", "--detach", checkout, "main"]);
	await files.rm(checkout, { recursive: true });
	await expect(service.cleanupAbandoned(owner, id)).rejects.toThrow("workspace-unavailable");
	expect(await files.readFile(claim)).toBe("");

	await git.run(["-C", repo, "worktree", "prune", "--expire=now"]);
	await service.cleanupAbandoned(owner, id);
	await service.cleanupAbandoned(owner, id);
	expect(await files.readFile(claim)).toBeUndefined();
	expect((await store.get(id))?.status).toBe("archived");
});

test("abandonment discards dirty unmerged work and retries branch deletion without losing metadata", async () => {
	const { service, project, git, root, store, client } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Ticket" });
	const { path } = await service.resolve(owner, workspace.id);
	await files.writeFile(join(path, "tracked.txt"), "commit\n");
	await git.run(["-C", path, "add", "tracked.txt"]);
	await git.run([
		"-C",
		path,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-m",
		"Unmerged",
	]);
	await files.writeFile(join(path, "tracked.txt"), "dirty\n");
	await files.writeFile(join(path, "untracked.txt"), "discard\n");
	const repo = join(root, "repositories", `${project.id}.git`);
	const main = (await git.run(["-C", repo, "rev-parse", "main"])).trim();
	// Simulate a crash between worktree removal and branch deletion.
	await git.run(["-C", repo, "worktree", "unlock", path]);
	await git.run(["-C", repo, "worktree", "remove", "--force", path]);
	await service.cleanupAbandoned(owner, workspace.id);
	await service.cleanupAbandoned(owner, workspace.id);
	expect((await store.get(workspace.id))?.status).toBe("archived");
	expect((await store.get(workspace.id))?.name).toBe("Ticket");
	expect((await git.run(["-C", repo, "rev-parse", "main"])).trim()).toBe(main);
	expect((await git.run(["-C", repo, "for-each-ref", `refs/heads/${workspace.branch}`])).trim()).toBe("");
	const dirty = await service.create(owner, project.id, { name: "Dirty" });
	const dirtyPath = (await service.resolve(owner, dirty.id)).path;
	await files.writeFile(join(dirtyPath, "untracked.txt"), "discard\n");
	await service.cleanupAbandoned(owner, dirty.id);
	await expect(files.lstat(dirtyPath)).rejects.toMatchObject({ code: "ENOENT" });
	const protectedWorkspace = await service.create(owner, project.id, { name: "Protected" });
	const record = (await store.get(protectedWorkspace.id))!;
	await expect(client.removeAbandoned({ ...record, branch: "main" })).rejects.toThrow("workspace-unavailable");
	// Altering the recorded owner or path may never adopt another checkout.
	await expect(client.removeAbandoned({ ...record, projectId: randomUUID() })).rejects.toThrow(
		"workspace-unavailable",
	);
	const claim = join(root, "worktrees", `.${record.id}.claim`);
	const originalClaim = await files.readFile(claim);
	await files.writeFile(claim, "Wrong claim");
	await expect(client.removeAbandoned(record)).rejects.toThrow("workspace-unavailable");
	await files.writeFile(claim, originalClaim!);
	expect((await service.get(owner, record.id)).status).toBe("ready");
});

test("owned worktrees remain resolvable during a conflicted rebase, but unrelated detached HEADs are rejected", async () => {
	const { service, project, git } = await setup();
	const seed = await service.create(owner, project.id, { name: "Seed" });
	await service.createFile(owner, seed.id, { path: "shared.txt", content: "base\n" });
	await service.stage(owner, seed.id, { paths: ["shared.txt"] });
	const initial = await service.commit(owner, seed.id, { message: "Base", expectedHead: seed.head! });
	const { path } = await service.resolve(owner, seed.id);
	await git.run(["-C", path, "update-ref", "refs/heads/main", initial.head!]);
	const branch = await service.create(owner, project.id, { name: "Ticket" });
	const ticket = await service.resolve(owner, branch.id);
	await files.writeFile(join(ticket.path, "shared.txt"), "ticket\n");
	await git.run(["-C", ticket.path, "add", "shared.txt"]);
	await git.run([
		"-C",
		ticket.path,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-m",
		"Ticket change",
	]);
	await files.writeFile(join(path, "shared.txt"), "main\n");
	await git.run(["-C", path, "add", "shared.txt"]);
	await git.run([
		"-C",
		path,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-m",
		"Main change",
	]);
	const main = (await git.run(["-C", path, "rev-parse", "HEAD"])).trim();
	await git.run(["-C", path, "update-ref", "refs/heads/main", main]);
	await expect(git.run(["-C", ticket.path, "rebase", "main"])).rejects.toThrow();
	expect((await service.resolve(owner, branch.id)).path).toBe(ticket.path);
	await git.run(["-C", ticket.path, "rebase", "--abort"]);
	await git.run(["-C", ticket.path, "checkout", "--detach"]);
	await expect(service.resolve(owner, branch.id)).rejects.toThrow("workspace-unavailable");
});

test("a switched worktree does not hide its replacement from the project workspace list", async () => {
	const { service, project, git, store } = await setup();
	const original = await service.create(owner, project.id, { name: "Repository files" });
	const { path } = await service.resolve(owner, original.id);
	await git.run(["-C", path, "checkout", "main"]);
	await files.writeFile(join(path, "draft.txt"), "keep this draft");
	await git.run(["-C", path, "add", "draft.txt"]);
	await expect(service.resolve(owner, original.id)).rejects.toThrow("workspace-unavailable");
	await expect(service.list(owner, project.id)).resolves.toMatchObject([{ id: original.id, status: "failed" }]);

	const replacement = await service.create(owner, project.id, { name: "Repository files" });
	await expect(service.list(owner, project.id)).resolves.toMatchObject([
		{ id: original.id, status: "failed" },
		{ id: replacement.id, status: "ready", head: replacement.head },
	]);
	expect((await store.get(original.id))?.status).toBe("ready");
	expect((await git.run(["-C", path, "symbolic-ref", "HEAD"])).trim()).toBe("refs/heads/main");
	expect((await git.run(["-C", path, "show", ":draft.txt"])).trim()).toBe("keep this draft");
	expect((await git.run(["-C", path, "rev-parse", original.branch])).trim()).toBe(original.head);
});

test("repository HTTP serves branch-specific trees, files and history behind owner authorization", async () => {
	const { service, project, projects, access, root, git } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Browser" });
	await service.createFile(owner, workspace.id, { path: "README.md", content: "# Browser\n" });
	expect((await service.tree(owner, workspace.id, "")).entries.at(0)?.lastChangedAt).toEqual(expect.any(String));
	await service.stage(owner, workspace.id, { paths: ["README.md"] });
	await service.commit(owner, workspace.id, { message: "Documentation", expectedHead: workspace.head! });
	const client = new RepositoryBrowserClient(root, git, new RepositoryClient(root, [], files, git));
	const browser = new RepositoryBrowserService(client, projects, access);
	const server = createServer(
		new HttpApplication(new ProjectRouter(projects), access)
			.create([new RepositoryBrowserRouter(browser)])
			.callback(),
	);
	cleanup.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const url = `http://127.0.0.1:${address.port}/api/projects/${project.id}/repository/`;
	const request = (path: string, user = "owner") => fetch(url + path, { headers: { "x-webauth-user": user } });
	expect((await request("branches", "intruder")).status).toBe(403);
	expect((await (await request("branches")).json()).map((b: { name: string }) => b.name)).toContain("main");
	const branch = encodeURIComponent(workspace.branch);
	const tree = await (await request(`tree?branch=${branch}&path=`)).json();
	const commitUrl = `commits/${tree.head}`;
	expect((await request(commitUrl, "intruder")).status).toBe(403);
	expect((await request(`${commitUrl}/diff?path=README.md`, "intruder")).status).toBe(403);
	expect(await (await request(commitUrl)).json()).toMatchObject({
		sha: tree.head,
		subject: "Documentation",
		files: [{ path: "README.md", status: "A" }],
	});
	expect(await (await request(`${commitUrl}/diff?path=README.md&ignoreWhitespace=false`)).json()).toMatchObject({
		path: "README.md",
		additions: 1,
		truncated: false,
	});
	for (const path of [
		"commits/HEAD",
		"commits/abc",
		`${commitUrl}/diff`,
		`${commitUrl}/diff?path=../secret`,
		`${commitUrl}/diff?path=README.md&ignoreWhitespace=1`,
		`${commitUrl}/diff?path=README.md&path=other`,
	]) {
		const response = await request(path);
		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({ error: "invalid-request" });
	}
	expect((await request(`commits/${"f".repeat(40)}`)).status).toBe(404);
	expect((await request(`${commitUrl}/diff?path=missing`)).status).toBe(404);
	expect(tree.entries.at(0)).toMatchObject({ name: "README.md", kind: "file" });
	expect(tree.truncated).toBe(false);
	expect((await (await request("tree?branch=main&path=")).json()).entries).toEqual([]);
	expect(await (await request(`file?branch=${branch}&path=README.md`)).json()).toEqual({
		path: "README.md",
		content: "# Browser\n",
	});
	expect((await (await request(`history?branch=${branch}&offset=0`)).json()).commits.at(0).subject).toBe(
		"Documentation",
	);
	for (const path of [
		"tree?branch=--all",
		"file?branch=main&path=../secret",
		"history?branch=main&offset=-1",
		"tree?branch=main&branch=other",
	])
		expect((await request(path)).status).toBe(400);
	const input = {
		branch: "main",
		expectedHead: (await client.tree(project.id, "main", "")).head,
		message: "Owner batch",
		files: [{ path: "owner.txt", content: "x".repeat(30000) }],
	};
	const commit = (user: string, origin?: string, body: unknown = input) =>
		fetch(url + "commit", {
			method: "POST",
			headers: { "x-webauth-user": user, "content-type": "application/json", ...(origin ? { origin } : {}) },
			body: JSON.stringify(body),
		});
	expect((await commit("intruder", "https://forge.example")).status).toBe(403);
	expect((await commit("owner")).status).toBe(403);
	expect((await commit("owner", "https://other.example.com")).status).toBe(403);
	expect(
		(await commit("owner", "https://forge.example", { ...input, files: [{ path: "../secret", content: "bad" }] }))
			.status,
	).toBe(400);
	expect((await commit("owner", "https://forge.example")).status).toBe(200);
	expect((await client.file(project.id, "main", "owner.txt")).content).toBe("x".repeat(30000));
	expect((await commit("owner", "https://forge.example")).status).toBe(409);
});

test("workspace change summary returns net changes from main across commits, the index and the worktree", async () => {
	const { service, project, projects, access, git } = await setup();
	const seed = await service.create(owner, project.id, { name: "Main fixture" });
	const seedPath = (await service.resolve(owner, seed.id)).path;
	await files.writeFile(join(seedPath, "delete.txt"), "remove this line\n");
	await files.writeFile(join(seedPath, "original-name.txt"), "rename without editing\n");
	await service.stage(owner, seed.id, { paths: ["delete.txt", "original-name.txt"] });
	const seedCommit = await service.commit(owner, seed.id, { message: "Seed main", expectedHead: seed.head! });
	await git.run(["-C", seedPath, "update-ref", "refs/heads/main", seedCommit.head!]);
	const workspace = await service.create(owner, project.id, { name: "Summary" });
	const { path } = await service.resolve(owner, workspace.id);
	await files.rm(join(path, "delete.txt"));
	await git.run(["-C", path, "mv", "original-name.txt", "renamed.txt"]);
	await files.writeFile(join(path, "committed.txt"), "original\n");
	await service.stage(owner, workspace.id, { paths: ["committed.txt"] });
	await service.commit(owner, workspace.id, { message: "First edit", expectedHead: workspace.head! });
	await files.writeFile(join(path, "committed.txt"), "staged\n");
	await service.stage(owner, workspace.id, { paths: ["committed.txt"] });
	await files.writeFile(join(path, "committed.txt"), "final\nline\n");
	await files.writeFile(join(path, "new file.txt"), "first\nsecond");
	await files.writeFile(join(path, "binary"), Buffer.from([0, 255]));
	const server = createServer(
		new HttpApplication(new ProjectRouter(projects), access).create([new WorkspaceRouter(service)]).callback(),
	);
	cleanup.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const url = `http://127.0.0.1:${address.port}/api/workspaces/${workspace.id}/change-summary`;
	const request = (user: string) => fetch(url, { headers: { "x-webauth-user": user } });
	expect((await request("intruder")).status).toBe(403);
	const response = await request("owner");
	expect(response.status).toBe(200);
	expect(await response.json()).toEqual({
		files: ["binary", "committed.txt", "delete.txt", "new file.txt", "renamed.txt"],
		fileCount: 5,
		additions: 4,
		deletions: 1,
		truncated: false,
	});
	expect(await git.run(["-C", path, "diff", "--cached", "--name-only"])).toBe("committed.txt\n");
});

test("manual workspace preserves edits, versions, staged and branch diffs, commits and archive across recovery", async () => {
	const { root, git, store, client, service, project } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Manual work" });
	expect(workspace.status).toBe("ready");
	expect(workspace.branch).toBe(`forge/workspace/${workspace.id}`);
	const created = await service.createFile(owner, workspace.id, { path: "hello.txt", content: "first\n" });
	expect(created.content).toBe("first\n");
	await expect(
		service.saveFile(owner, workspace.id, { path: "hello.txt", content: "lost", version: "0".repeat(64) }),
	).rejects.toMatchObject({ code: "file-conflict" });
	const saved = await service.saveFile(owner, workspace.id, {
		path: "hello.txt",
		content: "second\n",
		version: created.version,
	});
	expect(saved.version).not.toBe(created.version);
	expect((await service.diff(owner, workspace.id)).untracked.files.map((file) => file.path)).toEqual(["hello.txt"]);
	await service.stage(owner, workspace.id, { paths: ["hello.txt"] });
	expect((await service.diff(owner, workspace.id)).staged.patch).toContain("+second");
	const status = await service.get(owner, workspace.id);
	await expect(
		service.commit(owner, workspace.id, { message: "stale", expectedHead: "0".repeat(40) }),
	).rejects.toMatchObject({ code: "workspace-conflict" });
	await service.commit(owner, workspace.id, { message: "Add file", expectedHead: status.head! });
	expect((await service.diff(owner, workspace.id)).branch.patch).toContain("+second");
	const path = await service.resolve(owner, workspace.id);
	await files.writeFile(join(path.path, "hello.txt"), "terminal edit\n");
	await expect(
		service.saveFile(owner, workspace.id, { path: "hello.txt", content: "stale editor", version: saved.version }),
	).rejects.toMatchObject({ code: "file-conflict" });
	expect((await service.diff(owner, workspace.id)).unstaged.patch).toContain("+terminal edit");
	await service.recover();
	expect((await service.readFile(owner, workspace.id, "hello.txt")).content).toBe("terminal edit\n");
	expect(
		(
			await git.run(["-C", join(root, "repositories", `${project.id}.git`), "ls-tree", "--name-only", "main"])
		).trim(),
	).toBe("");
	await service.archive(owner, workspace.id);
	expect((await service.get(owner, workspace.id)).status).toBe("archived");
	await expect(service.readFile(owner, workspace.id, "hello.txt")).rejects.toMatchObject({
		code: "workspace-unavailable",
	});
	expect(await files.readFile(join(path.path, "hello.txt"))).toBe("terminal edit\n");
	expect((await store.get(workspace.id))?.status).toBe("archived");
	await client.verify(workspace);
});

test("file access rejects traversal, Git metadata, symlinks and binary files; diffs label binary safely", async () => {
	const { service, project, root } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Bounds" });
	const { path } = await service.resolve(owner, workspace.id);
	await files.writeFile(join(root, "secret"), "private");
	await files.symlink(join(root, "secret"), join(path, "escape"));
	await files.writeFile(join(path, "binary"), Buffer.from([0, 255, 1]));
	for (const name of ["../secret", ".git", ".git/config", "escape", "/etc/passwd"]) {
		await expect(service.readFile(owner, workspace.id, name)).rejects.toBeDefined();
		await expect(service.createFile(owner, workspace.id, { path: name, content: "bad" })).rejects.toBeDefined();
	}
	await expect(service.readFile(owner, workspace.id, "binary")).rejects.toMatchObject({ code: "file-unsupported" });
	expect((await service.tree(owner, workspace.id, "")).entries.map((entry) => entry.name)).toEqual(["binary"]);
	expect((await service.diff(owner, workspace.id)).untracked.files).toEqual([
		{ path: "binary", binary: true },
		{ path: "escape", binary: true },
	]);
});

test("creating intent recovers an existing owned worktree without overwriting files and unrelated paths fail closed", async () => {
	const { service, project, store, client, root } = await setup();
	const record = {
		id: randomUUID(),
		projectId: project.id,
		name: "Interrupted",
		branch: "",
		baseSha: undefined,
		createdAt: new Date().toISOString(),
		status: "creating" as const,
	};
	record.branch = `forge/workspace/${record.id}`;
	await store.insert(record);
	await client.prepare(record);
	await files.writeFile(join(root, "worktrees", record.id, "kept"), "valuable");
	await service.recover();
	expect((await service.get(owner, record.id)).status).toBe("ready");
	expect((await service.readFile(owner, record.id, "kept")).content).toBe("valuable");
	const unrelated = { ...record, id: randomUUID() };
	unrelated.branch = `forge/workspace/${unrelated.id}`;
	await store.insert(unrelated);
	await files.mkdir(join(root, "worktrees", unrelated.id));
	await files.writeFile(join(root, "worktrees", unrelated.id, "valuable"), "preserved");
	await service.recover();
	expect((await service.get(owner, unrelated.id)).status).toBe("failed");
	expect(await files.readFile(join(root, "worktrees", unrelated.id, "valuable"))).toBe("preserved");
});

test("HTTP validates owner, origin, file byte bounds and versions, with safe fixed errors", async () => {
	const { service, project, projects, access } = await setup();
	const server = createServer(
		new HttpApplication(new ProjectRouter(projects), access).create([new WorkspaceRouter(service)]).callback(),
	);
	cleanup.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	const headers = { "x-webauth-user": "owner", origin: "https://forge.example", "content-type": "application/json" };
	const request = (path: string, options: RequestInit = {}) =>
		fetch(`http://127.0.0.1:${address.port}${path}`, { ...options, headers: options.headers ?? headers });
	const created = await request(`/api/projects/${project.id}/workspaces`, {
		method: "POST",
		body: JSON.stringify({ name: "HTTP" }),
	});
	expect(created.status).toBe(201);
	const workspace = await created.json();
	expect(workspace).not.toHaveProperty("path");
	const content = "x".repeat(20000);
	const file = await request(`/api/workspaces/${workspace.id}/file`, {
		method: "POST",
		body: JSON.stringify({ path: "large.txt", content }),
	});
	expect(file.status).toBe(201);
	const value = await file.json();
	expect(value.content).toBe(content);
	const completeDiff = await request(`/api/workspaces/${workspace.id}/diff`);
	expect(completeDiff.status).toBe(200);
	const completeUntracked = (await completeDiff.json()).untracked;
	expect(completeUntracked.truncated).toBe(false);
	const { path } = await service.resolve(owner, workspace.id);
	await files.writeFile(join(path, ".forge-private"), "restricted\n");
	const diff = await request(`/api/workspaces/${workspace.id}/diff`);
	expect(diff.status).toBe(200);
	expect((await diff.json()).untracked).toEqual({ ...completeUntracked, truncated: true });
	expect(
		(
			await request(`/api/workspaces/${workspace.id}/file`, {
				method: "PUT",
				body: JSON.stringify({ path: "large.txt", content: "lost", version: "0".repeat(64) }),
			})
		).status,
	).toBe(409);
	expect(
		(
			await request(`/api/workspaces/${workspace.id}/file`, {
				method: "PUT",
				headers: { ...headers, origin: "https://evil.example" },
				body: JSON.stringify(value),
			})
		).status,
	).toBe(403);
	const binary = await request(`/api/workspaces/${workspace.id}/file`, {
		method: "POST",
		body: JSON.stringify({ path: "too-big", content: "é".repeat(140000) }),
	});
	expect(binary.status).toBe(415);
	expect(await binary.json()).toEqual({ error: "file-unsupported" });
	expect(
		(await request(`/api/projects`, { method: "POST", body: JSON.stringify({ name: "x".repeat(20000) }) })).status,
	).toBe(413);
	expect((await request(`/api/workspaces/${workspace.id}/file?path=.git`)).status).toBe(400);
	expect((await request(`/api/workspaces/${randomUUID()}`)).status).toBe(404);
});

test("concurrent versioned writes have exactly one winner and file staging cannot recursively include restricted metadata", async () => {
	const { service, project } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Concurrent" });
	const file = await service.createFile(owner, workspace.id, { path: "same", content: "initial" });
	const saves = await Promise.allSettled(
		["one", "two"].map((content) => service.saveFile(owner, workspace.id, { ...file, content })),
	);
	expect(saves.filter((result) => result.status === "fulfilled")).toHaveLength(1);
	expect(saves.filter((result) => result.status === "rejected")).toHaveLength(1);
	const { path } = await service.resolve(owner, workspace.id);
	await files.mkdir(join(path, "directory"));
	await files.writeFile(join(path, "directory", ".forge-private"), "metadata");
	await expect(service.stage(owner, workspace.id, { paths: ["directory"] })).rejects.toMatchObject({
		code: "file-unsupported",
	});
});

test("stage and unstage a tracked deletion after all parent directories are removed", async () => {
	const { service, project } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Deleted parents" });
	const { path } = await service.resolve(owner, workspace.id);
	await files.mkdir(join(path, "nested", "parent"), { recursive: true });
	await service.createFile(owner, workspace.id, { path: "nested/parent/file.txt", content: "tracked\n" });
	await service.stage(owner, workspace.id, { paths: ["nested/parent/file.txt"] });
	await service.commit(owner, workspace.id, { message: "Track nested file", expectedHead: workspace.head! });
	await files.rm(join(path, "nested"), { recursive: true });
	await service.stage(owner, workspace.id, { paths: ["nested/parent/file.txt"] });
	expect((await service.diff(owner, workspace.id)).staged.patch).toContain("-tracked");
	await service.unstage(owner, workspace.id, { paths: ["nested/parent/file.txt"] });
	expect((await service.diff(owner, workspace.id)).staged.files).toEqual([]);
	expect((await service.diff(owner, workspace.id)).unstaged.patch).toContain("-tracked");
	await expect(
		service.createFile(owner, workspace.id, { path: "nested/parent/file.txt", content: "blocked" }),
	).rejects.toMatchObject({ code: "file-not-found" });
});

test("bounded diff sections retain paths and identify non-UTF8 staged content as binary", async () => {
	const { service, project } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Bounded" });
	const { path } = await service.resolve(owner, workspace.id);
	await files.writeFile(join(path, "not-utf8"), Buffer.from([255, 254, 10]));
	await service.stage(owner, workspace.id, { paths: ["not-utf8"] });
	const binary = (await service.diff(owner, workspace.id)).staged;
	expect(binary.files).toEqual([{ path: "not-utf8", binary: true }]);
	expect(binary.patch).toBe("");
	await files.writeFile(join(path, "many-lines"), "line\n".repeat(5000));
	await service.stage(owner, workspace.id, { paths: ["many-lines"] });
	const staged = (await service.diff(owner, workspace.id)).staged;
	expect(staged.truncated).toBe(true);
	expect(staged.patch.split("\n").length).toBeLessThanOrEqual(1000);
	expect(Buffer.byteLength(staged.patch)).toBeLessThanOrEqual(262144);
	const rawHeader = "diff --git a/utf8 b/utf8\n--- /dev/null\n+++ b/utf8\n";
	const content = "é".repeat(Math.floor((262144 - Buffer.byteLength(rawHeader) - 2) / 2));
	const padding = "x".repeat(262144 - Buffer.byteLength(rawHeader + content) - 2);
	await files.writeFile(join(path, "utf8"), content + padding);
	const exact = (await service.diff(owner, workspace.id)).untracked;
	expect(exact.truncated).toBe(false);
	expect(exact.patch).toBe(`${rawHeader}+${content}${padding}\n`);
	await files.writeFile(join(path, "utf8"), `${content}${padding}é`);
	const over = (await service.diff(owner, workspace.id)).untracked;
	expect(over).toEqual({ files: exact.files, patch: rawHeader, truncated: true });
	await files.rm(join(path, "utf8"));
	for (let index = 0; index < 105; index++) await files.writeFile(join(path, `untracked-${index}`), "new\n");
	const untracked = (await service.diff(owner, workspace.id)).untracked;
	expect(untracked.files).toHaveLength(100);
	expect(untracked.truncated).toBe(true);
});

test("a terminal switching HEAD to main disables Forge writes and retains original files", async () => {
	const { service, project, git } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Protected" });
	const { path } = await service.resolve(owner, workspace.id);
	await git.run(["-C", path, "switch", "main"]);
	await expect(service.createFile(owner, workspace.id, { path: "blocked", content: "no" })).rejects.toMatchObject({
		code: "workspace-unavailable",
	});
	expect(await files.readFile(join(path, "blocked"))).toBeUndefined();
	await service.recover();
	expect((await service.get(owner, workspace.id)).status).toBe("failed");
});

test("interrupted creation retains its original base even when main advances to its branch before recovery", async () => {
	const { service, project, store, client, git, root } = await setup();
	const record = {
		id: randomUUID(),
		projectId: project.id,
		name: "Base",
		branch: "",
		createdAt: new Date().toISOString(),
		status: "creating" as const,
	};
	record.branch = `forge/workspace/${record.id}`;
	await store.insert(record);
	const originalBase = await client.prepare(record);
	const path = await client.location(record);
	await files.writeFile(join(path, "work"), "kept");
	await client.stage(record, ["work"], false);
	const head = await client.commit(record, "Interrupted commit", originalBase);
	await git.run([
		"-C",
		join(root, "repositories", `${project.id}.git`),
		"update-ref",
		"refs/heads/main",
		head,
		originalBase,
	]);
	await service.recover();
	expect((await service.get(owner, record.id)).baseSha).toBe(originalBase);
});

test("workspace metadata and working files survive closing and reopening SQLite", async () => {
	const { service, project, db, root, client, projects, access, git } = await setup();
	const workspace = await service.create(owner, project.id, { name: "Persistent" });
	await service.createFile(owner, workspace.id, { path: "persisted", content: "saved" });
	await db.close();
	const reopened = new SqliteDatabase(join(root, "forge.sqlite"));
	cleanup.push(() => reopened.close());
	await reopened.initialize();
	const store = new WorkspaceStore(reopened);
	await store.initialize();
	const resumed = new WorkspaceService(
		store,
		client,
		projects,
		access,
		randomUUID,
		() => new Date(),
		new WorkspaceDiffClient(client, git, files, new GitDiffClient(git)),
	);
	await resumed.recover();
	expect(await resumed.get(owner, workspace.id)).toEqual(workspace);
	expect((await resumed.readFile(owner, workspace.id, "persisted")).content).toBe("saved");
});

test("workspaces never adopt an unclaimed existing branch and tag-only repositories are not initialized as empty", async () => {
	const { service, project, store, client, git, root } = await setup();
	const ready = await service.create(owner, project.id, { name: "Seed" });
	const repository = join(root, "repositories", `${project.id}.git`);
	const record = {
		id: randomUUID(),
		projectId: project.id,
		name: "Foreign",
		branch: "",
		createdAt: new Date().toISOString(),
		status: "creating" as const,
	};
	record.branch = `forge/workspace/${record.id}`;
	await store.insert(record);
	await git.run(["-C", repository, "branch", record.branch, "main"]);
	await expect(client.prepare(record)).rejects.toMatchObject({ code: "workspace-unavailable" });
	expect(await files.readFile(join(root, "worktrees", `.${record.id}.claim`))).toBeUndefined();
	await service.archive(owner, ready.id);
	await git.run(["-C", repository, "update-ref", "refs/tags/kept", ready.head!]);
	await git.run(["-C", repository, "update-ref", "-d", `refs/heads/${ready.branch}`]);
	await git.run(["-C", repository, "update-ref", "-d", `refs/heads/${record.branch}`]);
	await git.run(["-C", repository, "update-ref", "-d", "refs/heads/main"]);
	await expect(service.create(owner, project.id, { name: "Tag only" })).rejects.toMatchObject({
		code: "workspace-unavailable",
	});
	expect((await git.run(["-C", repository, "for-each-ref", "--format=%(refname)"])).trim()).toBe("refs/tags/kept");
});

test("branch diffs exclude main-only changes and staging includes nested file deletions", async () => {
	const { service, project, git, root } = await setup();
	const first = await service.create(owner, project.id, { name: "First" });
	await service.createFile(owner, first.id, { path: "branch-only", content: "first\n" });
	await service.stage(owner, first.id, { paths: ["branch-only"] });
	await service.unstage(owner, first.id, { paths: ["branch-only"] });
	expect((await service.diff(owner, first.id)).staged.files).toEqual([]);
	await service.stage(owner, first.id, { paths: ["branch-only"] });
	await service.commit(owner, first.id, { message: "First branch", expectedHead: first.head! });
	const second = await service.create(owner, project.id, { name: "Second" });
	const secondPath = (await service.resolve(owner, second.id)).path;
	await files.mkdir(join(secondPath, "nested"));
	await service.createFile(owner, second.id, { path: "nested/main-only", content: "second\n" });
	await service.stage(owner, second.id, { paths: ["nested/main-only"] });
	const committed = await service.commit(owner, second.id, { message: "Second branch", expectedHead: second.head! });
	await git.run([
		"-C",
		join(root, "repositories", `${project.id}.git`),
		"update-ref",
		"refs/heads/main",
		committed.head!,
		second.head!,
	]);
	const diff = await service.diff(owner, first.id);
	expect(diff.baseSha).toBe(first.baseSha);
	expect(diff.branch.files.map((file) => file.path)).toEqual(["branch-only"]);
	await files.rm(join(secondPath, "nested"), { recursive: true });
	await service.stage(owner, second.id, { paths: ["nested/main-only"] });
	expect((await service.diff(owner, second.id)).staged.patch).toContain("-second");
});

test("the settings Docker reset endpoint enforces origin and owner, validates payloads, and reports outcomes", async () => {
	const { access, db, projects, root, store, service, client } = await setup();
	await new TicketStore(db).initialize();
	await new TicketWorkflowStore(db).initialize();
	await new AgentThreadStore(db).initialize();
	await new PipelineStore(db).initialize();
	const unavailable = () => {
		throw new Error("Docker unavailable");
	};
	let pipelineBusy = false;
	const resetRequests: string[] = [];
	const pending: { resolve(outcome: { reclaimedBytes: number | null }): void; reject(error: Error): void }[] = [];
	const channel = {
		reset: (ticketId: string) => {
			resetRequests.push(ticketId);
			return new Promise<{ reclaimedBytes: number | null }>((resolve, reject) => {
				pending.push({ resolve, reject });
			});
		},
		close: () => {},
	} satisfies IDockerResetChannel;
	const dockerClient = {
		containers: unavailable,
		inspect: unavailable,
		stats: unavailable,
		resources: unavailable,
		remove: unavailable,
		imageTags: unavailable,
		prune: unavailable,
		pruneVolumes: unavailable,
	} satisfies IDockerClient;
	const docker = new DockerService(
		dockerClient,
		access,
		randomUUID,
		() => new Date(),
		(work) => work(),
		() => pipelineBusy,
		channel,
	);
	const disk = new DiskUsageService(
		access,
		new DiskFiles(root, files),
		new DiskCatalog(db),
		{
			list: () => store.list(),
			get: (id) => store.get(id),
			exclusive: (work) => service.withStorageMaintenance(work),
			purge: (record) => client.purgeCheckout(record),
		},
		{ storageBusy: () => pipelineBusy, withStorageMaintenance: (work) => work() },
		{ liveWorkspaceIds: () => new Set(), withStorageMaintenance: (work) => work(new Set()) },
		async () => [],
		() => false,
		async () => [],
	);
	const serve = async (router: IHttpRouter): Promise<string> => {
		const app = new HttpApplication(new ProjectRouter(projects), access).create([router]);
		const server = createServer(app.callback());
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No listener");
		return `http://127.0.0.1:${address.port}`;
	};
	const base = await serve(new DiskUsageRouter(disk, docker));
	const operations = await serve(new DockerRouter(docker));
	const headers = { "x-webauth-user": owner.username, "content-type": "application/json" };
	const post = (body: string, origin = "https://forge.example") =>
		fetch(`${base}/api/settings/disk-usage/docker-reset`, {
			method: "POST",
			headers: { ...headers, origin },
			body,
		});
	// The inventory advertises supervisor support independently of Docker statistics.
	expect((await (await fetch(`${base}/api/settings/disk-usage`, { headers })).json()).dockerResetSupported).toBe(
		true,
	);
	// Foreign origins and non-owner callers are refused before any reset request reaches the channel.
	expect((await post("{}", "https://elsewhere.example")).status).toBe(403);
	expect(
		(
			await fetch(`${base}/api/settings/disk-usage/docker-reset`, {
				method: "POST",
				headers: {
					"x-webauth-user": "guest",
					"content-type": "application/json",
					origin: "https://forge.example",
				},
				body: "{}",
			})
		).status,
	).toBe(403);
	expect(resetRequests).toHaveLength(0);
	// Payloads other than an empty JSON object are rejected without contacting the channel.
	expect((await post('{"unexpected":true}')).status).toBe(400);
	expect(resetRequests).toHaveLength(0);
	// Active pipeline storage work blocks the reset with an actionable conflict.
	pipelineBusy = true;
	const pipelineConflict = await post("{}");
	expect(pipelineConflict.status).toBe(409);
	expect(await pipelineConflict.json()).toEqual({ error: "docker-reset-pipeline-busy" });
	pipelineBusy = false;
	expect(resetRequests).toHaveLength(0);
	// A confirmed reset is accepted, conflicts with a concurrent request, and polls to completion.
	const accepted = await post("{}");
	expect(accepted.status).toBe(202);
	const operation = (await accepted.json()) as { id: string; target: string; status: string };
	expect(operation.target).toBe("reset");
	expect(operation.status).toBe("running");
	expect(resetRequests).toHaveLength(1);
	const inProgress = await post("{}");
	expect(inProgress.status).toBe(409);
	expect(await inProgress.json()).toEqual({ error: "docker-reset-in-progress" });
	pending.at(-1)!.resolve({ reclaimedBytes: 3072 });
	const settled = await (async () => {
		for (let attempt = 0; ; attempt++) {
			const current = (await (
				await fetch(`${operations}/api/board/docker/operations/${operation.id}`, { headers })
			).json()) as {
				status: string;
			};
			if (current.status !== "running") return current;
			if (attempt > 500) throw new Error("operation never settled");
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
	})();
	expect(settled).toMatchObject({ status: "completed", reclaimedBytes: 3072 });
	// A failed reset publishes a sanitized partial result and releases the slot for the next attempt.
	const retry = await post("{}");
	expect(retry.status).toBe(202);
	const failedId = ((await retry.json()) as { id: string }).id;
	pending.at(-1)!.reject(new Error("secret internal detail"));
	const failed = await (async () => {
		for (let attempt = 0; ; attempt++) {
			const current = (await (
				await fetch(`${operations}/api/board/docker/operations/${failedId}`, { headers })
			).json()) as {
				status: string;
			};
			if (current.status !== "running") return current;
			if (attempt > 500) throw new Error("operation never settled");
			await new Promise((resolve) => setTimeout(resolve, 2));
		}
	})();
	expect(failed.status).toBe("partial");
	expect(JSON.stringify(failed)).not.toContain("secret");
	// An unsupervised instance reports the reset as unavailable instead of accepting requests.
	const unsupervised = await serve(
		new DiskUsageRouter(disk, new DockerService(dockerClient, access, randomUUID, () => new Date())),
	);
	expect((await fetch(`${unsupervised}/api/settings/disk-usage`, { headers })).status).toBe(200);
	expect(
		(await (await fetch(`${unsupervised}/api/settings/disk-usage`, { headers })).json()).dockerResetSupported,
	).toBe(false);
	const unsupported = await fetch(`${unsupervised}/api/settings/disk-usage/docker-reset`, {
		method: "POST",
		headers: { ...headers, origin: "https://forge.example" },
		body: "{}",
	});
	expect(unsupported.status).toBe(503);
	expect(await unsupported.json()).toEqual({ error: "docker-unavailable" });
});

/** Every authorized repository request adds exactly two project-authorization probes: the
 * bare-repository check and the remote list issued while resolving project readiness. */
const authorizationProbesPerRequest = 2;
/** Shadows GitTransport.run on the instance to count subprocesses without faking Git output. */
type CountedGit = { run: (arguments_: string[], input?: string, signal?: AbortSignal) => Promise<string> };
const countGit = (git: CountedGit) => {
	const counter = { runs: 0, logs: 0 };
	const realRun = git.run.bind(git) as CountedGit["run"];
	git.run = async (arguments_: string[], input?: string, signal?: AbortSignal) => {
		counter.runs++;
		if (arguments_.includes("log")) counter.logs++;
		return realRun(arguments_, input, signal);
	};
	return counter;
};
const serveRepository = async (
	browser: RepositoryBrowserService,
	projects: ProjectService,
	access: AccessService,
): Promise<string> => {
	const server = createServer(
		new HttpApplication(new ProjectRouter(projects), access)
			.create([new RepositoryBrowserRouter(browser)])
			.callback(),
	);
	cleanup.push(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	return `http://127.0.0.1:${address.port}`;
};

test("repository tree-metadata HTTP returns last-commit enrichment behind owner authorization and readiness", async () => {
	const { service, project, projects, access, root, db, git } = await setup();
	const counter = countGit(git);
	const workspace = await service.create(owner, project.id, { name: "Browser" });
	await files.mkdir(join((await service.resolve(owner, workspace.id)).path, "docs"));
	const readme = await service.createFile(owner, workspace.id, { path: "README.md", content: "# Browser\n" });
	await service.createFile(owner, workspace.id, { path: "docs/guide.md", content: "# Guide\n" });
	await service.stage(owner, workspace.id, { paths: ["README.md", "docs/guide.md"] });
	const committed = await service.commit(owner, workspace.id, {
		message: "Documentation",
		expectedHead: workspace.head!,
	});
	const client = new RepositoryBrowserClient(root, git, new RepositoryClient(root, [], files, git));
	const base = await serveRepository(new RepositoryBrowserService(client, projects, access), projects, access);
	const url = `${base}/api/projects/${project.id}/repository/`;
	const request = (path: string, user = "owner") => fetch(url + path, { headers: { "x-webauth-user": user } });
	// Authorization runs before any Git access, including when a warm cache could serve the request.
	const runsBefore = counter.runs;
	expect((await request(`tree-metadata?head=${committed.head}&path=`, "intruder")).status).toBe(403);
	expect((await request(`tree?branch=main&path=`, "intruder")).status).toBe(403);
	expect(counter.runs).toBe(runsBefore);
	// Malformed heads are rejected before Git access; unknown complete SHAs and missing directories are 404.
	expect((await request("tree-metadata?head=nope&path=")).status).toBe(400);
	expect((await request("tree-metadata?head=&path=")).status).toBe(400);
	expect((await request(`tree-metadata?head=${"f".repeat(40)}&path=`)).status).toBe(404);
	expect((await request(`tree-metadata?head=${committed.head}&path=${encodeURIComponent("../secret")}`)).status).toBe(
		400,
	);
	expect((await request(`tree-metadata?head=${committed.head}&path=${encodeURIComponent("missing")}`)).status).toBe(
		404,
	);
	// Successful enrichment matches the literal-path Git log command for files and directories.
	const repository = join(root, "repositories", `${project.id}.git`);
	const directLog = async (path: string) => {
		const output = await git.run([
			"--literal-pathspecs",
			"-C",
			repository,
			"log",
			"--no-show-signature",
			"--skip=0",
			"--max-count=1",
			"--format=%H%x00%s%x00%an%x00%cI%x00",
			committed.head!,
			"--",
			path,
		]);
		const parts = output.split("\u0000");
		return {
			sha: parts.at(0)!.trim(),
			subject: parts.at(1),
			author: parts.at(2),
			date: parts.at(3),
		};
	};
	const cold = await request(`tree-metadata?head=${committed.head}&path=`);
	expect(cold.status).toBe(200);
	const metadata = (await cold.json()) as {
		head: string;
		path: string;
		entries: { path: string; lastCommit: { sha: string; subject: string; author: string; date: string } | null }[];
	};
	expect(metadata.head).toBe(committed.head);
	expect(metadata.path).toBe("");
	expect(metadata.entries).toHaveLength(2);
	const enriched = new Map(metadata.entries.map((entry) => [entry.path, entry.lastCommit]));
	for (const path of ["README.md", "docs"]) expect(enriched.get(path)).toMatchObject(await directLog(path));
	// A repeat at the same head issues zero path-scoped logs.
	const logsBefore = counter.logs;
	const runsBeforeRepeat = counter.runs;
	expect(await (await request(`tree-metadata?head=${committed.head}&path=`)).json()).toEqual(metadata);
	expect(counter.logs).toBe(logsBefore);
	expect(counter.runs - runsBeforeRepeat - authorizationProbesPerRequest).toBe(3);
	// Advancing the branch keeps the original head's metadata stable while the new listing resolves fresh.
	await service.saveFile(owner, workspace.id, { ...readme, content: "# Browser v2\n" });
	await service.stage(owner, workspace.id, { paths: ["README.md"] });
	const advanced = await service.commit(owner, workspace.id, {
		message: "Revise documentation",
		expectedHead: committed.head!,
	});
	const stale = (await (await request(`tree-metadata?head=${committed.head}&path=`)).json()) as typeof metadata;
	expect(stale.entries.find((entry) => entry.path === "README.md")?.lastCommit?.subject).toBe("Documentation");
	const listing = (await (await request(`tree?branch=${encodeURIComponent(workspace.branch)}&path=`)).json()) as {
		head: string;
		entries: { name: string }[];
	};
	expect(listing.head).toBe(advanced.head);
	expect(listing.entries.map((entry) => entry.name)).toEqual(["docs", "README.md"]);
	const fresh = (await (await request(`tree-metadata?head=${advanced.head}&path=`)).json()) as typeof metadata;
	expect(fresh.entries.find((entry) => entry.path === "README.md")?.lastCommit?.subject).toBe("Revise documentation");
	// Readiness is enforced on both endpoints even when metadata is warm.
	await new ProjectStore(db).setStatus(project.id, "failed");
	expect((await request(`tree-metadata?head=${advanced.head}&path=`)).status).toBe(503);
	expect((await request(`tree?branch=${encodeURIComponent(workspace.branch)}&path=`)).status).toBe(503);
});

test("repository HTTP bounds a 1,001-entry directory and counts cold and repeated subprocesses", async () => {
	const { service, project, projects, access, root, git } = await setup();
	const counter = countGit(git);
	const workspace = await service.create(owner, project.id, { name: "Bounded" });
	const { path } = await service.resolve(owner, workspace.id);
	for (let index = 0; index < 1001; index++)
		await files.writeFile(join(path, `entry-${String(index).padStart(4, "0")}.txt`), "x\n");
	await git.run(["-C", path, "add", "."]);
	await git.run([
		"-C",
		path,
		"-c",
		"user.name=Test",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-m",
		"Bounded directory",
	]);
	const client = new RepositoryBrowserClient(root, git, new RepositoryClient(root, [], files, git));
	const base = await serveRepository(new RepositoryBrowserService(client, projects, access), projects, access);
	const url = `${base}/api/projects/${project.id}/repository/`;
	counter.runs = 0;
	counter.logs = 0;
	const listing = (await (
		await fetch(url + `tree?branch=${encodeURIComponent(workspace.branch)}&path=`, {
			headers: { "x-webauth-user": owner.username },
		})
	).json()) as { head: string; entries: { name: string; kind: string }[]; truncated: boolean };
	// The listing keeps the first 1,000 eligible entries in Git order and issues no logs.
	expect(listing.entries).toHaveLength(1000);
	expect(listing.truncated).toBe(true);
	expect(listing.entries.map((entry) => entry.name)).toEqual(
		Array.from({ length: 1000 }, (_, index) => `entry-${String(index).padStart(4, "0")}.txt`),
	);
	expect(counter.runs - authorizationProbesPerRequest).toBe(3);
	expect(counter.logs).toBe(0);
	// Cold enrichment runs exactly 1,000 path-scoped logs; counting both endpoints, that is 1,006 subprocesses.
	const runsBeforeCold = counter.runs;
	const cold = (await (
		await fetch(url + `tree-metadata?head=${listing.head}&path=`, { headers: { "x-webauth-user": owner.username } })
	).json()) as { entries: { path: string }[] };
	expect(cold.entries).toHaveLength(1000);
	expect(counter.runs - runsBeforeCold - authorizationProbesPerRequest).toBe(1003);
	expect(counter.logs).toBe(1000);
	expect(counter.runs - 2 * authorizationProbesPerRequest).toBe(1006);
	// An immediate repeat at the same head runs zero path-scoped logs; both endpoints together cost six runs.
	const runsBeforeRepeat = counter.runs;
	const logsBeforeRepeat = counter.logs;
	const repeat = (await (
		await fetch(url + `tree-metadata?head=${listing.head}&path=`, {
			headers: { "x-webauth-user": owner.username },
		})
	).json()) as typeof cold;
	expect(repeat).toEqual(cold);
	expect(counter.runs - runsBeforeRepeat - authorizationProbesPerRequest).toBe(3);
	expect(counter.logs).toBe(logsBeforeRepeat);
	const runsBeforeListingRepeat = counter.runs;
	await fetch(url + `tree?branch=${encodeURIComponent(workspace.branch)}&path=`, {
		headers: { "x-webauth-user": owner.username },
	});
	expect(counter.runs - runsBeforeListingRepeat - authorizationProbesPerRequest).toBe(3);
	// Both endpoints counted: 1,006 subprocesses cold, six on the repeated visit.
	expect(counter.runs - 4 * authorizationProbesPerRequest).toBe(1012);
	expect(counter.logs).toBe(1000);
}, 180_000);

const listingHeadOf = async (projectUrl: string, branch: string): Promise<string> => {
	const listing = (await (
		await fetch(projectUrl + `tree?branch=${encodeURIComponent(branch)}&path=`, {
			headers: { "x-webauth-user": "owner" },
		})
	).json()) as { head: string };
	return listing.head;
};
const benchmark = process.env["FORGE_BENCH_REPOSITORY_TREE"] === "1" ? test : test.skip;
benchmark(
	"repository directory listing benchmark (opt-in) compares the blocking listing with the split flow",
	async () => {
		const { service, project, projects, access, root, git } = await setup();
		const counter = countGit(git);
		const commands: string[] = [];
		// Record command order without double-counting: countGit already wraps the transport once.
		const countedRun = git.run.bind(git) as (
			arguments_: string[],
			input?: string,
			signal?: AbortSignal,
		) => Promise<string>;
		git.run = async (arguments_: string[], input?: string, signal?: AbortSignal) => {
			commands.push(arguments_.join(" "));
			return countedRun(arguments_, input, signal);
		};
		const workspace = await service.create(owner, project.id, { name: "Benchmark" });
		const { path } = await service.resolve(owner, workspace.id);
		// 29-entry directory: the fixture shape behind the historical 205.1 ms / 1.6 ms medians.
		for (let index = 0; index < 29; index++)
			await files.writeFile(join(path, `entry-${String(index).padStart(2, "0")}.txt`), "x\n");
		await git.run(["-C", path, "add", "."]);
		await git.run([
			"-C",
			path,
			"-c",
			"user.name=Bench",
			"-c",
			"user.email=bench@example.com",
			"commit",
			"-m",
			"Benchmark directory",
		]);
		const client = new RepositoryBrowserClient(root, git, new RepositoryClient(root, [], files, git));
		const base = await serveRepository(new RepositoryBrowserService(client, projects, access), projects, access);
		const url = `${base}/api/projects/${project.id}/repository/`;
		// Test-only baseline reproducing the former blocking listing: repository verification, branch resolution,
		// listing, then one literal-path log per entry in batches of eight.
		const repository = join(root, "repositories", `${project.id}.git`);
		const blockingListing = async (): Promise<string> => {
			const bare = await git.run(["--literal-pathspecs", "-C", repository, "rev-parse", "--is-bare-repository"]);
			expect(bare.trim()).toBe("true");
			const branches = (
				await git.run([
					"--literal-pathspecs",
					"-C",
					repository,
					"for-each-ref",
					"--count=1001",
					"--format=%(refname:strip=2)%00%(objectname)",
					"refs/heads/",
				])
			)
				.trim()
				.split("\n")
				.filter(Boolean);
			const head = branches.map((line) => line.split("\u0000")).find(([name]) => name === workspace.branch)![1]!;
			const listing = (await git.run(["--literal-pathspecs", "-C", repository, "ls-tree", "-z", head]))
				.split("\0")
				.filter(Boolean)
				.map((line) => /^(\d{6}) (?:blob|tree|commit) ([a-f0-9]{40})\t([\s\S]+)$/u.exec(line)!)
				.filter((match) => match.at(1) === "100644" || match.at(1) === "100755" || match.at(1) === "040000");
			const values: { name: string; subject: string }[] = [];
			for (let index = 0; index < Math.min(listing.length, 1000); index += 8)
				values.push(
					...(await Promise.all(
						listing.slice(index, Math.min(index + 8, 1000)).map(async (match) => {
							const output = await git.run([
								"--literal-pathspecs",
								"-C",
								repository,
								"log",
								"--no-show-signature",
								"--skip=0",
								"--max-count=1",
								"--format=%H%x00%s%x00%an%x00%cI%x00",
								head,
								"--",
								match.at(3)!,
							]);
							return { name: match.at(3)!, subject: output.split("\u0000").at(1)! };
						}),
					)),
				);
			return JSON.stringify({ head, entries: values });
		};
		const baselineServer = createServer((_request, response) => {
			void blockingListing().then(
				(body) => {
					response.writeHead(200, { "content-type": "application/json" });
					response.end(body);
				},
				() => {
					response.writeHead(500);
					response.end();
				},
			);
		});
		cleanup.push(
			() =>
				new Promise<void>((resolve, reject) =>
					baselineServer.close((error) => (error ? reject(error) : resolve())),
				),
		);
		baselineServer.listen(0, "127.0.0.1");
		await once(baselineServer, "listening");
		const baselineAddress = baselineServer.address();
		if (!baselineAddress || typeof baselineAddress === "string") throw new Error("No listener");
		const baselineUrl = `http://127.0.0.1:${baselineAddress.port}/`;
		const median = (values: number[]): number => {
			const sorted = [...values].sort((a, b) => a - b);
			const middle = Math.floor(sorted.length / 2);
			return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
		};
		const measure = async (target: string): Promise<number> => {
			const started = performance.now();
			const response = await fetch(target, { headers: { "x-webauth-user": owner.username } });
			await response.json();
			return performance.now() - started;
		};
		const runsPerCase = 7;
		const sample = async (target: string, probes = 0) => {
			counter.runs = 0;
			counter.logs = 0;
			commands.length = 0;
			const elapsed = await measure(target);
			return { elapsed, runs: counter.runs - probes, logs: counter.logs, commands: [...commands] };
		};
		const baselineTimes: number[] = [];
		const baselineFlows: { runs: number; logs: number }[] = [];
		for (let index = 0; index < runsPerCase; index++) {
			const flow = await sample(baselineUrl);
			baselineTimes.push(flow.elapsed);
			baselineFlows.push({ runs: flow.runs, logs: flow.logs });
		}
		// Every baseline request pays one verification, one branch resolution, one listing and 29 logs.
		expect(baselineFlows.every((flow) => flow.runs === 32 && flow.logs === 29)).toBe(true);
		const coldListingTimes: number[] = [];
		const coldEnrichmentTimes: number[] = [];
		const coldFlows: { runs: number; logs: number }[] = [];
		for (let index = 0; index < runsPerCase; index++) {
			// A fresh client per run reproduces a cold process-local cache for the enrichment case.
			const fresh = new RepositoryBrowserClient(root, git, new RepositoryClient(root, [], files, git));
			const freshBase = await serveRepository(
				new RepositoryBrowserService(fresh, projects, access),
				projects,
				access,
			);
			const freshUrl = `${freshBase}/api/projects/${project.id}/repository/`;
			const listing = await sample(freshUrl + `tree?branch=${encodeURIComponent(workspace.branch)}&path=`);
			coldListingTimes.push(listing.elapsed);
			coldFlows.push({ runs: listing.runs - authorizationProbesPerRequest, logs: listing.logs });
			const head = await listingHeadOf(freshUrl, workspace.branch);
			const metadata = await sample(freshUrl + `tree-metadata?head=${head}&path=`);
			coldEnrichmentTimes.push(metadata.elapsed);
			coldFlows.push({ runs: metadata.runs - authorizationProbesPerRequest, logs: metadata.logs });
		}
		// Prime the shared client's cache so every sampled warm request is a repeat visit.
		await fetch(url + `tree-metadata?head=${await listingHeadOf(url, workspace.branch)}&path=`, {
			headers: { "x-webauth-user": owner.username },
		});
		const warmListingTimes: number[] = [];
		const warmEnrichmentTimes: number[] = [];
		const warmFlows: { runs: number; logs: number }[] = [];
		for (let index = 0; index < runsPerCase; index++) {
			const listing = await sample(url + `tree?branch=${encodeURIComponent(workspace.branch)}&path=`);
			warmListingTimes.push(listing.elapsed);
			warmFlows.push({ runs: listing.runs - authorizationProbesPerRequest, logs: listing.logs });
			const metadata = await sample(
				url + `tree-metadata?head=${await listingHeadOf(url, workspace.branch)}&path=`,
			);
			warmEnrichmentTimes.push(metadata.elapsed);
			warmFlows.push({ runs: metadata.runs - authorizationProbesPerRequest, logs: metadata.logs });
		}
		const report = {
			runsPerCase,
			baseline: {
				medianMs: median(baselineTimes),
				runs: [...new Set(baselineFlows.map((flow) => flow.runs))],
				logs: [...new Set(baselineFlows.map((flow) => flow.logs))],
			},
			cold: {
				medianListingMs: median(coldListingTimes),
				medianEnrichmentMs: median(coldEnrichmentTimes),
				runs: [...new Set(coldFlows.map((flow) => flow.runs))],
				logs: [...new Set(coldFlows.map((flow) => flow.logs))],
			},
			warm: {
				medianListingMs: median(warmListingTimes),
				medianEnrichmentMs: median(warmEnrichmentTimes),
				runs: [...new Set(warmFlows.map((flow) => flow.runs))],
				logs: [...new Set(warmFlows.map((flow) => flow.logs))],
			},
		};
		console.info("repository directory listing benchmark", JSON.stringify(report, null, 2));
		// Subprocess counts and request ordering drive the automated assertions; elapsed time stays out of CI gates.
		expect(coldFlows.every((flow) => flow.runs === 3 || flow.runs === 32)).toBe(true);
		expect(coldFlows.filter((flow) => flow.logs === 29).length).toBe(runsPerCase);
		expect(warmFlows.every((flow) => flow.runs === 3 && flow.logs === 0)).toBe(true);
		expect(median(coldListingTimes)).toBeLessThan(median(baselineTimes));
		expect(median(warmListingTimes)).toBeLessThan(median(baselineTimes));
	},
	300_000,
);

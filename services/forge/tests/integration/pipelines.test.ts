import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { pipelineBuildLogsSchema } from "@forge/contracts/pipelines";
import type { ForgeSettings } from "@forge/contracts/settings";
import { afterEach, expect, test, vi } from "vitest";

import type { AccountProcessSpec } from "../../src/accounts/types.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { GitSnapshotClient } from "../../src/pipelines/git-snapshot-client.ts";
import { GithubActionsClient } from "../../src/pipelines/github-actions-client.ts";
import { GithubActionsProvider } from "../../src/pipelines/github-actions-provider.ts";
import { LocalActProvider } from "../../src/pipelines/local-act-provider.ts";
import { PipelineRouter } from "../../src/pipelines/pipeline-router.ts";
import { PipelineService } from "../../src/pipelines/pipeline-service.ts";
import { PipelineStore } from "../../src/pipelines/pipeline-store.ts";
import type { ActExecution } from "../../src/pipelines/types.ts";
import { validateActWorkflow } from "../../src/pipelines/workflow.ts";
import { ProjectRouter } from "../../src/projects/project-router.ts";
import { ProjectService } from "../../src/projects/project-service.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { GitTransport } from "../../src/repositories/git-transport.ts";
import { RepositoryClient } from "../../src/repositories/repository-client.ts";
import { SettingsService } from "../../src/settings/settings-service.ts";
import { SettingsStore } from "../../src/settings/settings-store.ts";

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
const owner = { username: "owner" };
async function setup() {
	const root = await files.mkdtemp(join(tmpdir(), "forge-pipelines-"));
	cleanup.push(() => files.rm(root, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	await db.initialize();
	cleanup.push(() => db.close());
	const git = new GitTransport(sleep, { identity: () => ({ name: "Test", email: "test@example.test" }) });
	cleanup.push(() => git.close());
	const access = new AccessService({ owner: "owner", origin: "https://forge.example" });
	const repositories = new RepositoryClient(root, [], files, git);
	const projectsStore = new ProjectStore(db);
	await projectsStore.initialize();
	const projects = new ProjectService(projectsStore, repositories, access, randomUUID, () => new Date());
	const project = await projects.create(owner, { name: "Pipelines" });
	const repository = join(root, "repositories", `${project.id}.git`);
	const authoring = join(root, "authoring");
	await git.run(["init", "--initial-branch=main", authoring]);
	await files.mkdir(join(authoring, ".github/workflows"), { recursive: true });
	await files.writeFile(
		join(authoring, ".github/workflows/ci.yaml"),
		"name: CI\non: [push, workflow_dispatch]\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{run: cat source.txt}]\n",
	);
	await files.writeFile(join(authoring, "source.txt"), "original");
	await git.run(["-C", authoring, "add", "."]);
	await git.run(["-C", authoring, "commit", "-m", "original"]);
	await git.run(["-C", repository, "-c", "protocol.file.allow=always", "fetch", authoring, "main:main"]);
	const snapshots = new GitSnapshotClient(root, git, files, repositories);
	const store = new PipelineStore(db);
	await store.initialize();
	return { root, git, db, projects, project, repository, authoring, snapshots, store, access };
}
test("snapshot workflow and source remain pinned despite branch movement; cleanup preserves repository and credentials", async () => {
	const { root, git, db, project, repository, authoring, snapshots, store } = await setup();
	const discovered = await snapshots.discover(project.id, "main");
	expect(discovered.workflows[0]?.events).toEqual(["push", "workflow_dispatch"]);
	await files.writeFile(join(authoring, "source.txt"), "moved");
	await files.writeFile(join(authoring, ".github/workflows/ci.yaml"), "invalid: moved");
	await git.run(["-C", authoring, "commit", "--amend", "-am", "moved"]);
	await git.run(["-C", repository, "-c", "protocol.file.allow=always", "fetch", authoring, "+main:main"]);
	const id = randomUUID();
	const input = { branch: "main", workflowPath: ".github/workflows/ci.yaml", event: "push" };
	expect(await snapshots.readWorkflow(project.id, discovered.commit, input.workflowPath)).toMatchObject({
		name: "CI",
		events: ["push", "workflow_dispatch"],
	});
	expect((await snapshots.discover(project.id, "main")).workflows[0]?.events).toEqual([]);
	const execution = await snapshots.create(id, project.id, discovered.commit, input, discovered.workflows[0]!);
	expect(await files.readFile(join(execution.source, "source.txt"))).toBe("original");
	expect(await files.readFile(join(execution.source, input.workflowPath))).toContain("name: CI");
	expect((await git.run(["-C", execution.source, "rev-parse", "HEAD"])).trim()).toBe(discovered.commit);
	await files.mkdir(join(root, "github"));
	await files.writeFile(join(root, "github/credential"), "keep");
	const run = {
		...input,
		id,
		projectId: project.id,
		commit: discovered.commit,
		workflowName: "CI",
		state: "running" as const,
		createdAt: new Date().toISOString(),
		startedAt: null,
		finishedAt: null,
		failure: null,
		jobs: validateActWorkflow(discovered.workflows[0]!).jobs,
	};
	await store.save(run);
	const stored = { ...run, provider: "local-act" };
	expect(await new PipelineStore(db).list(project.id, 0)).toEqual([stored]);
	expect(await store.get(id)).toEqual(stored);
	await snapshots.remove(id);
	expect(await files.readFile(join(root, "github/credential"))).toBe("keep");
	expect(await git.run(["-C", repository, "show", "main:source.txt"])).toBe("moved");
	expect(await files.readFile(join(authoring, "source.txt"))).toBe("moved");
});
test("owner HTTP, origin, project scoping, durable execution and restart recovery", async () => {
	const { root, git, db, projects, project, store, snapshots, access } = await setup();
	const settingsStore = new SettingsStore(db);
	await settingsStore.initialize();
	const settings = new SettingsService(settingsStore, undefined, access);
	await settings.initialize();
	await settings.save(owner, {
		...settings.current(),
		ciProvider: { kind: "github-actions", repository: "owner/ci" },
	});
	const statuses = [404, 200, 403];
	const stop = vi.fn().mockResolvedValue(undefined);
	const spawn = vi.fn(({ onOutput }: AccountProcessSpec) => {
		onOutput("test-token");
		return { done: Promise.resolve(0), write: () => {}, stop };
	});
	const api = vi.fn<typeof fetch>(async () => new Response(null, { status: statuses.shift() ?? 500 }));
	let finish!: (code: number) => void;
	const pending = new Promise<number>((resolve) => {
		finish = resolve;
	});
	const process = {
		available: async () => {},
		run: vi.fn(async (execution: ActExecution) => {
			await files.writeFile(
				join(execution.root, "diagnostics.jsonl"),
				JSON.stringify({ jobID: "test", stepID: ["0"], msg: "source output" }) + "\n",
			);
			return pending;
		}),
		cleanup: vi.fn().mockResolvedValue(undefined),
	};
	const now = () => new Date();
	const github = new GithubActionsProvider(
		root,
		git,
		new GithubActionsClient({ spawn }, api, sleep, now),
		store,
		now,
		sleep,
	);
	const service = new PipelineService(
		projects,
		store,
		snapshots,
		new LocalActProvider(snapshots, process, now),
		randomUUID,
		now,
		sleep,
		undefined,
		{ provider: () => settings.current().ciProvider, github, snapshots },
	);
	cleanup.push(() => service.shutdown());
	const server = createServer(
		new HttpApplication(new ProjectRouter(projects), access).create([new PipelineRouter(service)]).callback(),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	cleanup.push(
		() =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				server.closeAllConnections();
			}),
	);
	const address = server.address();
	if (!address || typeof address === "string") throw new Error();
	const base = `http://127.0.0.1:${address.port}/api/projects/${project.id}`;
	const headers = { "x-webauth-user": "owner", origin: "https://forge.example", "content-type": "application/json" };
	const body = JSON.stringify({ branch: "main", workflowPath: ".github/workflows/ci.yaml", event: "push" });
	expect((await fetch(`${base}/pipelines`)).status).toBe(403);
	expect(
		(
			await fetch(`${base}/pipeline-runs`, {
				method: "POST",
				headers: { ...headers, origin: "https://other.example" },
				body,
			})
		).status,
	).toBe(403);
	expect(spawn).not.toHaveBeenCalled();
	for (const message of [
		"The linked GitHub account could not read the configured repository.",
		"The linked GitHub account could not read Actions runs in the configured repository.",
	]) {
		const rejected = await fetch(`${base}/pipeline-runs`, { method: "POST", headers, body });
		expect(rejected.status).toBe(503);
		expect(await rejected.json()).toEqual({ error: "github-actions-unavailable", message });
	}
	const endpoint = "https://api.github.com/repos/owner/ci";
	expect(api.mock.calls.map(([url]) => url)).toEqual([endpoint, endpoint, `${endpoint}/actions/runs?per_page=1`]);
	expect(stop).toHaveBeenCalledTimes(3);
	expect(process.run).not.toHaveBeenCalled();
	expect(await store.list(project.id, 0)).toEqual([]);
	await settings.save(owner, { ...settings.current(), ciProvider: { kind: "local-act" } });
	const submitted = await fetch(`${base}/pipeline-runs`, { method: "POST", headers, body });
	expect(submitted.status).toBe(202);
	const run = (await submitted.json()) as { id: string };
	const other = await projects.create(owner, { name: "Other project" });
	expect((await fetch(`${base.replace(project.id, other.id)}/pipeline-runs/${run.id}`, { headers })).status).toBe(
		404,
	);
	expect((await fetch(`${base}/pipeline-runs`, { method: "POST", headers, body })).status).toBe(409);
	await vi.waitFor(() => expect(process.run).toHaveBeenCalled());
	finish(1);
	await vi.waitFor(async () => expect((await store.get(run.id))?.state).toBe("failed"));
	const result = await fetch(`${base}/pipeline-runs/${run.id}`, { headers });
	expect(result.status).toBe(200);
	expect(((await result.json()) as { failure: string }).failure).toContain("code 1");
	const logs = `/pipeline-runs/${run.id}/builds/0/logs`;
	expect((await fetch(base + logs)).status).toBe(403);
	expect((await fetch(base.replace(project.id, other.id) + logs, { headers })).status).toBe(404);
	const response = await fetch(base + logs, { headers });
	expect(response.status).toBe(200);
	expect(pipelineBuildLogsSchema.parse(await response.json()).lines).toEqual([
		{ stepId: "0", phase: "Main", text: "source output" },
	]);
	const record = (await store.get(run.id))!;
	record.state = "running";
	await store.save(record);
	await service.recover();
	expect((await store.get(run.id))?.state).toBe("interrupted");
	expect(process.run).toHaveBeenCalledTimes(1);
});

test("GitHub dispatch creates only the exact ref and resumes the pinned attempt with stable builds", async () => {
	const { root, git, store, project, projects, snapshots, authoring } = await setup();
	const remote = join(root, "remote.git");
	await git.run(["init", "--bare", remote]);
	await git.run(["-C", authoring, "tag", "-a", "source-tag", "-m", "source"]);
	await git.run([
		"-C",
		join(root, "repositories", `${project.id}.git`),
		"-c",
		"protocol.file.allow=always",
		"fetch",
		authoring,
		"refs/tags/source-tag:refs/tags/source-tag",
	]);
	const commit = (await snapshots.discover(project.id, "main")).commit;
	const id = randomUUID();
	const branch = `forge-ci/${id}`;
	const ref = `refs/heads/${branch}`;
	const push = vi.fn((args: string[], input?: string, signal?: AbortSignal) =>
		git.run(
			[
				"-c",
				"protocol.file.allow=always",
				...args.map((arg) => (arg === "https://github.com/owner/ci.git" ? remote : arg)),
			],
			input,
			signal,
		),
	);
	const local = {
		validate: vi.fn(() => {
			throw new Error("act validation called");
		}),
		checkAvailability: vi.fn(),
		execute: vi.fn(),
		cleanup: vi.fn(),
		buildLogs: vi.fn(),
	};
	const spawn = vi.fn(({ onOutput }: AccountProcessSpec) => {
		onOutput("test-token\n");
		return { done: Promise.resolve(0), write: () => {}, stop: async () => {} };
	});
	let completed = false;
	const attempt = {
		id: 17,
		run_attempt: 2,
		path: ".github/workflows/ci.yaml",
		event: "push",
		head_branch: branch,
		head_sha: commit,
		repository: { full_name: "owner/ci" },
		status: "in_progress",
		conclusion: null,
	};
	const download = "https://logs.example.test/download?signature=example";
	const api = vi.fn<typeof fetch>(async (input, options) => {
		const url = new URL(String(input));
		if (url.href === download) {
			expect(new Headers(options?.headers).has("authorization")).toBe(false);
			expect(options?.credentials).toBe("omit");
			return new Response("one\r\ntwo\n");
		}
		expect(url.origin).toBe("https://api.github.com");
		expect(new Headers(options?.headers).get("authorization")).toBe("Bearer test-token");
		expect(options?.redirect).toBe("manual");
		if (url.pathname.endsWith("/jobs")) {
			expect(url.pathname).toBe("/repos/owner/ci/actions/runs/17/attempts/2/jobs");
			const page = url.searchParams.get("page");
			const ids = !completed ? [101] : page === "1" ? Array.from({ length: 100 }, (_, i) => 100 - i) : [101];
			return Response.json({
				total_count: completed ? 101 : 1,
				jobs: ids.map((id) => ({
					id,
					name: `job ${id}`,
					status: completed ? "completed" : "in_progress",
					conclusion: completed ? "success" : null,
				})),
			});
		}
		if (url.pathname.endsWith("/logs"))
			return url.pathname.endsWith("/101/logs")
				? new Response(null, { status: 302, headers: { location: download } })
				: new Response(null, { status: 404 });
		if (url.pathname.endsWith("/attempts/2"))
			return Response.json({ ...attempt, status: "completed", conclusion: "success" });
		if (url.searchParams.get("per_page") === "100") {
			const mismatches = [
				{ repository: { full_name: "other/ci" } },
				{ path: ".github/workflows/other.yaml" },
				{ event: "workflow_dispatch" },
				{ head_branch: "main" },
				{ head_sha: "0".repeat(40) },
			];
			return Response.json({
				total_count: 6,
				workflow_runs: [
					...mismatches.map((fields, index) => ({ ...attempt, ...fields, id: index + 1 })),
					attempt,
				],
			});
		}
		return Response.json({});
	});
	let setting: ForgeSettings["ciProvider"] = { kind: "github-actions", repository: "owner/ci" };
	const selected = vi.fn(() => setting);
	const now = () => new Date();
	const makeService = () =>
		new PipelineService(projects, store, snapshots, local, () => id, now, sleep, undefined, {
			provider: selected,
			snapshots,
			github: new GithubActionsProvider(
				root,
				{ run: push },
				new GithubActionsClient({ spawn }, api, sleep, now),
				store,
				now,
				sleep,
			),
		});
	const service = makeService();
	cleanup.push(() => service.shutdown());
	const input = { branch: "main", event: "push", workflowPath: attempt.path };
	await expect(service.submit(owner, project.id, { ...input, event: "workflow_dispatch" })).rejects.toMatchObject({
		code: "pipeline-invalid",
	});
	expect(spawn).not.toHaveBeenCalled();
	selected.mockClear();
	const submitted = await service.submit(owner, project.id, input);
	expect(selected).toHaveBeenCalledTimes(1);
	setting = { kind: "github-actions", repository: "changed/target" };
	expect(submitted.remoteRun).toMatchObject({ repository: "owner/ci", branch, pushPhase: "pending" });
	await vi.waitFor(async () =>
		expect(await store.get(id)).toMatchObject({
			state: "running",
			remoteRun: { runId: 17, attempt: 2, pushPhase: "pushed" },
			jobs: [{ githubJobId: 101 }],
		}),
	);
	expect(push).toHaveBeenCalledTimes(1);
	expect(push.mock.calls[0]?.[0].slice(2)).toEqual([
		"push",
		"--porcelain",
		"--no-follow-tags",
		"--recurse-submodules=no",
		`--force-with-lease=${ref}:`,
		"--",
		"https://github.com/owner/ci.git",
		`${commit}:${ref}`,
	]);
	expect(await git.run(["-C", remote, "show-ref"])).toBe(`${commit} ${ref}\n`);
	await service.shutdown();
	completed = true;
	const restarted = makeService();
	cleanup.push(() => restarted.shutdown());
	await restarted.recover();
	await vi.waitFor(async () => expect((await store.get(id))?.state).toBe("succeeded"));
	const result = await store.get(id);
	expect(result?.jobs.map((job) => job.githubJobId)).toEqual([101, ...Array.from({ length: 100 }, (_, i) => i + 1)]);
	expect(result?.remoteRun?.deadlineAt).toBe(submitted.remoteRun?.deadlineAt);
	expect(await restarted.logs(owner, project.id, id, 0)).toEqual({
		available: true,
		truncated: false,
		lines: [
			{ stepId: null, phase: "", text: "one" },
			{ stepId: null, phase: "", text: "two" },
		],
	});
	expect((await restarted.logs(owner, project.id, id, 1)).available).toBe(false);
	expect(push).toHaveBeenCalledTimes(1);
	expect(Object.values(local).every((method) => method.mock.calls.length === 0)).toBe(true);
	expect(spawn.mock.calls.every(([spec]) => spec.program === "github")).toBe(true);

	// Even an existing branch at the identical commit is not a fresh dispatch.
	setting = { kind: "github-actions", repository: "owner/ci" };
	await restarted.submit(owner, project.id, input);
	await vi.waitFor(async () => expect((await store.get(id))?.failure).toContain("already exists"));
	expect(await git.run(["-C", remote, "show-ref"])).toBe(`${commit} ${ref}\n`);
	await git.run(["-C", authoring, "commit", "--allow-empty", "-m", "next"]);
	const source = join(root, "repositories", `${project.id}.git`);
	await git.run(["-C", source, "-c", "protocol.file.allow=always", "fetch", authoring, "main:main"]);
	await vi.waitFor(() => expect(restarted.storageBusy()).toBe(false));
	await restarted.submit(owner, project.id, input);
	await vi.waitFor(async () =>
		expect((await store.get(id))?.failure).toBe("The generated GitHub Actions branch already exists."),
	);
	expect(await git.run(["-C", remote, "show-ref"])).toBe(`${commit} ${ref}\n`);
});

test("remote recovery honors retry headers and backoff within the saved deadline", async () => {
	const { root, store, project, snapshots } = await setup();
	const id = randomUUID();
	const original = Date.parse("2026-11-01T00:00:00Z");
	let current = original;
	const now = () => new Date(current);
	const delays: number[] = [];
	const pollingSleep: typeof sleep = (ms, signal) => {
		if (ms === 80_000) return sleep(ms, signal);
		delays.push(ms);
		current += ms;
		return Promise.resolve();
	};
	const responses = [
		new Response(null, { status: 429, headers: { "retry-after": "15" } }),
		new Response(null, { status: 503 }),
		new Response(null, {
			status: 403,
			headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(original / 1000 + 75) },
		}),
		Response.json({ total_count: 0, workflow_runs: [] }),
	];
	const api = vi.fn<typeof fetch>(async () => responses.shift()!);
	const spawn = vi.fn(({ onOutput }: AccountProcessSpec) => {
		onOutput("test-token");
		return { done: Promise.resolve(0), write: () => {}, stop: async () => {} };
	});
	const push = vi.fn().mockRejectedValue(new Error("raw credential output"));
	const client = new GithubActionsClient({ spawn }, api, sleep, now);
	const github = new GithubActionsProvider(root, { run: push }, client, store, now, pollingSleep);
	const run = {
		id,
		projectId: project.id,
		ticketId: "TASK-118",
		requiredCheck: { policyRevision: "1:1" },
		provider: "github-actions" as const,
		branch: "main",
		workflowPath: ".github/workflows/ci.yaml",
		workflowName: "CI",
		event: "push",
		commit: (await snapshots.discover(project.id, "main")).commit,
		createdAt: now().toISOString(),
		startedAt: null,
		finishedAt: null,
		failure: null,
		state: "pending" as const,
		jobs: [],
		remoteRun: {
			repository: "owner/ci",
			branch: `forge-ci/${id}`,
			pushPhase: "pushing" as const,
			deadlineAt: new Date(original + 80_000).toISOString(),
		},
	};
	await store.save(run);
	await github.execute(run, false, new AbortController().signal);
	expect(delays).toEqual([15_000, 20_000, 40_000, 5_000]);
	expect(api).toHaveBeenCalledTimes(4);
	expect(push).not.toHaveBeenCalled();
	expect(await store.get(id)).toMatchObject({
		state: "failed",
		failure: "No matching GitHub Actions run appeared before the deadline.",
		remoteRun: { pushPhase: "pushing", deadlineAt: now().toISOString() },
	});
	const failedPush = {
		...run,
		id: randomUUID(),
		state: "pending" as const,
		failure: null,
		remoteRun: { ...run.remoteRun, deadlineAt: new Date(current + 80_000).toISOString() },
	};
	await github.execute(failedPush, true, new AbortController().signal);
	expect(await store.get(failedPush.id)).toMatchObject({
		state: "failed",
		failure: "The selected commit could not be pushed to the GitHub Actions repository.",
	});
	expect(api).toHaveBeenCalledTimes(4);
});

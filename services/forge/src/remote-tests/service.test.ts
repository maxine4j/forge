import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import { afterEach, expect, test, vi } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import type { IGithubActionsClient } from "../pipelines/github-actions-client.ts";
import { GithubActionsProvider } from "../pipelines/github-actions-provider.ts";
import { PipelineStore } from "../pipelines/pipeline-store.ts";
import { GitError, GitTransport } from "../repositories/git-transport.ts";
import type { RemoteTestLogResult } from "./logs.ts";
import { RemoteTestService } from "./service.ts";
import { RemoteTestSnapshot } from "./snapshot.ts";
import { RemoteTestStore } from "./store.ts";
import { renderRemoteTestWorkflow } from "./workflow.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});

const id = "job-1";
const ref = `refs/forge/remote-tests/${id}`;
const branch = `forge-remote-tests/${id}`;
const workflow = renderRemoteTestWorkflow(id, "exit 23");
const destination = { kind: "github-actions", repository: "owner/runner" } as const;
const unavailable = {
	exitCode: null,
	output: "",
	truncated: false,
	detail: "GitHub Actions logs are missing or expired.",
};
const complete = { exitCode: 23, output: "stdout\nstderr\n", truncated: false, detail: null };

async function fixture() {
	const root = await files.mkdtemp(join(tmpdir(), "forge-remote-test-service-"));
	cleanup.push(() => files.rm(root, { recursive: true, force: true }));
	const git = new GitTransport();
	cleanup.push(() => git.close());
	const worktreePath = join(root, "ticket");
	const scope = { threadId: "thread", ticketId: "TASK-267", projectId: "project", worktreePath };
	const repository = join(root, "repositories", "project.git");
	const bare = (...args: string[]) => git.run(["-C", repository, ...args]);
	const ticket = (...args: string[]) => git.run(["-C", worktreePath, ...args]);
	await git.run(["init", "--bare", "-b", "main", repository]);
	const emptyTree = (await bare("mktree")).trim();
	const head = (
		await bare("-c", "user.name=Forge", "-c", "user.email=forge@localhost", "commit-tree", emptyTree, "-m", "Base")
	).trim();
	await bare("update-ref", "refs/heads/main", head);
	await bare("worktree", "add", "-b", "ticket", worktreePath);
	await files.writeFile(join(worktreePath, "dirty"), "uncommitted text");
	const snapshots = new RemoteTestSnapshot(git, files);
	let milliseconds = Date.parse("2026-12-28T00:00:00Z");
	const now = () => new Date(milliseconds);
	const time = {
		advance: (ms: number) => {
			milliseconds += ms;
		},
	};
	const sleep: ISleep = async (ms, signal) => {
		if (ms <= 10_000) {
			time.advance(ms);
			return;
		}
		return new Promise((_, reject) => {
			if (signal?.aborted) reject(signal.reason);
			else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	};
	let sha: string | undefined;
	let db: SqliteDatabase | undefined;
	const check = vi.fn(async (_repository: string) => {});
	const paths: string[] = [];
	const remote = {
		list: true,
		rerun: true,
		returnWrongAttempt: true,
		conclusion: "failure",
		jobs: true,
	};
	const client: IGithubActionsClient = {
		check,
		async read(path, schema) {
			paths.push(path);
			const original = {
				id: 101,
				run_attempt: 1,
				path: workflow.path,
				event: "push",
				head_branch: branch,
				head_sha: sha,
				repository: { full_name: "Owner/Runner" },
				status: "completed",
				conclusion: remote.conclusion,
			};
			if (path.includes("/jobs?")) {
				return schema.parse({
					total_count: Number(remote.jobs),
					jobs: remote.jobs
						? [{ id: 501, name: "remote-test", status: "completed", conclusion: remote.conclusion }]
						: [],
				});
			}
			if (path.endsWith("/attempts/1")) {
				const attempt = remote.returnWrongAttempt ? 2 : 1;
				remote.returnWrongAttempt = false;
				return schema.parse({ ...original, run_attempt: attempt });
			}
			const runs = remote.list
				? [
						{ ...original, id: 1, repository: { full_name: "other/runner" } },
						{ ...original, id: 2, path: "other.yml" },
						{ ...original, id: 3, head_branch: "other-branch" },
						{ ...original, id: 4, head_sha: "a".repeat(40) },
						{ ...original, id: 5, event: "workflow_dispatch" },
						{ ...original, run_attempt: remote.rerun ? 2 : 1 },
					]
				: [];
			return schema.parse({ total_count: runs.length, workflow_runs: runs });
		},
	};
	const push = vi.fn(
		async (_args: string[], _signal?: AbortSignal): Promise<string> =>
			`*\t${sha}:refs/heads/${branch}\t[new branch]\n`,
	);
	const transport = {
		run: async (args: string[], input?: string, signal?: AbortSignal) => {
			if (args[2] !== "push") return git.run(args, input, signal);
			sha = args.at(-1)!.split(":")[0];
			return push(args, signal);
		},
	};
	const logs = {
		read: vi.fn(async (_repo: string, _job: number, _id: string): Promise<RemoteTestLogResult> => complete),
	};
	const notify = vi.fn(async () => {});
	let nextId = 0;
	async function open() {
		await db?.close();
		const database = new SqliteDatabase(join(root, "test.sqlite"));
		db = database;
		cleanup.push(() => database.close());
		await database.initialize();
		const store = new RemoteTestStore(database);
		await store.initialize();
		const pipelines = new PipelineStore(database);
		await pipelines.initialize();
		const github = new GithubActionsProvider(root, transport, client, pipelines, now, sleep);
		const service = new RemoteTestService({
			dataDirectory: root,
			git: transport,
			store,
			github,
			snapshots,
			logs,
			provider: () => destination,
			id: () => `job-${++nextId}`,
			now,
			sleep,
			onCompletion: notify,
		});
		cleanup.push(() => service.shutdown());
		return { service, store, pipelines };
	}
	const record = () => ({
		...scope,
		id,
		repository: destination.repository,
		branch,
		workflowPath: workflow.path,
		createdAt: now().toISOString(),
		deadlineAt: new Date(milliseconds + 60 * 60 * 1000).toISOString(),
		status: "capturing" as const,
		pushPhase: "pending" as const,
		exitCode: null,
		detail: null,
	});
	return {
		open,
		scope,
		push,
		ticket,
		bare,
		head,
		snapshots,
		logs,
		notify,
		paths,
		remote,
		check,
		time,
		record,
		setSha: (value: string) => {
			sha = value;
		},
	};
}

test("checkpoints a create-only push, pins attempt one, retries logs, and keeps jobs out of pipeline evidence", async () => {
	const f = await fixture();
	const { service, store, pipelines } = await f.open();
	const status = await f.ticket("--no-optional-locks", "status", "--porcelain");
	const index = await f.ticket("ls-files", "--stage");
	const pushed = Promise.withResolvers<void>();
	const continuePush = Promise.withResolvers<void>();
	f.push.mockImplementationOnce(async (args) => {
		try {
			const job = await store.get(f.scope.threadId, id);
			expect(job?.pushPhase).toBe("pushing");
			expect(args).toContain(`--force-with-lease=refs/heads/${branch}:`);
			expect(args).toContain("https://github.com/owner/runner.git");
			expect(await f.bare("show", `${job!.commit}:dirty`)).toBe("uncommitted text");
			expect((await f.bare("rev-parse", `${job!.commit}^`)).trim()).toBe(f.head);
			pushed.resolve();
			await continuePush.promise;
			return `*\t${args.at(-1)}\t[new branch]\n`;
		} catch (error) {
			pushed.reject(error);
			throw error;
		}
	});
	f.logs.read.mockResolvedValueOnce(unavailable);
	try {
		expect(await service.runCommand(f.scope, "exit 23")).toEqual({ jobId: id });
		await pushed.promise;
		expect(await service.getLogs(f.scope.threadId, id)).toMatchObject({ status: "pending", output: "" });
		await expect(service.getLogs("other-thread", id)).rejects.toThrow("Remote test job not found.");
		await expect(service.runCommand(f.scope, "exit 0")).rejects.toThrow("outstanding remote test");
	} finally {
		continuePush.resolve();
	}
	await vi.waitFor(() =>
		expect(f.notify).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				jobId: id,
				threadId: f.scope.threadId,
				status: "failed",
				exitCode: 23,
			}),
		),
	);
	expect(f.push).toHaveBeenCalledTimes(1);
	expect(f.paths.filter((path) => path.includes("/jobs?"))).toEqual([
		"repos/owner/runner/actions/runs/101/attempts/1/jobs?per_page=100&page=1",
	]);
	expect(f.paths.filter((path) => path.endsWith("/attempts/1"))).toHaveLength(2);
	expect(f.logs.read.mock.calls).toEqual([
		[destination.repository, 501, id],
		[destination.repository, 501, id],
	]);
	expect(await service.getLogs(f.scope.threadId, id)).toEqual({ ...complete, status: "failed" });
	f.logs.read.mockResolvedValueOnce(unavailable);
	expect(await service.getLogs(f.scope.threadId, id)).toEqual({ ...unavailable, status: "failed", exitCode: 23 });
	expect(await pipelines.get(id)).toBeUndefined();
	expect(await pipelines.list(f.scope.projectId, 0)).toEqual([]);
	expect(await pipelines.unfinished()).toEqual([]);
	await expect(f.bare("show-ref", "--exists", ref)).rejects.toMatchObject({ exitCode: 2 });
	expect((await f.ticket("rev-parse", "HEAD")).trim()).toBe(f.head);
	expect(await f.ticket("ls-files", "--stage")).toBe(index);
	expect(await f.ticket("--no-optional-locks", "status", "--porcelain")).toBe(status);
});

test.each(["ready", "pushing", "pushed"] as const)(
	"recovers a saved %s snapshot with its original identity",
	async (phase) => {
		const f = await fixture();
		const first = await f.open();
		const job = f.record();
		expect(await first.store.reserve(job)).toBe(true);
		const { commitSha } = await f.snapshots.capture(f.scope.worktreePath, id, [workflow]);
		f.setSha(commitSha);
		await first.store.save({
			...job,
			status: "pending",
			commit: commitSha,
			pushPhase: phase === "ready" ? "pending" : phase,
		});
		await first.service.shutdown();
		const { service, store } = await f.open();
		await service.recover();
		await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
		expect(f.push).toHaveBeenCalledTimes(Number(phase === "ready"));
		expect(await store.get(f.scope.threadId, id)).toMatchObject({
			deadlineAt: job.deadlineAt,
			runId: 101,
			attempt: 1,
			exitCode: 23,
		});
	},
);

test("observes after an ambiguous Git push without replaying it or exposing diagnostics", async () => {
	const f = await fixture();
	const begun = Promise.withResolvers<void>();
	f.push.mockImplementationOnce(async (_args, signal) => {
		await new Promise<void>((resolve) => {
			signal!.addEventListener("abort", () => resolve(), { once: true });
			begun.resolve();
		});
		throw new Error("credential in transport diagnostic");
	});
	const first = await f.open();
	await first.service.runCommand(f.scope, "exit 23");
	await begun.promise;
	await first.service.shutdown();
	expect(await first.store.get(f.scope.threadId, id)).toMatchObject({ pushPhase: "pushing", status: "pending" });
	const { service } = await f.open();
	await service.recover();
	await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
	expect(f.push).toHaveBeenCalledTimes(1);
	expect(await service.getLogs(f.scope.threadId, id)).toEqual({ ...complete, status: "failed" });
});

test("expires a recovered ready job without pushing after its original deadline", async () => {
	const f = await fixture();
	const { service, store } = await f.open();
	const job = f.record();
	await store.reserve(job);
	const { commitSha } = await f.snapshots.capture(f.scope.worktreePath, id, [workflow]);
	await store.save({ ...job, status: "pending", commit: commitSha });
	f.time.advance(60 * 60 * 1000);
	await service.recover();
	await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
	expect(f.push).not.toHaveBeenCalled();
	expect(f.paths).toEqual([]);
	expect(await service.getLogs(f.scope.threadId, id)).toMatchObject({ status: "timed-out", exitCode: null });
});

test("terminalizes and cleans an interrupted capture even when its SHA checkpoint was lost", async () => {
	const f = await fixture();
	const { service, store } = await f.open();
	await store.reserve(f.record());
	await f.snapshots.capture(f.scope.worktreePath, id, [workflow]);
	await service.recover();
	await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
	expect(f.push).not.toHaveBeenCalled();
	await expect(f.bare("show-ref", "--exists", ref)).rejects.toMatchObject({ exitCode: 2 });
	expect(await service.getLogs(f.scope.threadId, id)).toMatchObject({ status: "interrupted" });
	expect(await store.unfinished()).toEqual([]);
});

test("sanitizes availability and lease errors", async () => {
	const f = await fixture();
	const { service, store } = await f.open();
	f.check.mockRejectedValueOnce(new Error("test-credential"));
	await expect(service.runCommand(f.scope, "exit 23")).rejects.toThrow(/^GitHub Actions is unavailable\./u);
	expect(await store.unfinished()).toEqual([]);
	f.push.mockRejectedValueOnce(new GitError({ cause: new Error("test-credential") }, 1, true));
	const { jobId } = await service.runCommand(f.scope, "exit 23");
	await vi.waitFor(() => expect(f.notify).toHaveBeenCalledTimes(1));
	expect(await service.getLogs(f.scope.threadId, jobId)).toMatchObject({
		status: "failed",
		detail: "The generated GitHub Actions branch already exists.",
	});
	expect(f.paths).toEqual([]);
});

test.each([
	{ conclusion: "cancelled", jobs: true, status: "cancelled" },
	{ conclusion: "timed_out", jobs: true, status: "timed-out" },
	{ conclusion: "failure", jobs: false, status: "setup-failed" },
] as const)("reports $status separately from a shell failure", async ({ conclusion, jobs, status }) => {
	const f = await fixture();
	f.remote.conclusion = conclusion;
	f.remote.jobs = jobs;
	const { service } = await f.open();
	await service.runCommand(f.scope, "exit 23");
	await vi.waitFor(() =>
		expect(f.notify).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				status,
				exitCode: null,
				detail: expect.any(String),
			}),
		),
	);
	expect(f.logs.read).not.toHaveBeenCalled();
});

test("stops exit-code retries at the saved deadline and can fetch logs later", async () => {
	const f = await fixture();
	f.remote.rerun = false;
	f.logs.read.mockImplementationOnce(async () => {
		await Promise.resolve();
		f.time.advance(60 * 60 * 1000 - 5_000);
		return unavailable;
	});
	const { service } = await f.open();
	await service.runCommand(f.scope, "exit 23");
	await vi.waitFor(() =>
		expect(f.notify).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				status: "failed",
				exitCode: null,
				detail: unavailable.detail,
			}),
		),
	);
	expect(f.logs.read).toHaveBeenCalledTimes(1);
	expect(await service.getLogs(f.scope.threadId, id)).toEqual({ ...complete, status: "failed" });
});

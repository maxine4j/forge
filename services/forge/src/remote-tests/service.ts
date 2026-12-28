import { join } from "node:path";

import { createLogger } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { ForgeSettings } from "@forge/contracts/settings";

import type { GithubActionsProvider, RemoteRun } from "../pipelines/github-actions-provider.ts";
import { GitError, type IGitTransport } from "../repositories/git-transport.ts";
import type { RemoteTestLogResult, RemoteTestLogs } from "./logs.ts";
import type { RemoteTestSnapshot } from "./snapshot.ts";
import type { RemoteTestJob, RemoteTestStore } from "./store.ts";
import { renderRemoteTestWorkflow } from "./workflow.ts";

/** Resolved by Forge from the durable Implementer thread. */
export type RemoteTestScope = Pick<RemoteTestJob, "threadId" | "ticketId" | "projectId" | "worktreePath">;
export type RemoteTestResult = RemoteTestLogResult & { status: RemoteTestJob["status"] };
export type RemoteTestCompletion = Pick<
	RemoteTestJob,
	"threadId" | "ticketId" | "projectId" | "status" | "exitCode" | "detail"
> & { jobId: string };

interface Dependencies {
	dataDirectory: string;
	git: Pick<IGitTransport, "run">;
	store: Pick<RemoteTestStore, "reserve" | "save" | "get" | "unfinished" | "cleaned">;
	github: Pick<GithubActionsProvider, "check" | "executeRemoteTest">;
	snapshots: Pick<RemoteTestSnapshot, "capture" | "cleanup">;
	logs: Pick<RemoteTestLogs, "read">;
	provider: () => ForgeSettings["ciProvider"];
	id: () => string;
	now: () => Date;
	sleep: ISleep;
	onCompletion?: (completion: RemoteTestCompletion) => Promise<void>;
}

const DEADLINE_MS = 60 * 60 * 1000;
const EMPTY_LOG = { output: "", truncated: false, exitCode: null, detail: null };
const LOG_DEADLINE = "GitHub Actions logs were unavailable before the remote test deadline. Retry log lookup.";
const LOG_UNAVAILABLE =
	"GitHub Actions logs could not be downloaded. Check the linked account's Actions access and retry.";
const SETUP_FAILED = "The command did not start. Check runner setup and checkout in GitHub Actions.";

const snapshotFailures = new Set([
	"Capture must start at the root of the managed worktree.",
	"The managed worktree needs a HEAD commit before it can be captured.",
	"Sparse worktrees are unsupported. Disable sparse checkout and clear skip-worktree entries before retrying.",
	"The worktree index has unmerged entries. Resolve and stage the conflicts before retrying.",
	"Submodules are unsupported. Use a worktree whose commit and index contain no submodules.",
	"Git could not stage the snapshot. Check for unreadable files or embedded Git repositories and retry.",
	"Embedded Git repositories are unsupported. Move them outside the worktree or ignore them before retrying.",
	"Embedded Git repositories are unsupported. Move them outside the worktree or untrack and ignore them before retrying.",
]);

export class RemoteTestService {
	private readonly shutdownSignal = new AbortController();
	private readonly submissions = new Set<Promise<unknown>>();
	private readonly workers = new Map<string, Promise<void>>();
	private readonly logger = createLogger(RemoteTestService.name);

	constructor(private readonly deps: Dependencies) {}

	runCommand(scope: RemoteTestScope, command: string): Promise<{ jobId: string }> {
		const submission = this.submit(scope, command).finally(() => this.submissions.delete(submission));
		this.submissions.add(submission);
		return submission;
	}

	private async submit(scope: RemoteTestScope, command: string): Promise<{ jobId: string }> {
		this.shutdownSignal.signal.throwIfAborted();
		const { id: nextId, provider, github, now, store, snapshots } = this.deps;
		const id = nextId();
		const workflow = renderRemoteTestWorkflow(id, command);
		const destination = provider();
		if (destination.kind !== "github-actions")
			throw new Error("Configure a GitHub Actions destination in Forge settings or run tests locally.");
		try {
			await github.check(destination.repository);
		} catch {
			throw new Error(
				"GitHub Actions is unavailable. Check the linked account and destination or run tests locally.",
			);
		}
		this.shutdownSignal.signal.throwIfAborted();
		const created = now();
		const job: RemoteTestJob = {
			...scope,
			id,
			repository: destination.repository,
			branch: `forge-remote-tests/${id}`,
			workflowPath: workflow.path,
			createdAt: created.toISOString(),
			deadlineAt: new Date(created.getTime() + DEADLINE_MS).toISOString(),
			pushPhase: "pending",
			status: "capturing",
			exitCode: null,
			detail: null,
		};
		if (!(await store.reserve(job)))
			throw new Error("This Implementer thread already has an outstanding remote test.");
		try {
			job.commit = (await snapshots.capture(job.worktreePath, id, [workflow])).commitSha;
		} catch (error) {
			const detail =
				error instanceof Error && snapshotFailures.has(error.message)
					? error.message
					: error instanceof Error
						  && error.message
								=== `Generated snapshot path collides with an existing path: ${workflow.path}`
						? "The generated workflow path collides with a worktree path. Move it or retry the remote test."
						: "Forge could not capture the worktree. Check its Git state and file accessibility.";
			await this.finish(job, "failed", detail, false);
			throw new Error(detail);
		}
		job.status = "pending";
		await store.save(job);
		if (!this.shutdownSignal.signal.aborted) this.start(job);
		return { jobId: id };
	}

	async getLogs(threadId: string, jobId: string): Promise<RemoteTestResult> {
		const job = await this.deps.store.get(threadId, jobId);
		if (!job) throw new Error("Remote test job not found.");
		if (!job.finishedAt || job.githubJobId === undefined)
			return { ...EMPTY_LOG, status: job.status, exitCode: job.exitCode, detail: job.detail };
		const log = await this.readLogs(job);
		const detail = log.detail ?? (log.exitCode === null ? job.detail : null);
		return { ...log, status: job.status, exitCode: job.exitCode ?? log.exitCode, detail };
	}

	async recover(): Promise<void> {
		let afterId = "";
		while (!this.shutdownSignal.signal.aborted) {
			const records = await this.deps.store.unfinished(afterId);
			if (records.length === 0) return;
			for (const job of records) {
				afterId = job.id;
				if (this.shutdownSignal.signal.aborted) return;
				this.start(job);
			}
		}
	}

	async shutdown(): Promise<void> {
		this.shutdownSignal.abort();
		await Promise.allSettled(this.submissions);
		await Promise.all(this.workers.values());
	}

	private start(job: RemoteTestJob): void {
		if (this.workers.has(job.id)) return;
		const worker = this.execute(job)
			.catch(() => {
				this.logger.error(
					{ jobId: job.id },
					"Remote test processing stopped. Check Forge storage and restart to recover.",
				);
			})
			.finally(() => this.workers.delete(job.id));
		this.workers.set(job.id, worker);
	}

	private async execute(job: RemoteTestJob): Promise<void> {
		const { github, store, now } = this.deps;
		const signal = this.shutdownSignal.signal;
		if (job.finishedAt) return this.clean(job);
		if (job.status === "capturing") {
			return this.finish(
				job,
				"interrupted",
				"Forge restarted before capture was recorded. Submit the command again.",
			);
		}
		const remaining = () => Date.parse(job.deadlineAt) - now().getTime();
		if (!job.runnerResult) {
			if (!job.commit) return this.finish(job, "failed", "The remote test snapshot is unavailable.");
			const run: RemoteRun = {
				id: job.id,
				projectId: job.projectId,
				commit: job.commit,
				branch: job.branch,
				workflowPath: job.workflowPath,
				workflowName: "Forge remote test",
				event: "push",
				state: job.status === "running" ? "running" : "pending",
				createdAt: job.createdAt,
				startedAt: null,
				finishedAt: null,
				failure: null,
				jobs: [],
				remoteRun: {
					repository: job.repository,
					branch: job.branch,
					deadlineAt: job.deadlineAt,
					pushPhase: job.pushPhase,
					runId: job.runId,
					attempt: job.attempt,
				},
			};
			await github.executeRemoteTest(run, signal, async (current, deadlineExceeded = false) => {
				const { pushPhase, runId, attempt, conclusion } = current.remoteRun;
				Object.assign(job, { pushPhase, runId, attempt });
				if (current.state === "running") job.status = "running";
				const test = current.jobs.find(({ name }) => name === "remote-test");
				job.githubJobId = test?.githubJobId ?? job.githubJobId;
				if (
					current.finishedAt
					&& (current.state === "succeeded"
						|| current.state === "failed"
						|| current.state === "cancelled"
						|| current.state === "skipped")
				) {
					job.runnerResult = {
						state: current.state,
						conclusion:
							conclusion === "timed_out" || conclusion === "cancelled"
								? conclusion
								: (test?.githubConclusion ?? conclusion),
						failure: current.failure,
						deadlineExceeded,
					};
				}
				await store.save(job);
			});
		}
		if (signal.aborted || !job.runnerResult) return;
		const { conclusion, failure, state, deadlineExceeded } = job.runnerResult;
		if (conclusion === "timed_out" || deadlineExceeded)
			return this.finish(job, "timed-out", failure ?? "GitHub Actions timed out while running the remote test.");
		if (state === "cancelled" || conclusion === "cancelled")
			return this.finish(
				job,
				"cancelled",
				"GitHub Actions cancelled the remote test. Check the run and retry if needed.",
			);
		if (conclusion === undefined && failure) return this.finish(job, "failed", failure);
		if (job.githubJobId === undefined || state === "skipped" || conclusion === "skipped")
			return this.finish(job, "setup-failed", SETUP_FAILED);

		let log: RemoteTestLogResult = { ...EMPTY_LOG, detail: LOG_DEADLINE };
		while (!signal.aborted && remaining() > 0) {
			const timer = new AbortController();
			try {
				const result = await Promise.race([
					this.readLogs(job),
					this.deps.sleep(remaining(), AbortSignal.any([timer.signal, signal])).then(
						() => undefined,
						() => undefined,
					),
				]);
				if (signal.aborted) return;
				if (!result || remaining() <= 0) break;
				log = result;
				if (
					log.exitCode !== null
					|| log.detail?.startsWith("No command output frame")
					|| log.detail?.startsWith("The command's exit code")
				)
					break;
			} finally {
				timer.abort();
			}
			await this.deps.sleep(Math.max(0, Math.min(10_000, remaining())), signal).catch(() => {});
		}
		if (signal.aborted) return;
		job.exitCode = log.exitCode;
		const status =
			log.exitCode !== null
				? log.exitCode === 0
					? "succeeded"
					: "failed"
				: log.detail?.startsWith("No command output frame")
					? "setup-failed"
					: state;
		await this.finish(job, status, log.detail);
	}

	private async readLogs(job: RemoteTestJob): Promise<RemoteTestLogResult> {
		try {
			return await this.deps.logs.read(job.repository, job.githubJobId!, job.id);
		} catch {
			return { ...EMPTY_LOG, detail: LOG_UNAVAILABLE };
		}
	}

	private repositoryPath(job: RemoteTestJob): string {
		return join(this.deps.dataDirectory, "repositories", `${job.projectId}.git`);
	}

	private async findCaptureRef(job: RemoteTestJob): Promise<string | undefined> {
		const context = ["-C", this.repositoryPath(job), "show-ref"];
		const ref = `refs/forge/remote-tests/${job.id}`;
		try {
			await this.deps.git.run([...context, "--exists", ref]);
		} catch (error) {
			if (error instanceof GitError && error.exitCode === 2) return undefined;
			throw error;
		}
		return (await this.deps.git.run([...context, "--verify", "--hash", ref])).trim();
	}

	private async finish(
		job: RemoteTestJob,
		status: RemoteTestJob["status"],
		detail: string | null,
		notify = true,
	): Promise<void> {
		Object.assign(job, { status, detail, finishedAt: this.deps.now().toISOString() });
		await this.deps.store.save(job);
		await this.clean(job);
		if (!notify || this.shutdownSignal.signal.aborted) return;
		const { id: jobId, projectId, ticketId, threadId, exitCode } = job;
		try {
			await this.deps.onCompletion?.({ jobId, projectId, ticketId, threadId, status, exitCode, detail });
		} catch {
			this.logger.warn({ jobId }, "Remote test completion could not be delivered.");
		}
	}

	private async clean(job: RemoteTestJob): Promise<void> {
		try {
			// Capture may have created its ref immediately before Forge stopped.
			const commit = job.commit ?? (job.status === "interrupted" ? await this.findCaptureRef(job) : undefined);
			if (commit) await this.deps.snapshots.cleanup(this.repositoryPath(job), job.id, commit);
			await this.deps.store.cleaned(job.id);
		} catch {
			this.logger.warn({ jobId: job.id }, "Remote test snapshot cleanup deferred until restart.");
		}
	}
}

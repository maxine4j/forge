import { join } from "node:path";

import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { PipelineJob, PipelineRun } from "@forge/contracts/pipelines";
import { z } from "zod";

import { GitError, type IGitTransport } from "../repositories/git-transport.ts";
import { GithubReadError } from "./errors.ts";
import type { IGithubActionsClient } from "./github-actions-client.ts";
import type { IPipelineStore } from "./pipeline-store.ts";

const runStatus = z.object({ status: z.string(), conclusion: z.string().nullable() });
const timestamps = {
	started_at: z.string().nullable().optional(),
	completed_at: z.string().nullable().optional(),
};
const remoteRun = runStatus.extend({
	id: z.int().positive(),
	run_attempt: z.int().positive(),
	path: z.string(),
	event: z.string(),
	head_branch: z.string().nullable(),
	head_sha: z.string(),
	repository: z.object({ full_name: z.string() }).nullable(),
	run_started_at: z.string().nullable().optional(),
	updated_at: z.string().optional(),
});
const remoteJob = runStatus.extend({
	...timestamps,
	id: z.int().positive(),
	name: z.string(),
	steps: z
		.array(runStatus.extend({ ...timestamps, name: z.string(), number: z.int() }))
		.nullable()
		.optional(),
});
const runPage = z.object({ total_count: z.int().nonnegative(), workflow_runs: z.array(remoteRun) });
const jobPage = z.object({ total_count: z.int().nonnegative(), jobs: z.array(remoteJob) });
export type RemoteRun = PipelineRun & { remoteRun: NonNullable<PipelineRun["remoteRun"]> };
type RemoteTestCheckpoint = (run: RemoteRun, deadlineExceeded?: boolean) => Promise<void>;

function state(value: z.infer<typeof runStatus>): PipelineRun["state"] {
	if (["queued", "requested", "waiting", "pending"].includes(value.status)) return "pending";
	if (value.status !== "completed") return "running";
	switch (value.conclusion) {
		case "success":
			return "succeeded";
		case "cancelled":
			return "cancelled";
		case "skipped":
		case "neutral":
			return "skipped";
		default:
			return "failed";
	}
}

export class GithubActionsProvider {
	constructor(
		private readonly dataDirectory: string,
		private readonly git: IGitTransport,
		private readonly client: IGithubActionsClient,
		private readonly store: Pick<IPipelineStore, "save" | "cleaned">,
		private readonly now: () => Date,
		private readonly sleep: ISleep,
	) {}

	check(repository: string): Promise<void> {
		return this.client.check(repository);
	}

	async execute(run: RemoteRun, dispatch: boolean, shutdown: AbortSignal): Promise<void> {
		await this.executeRun(run, dispatch, shutdown, (current) => this.store.save(current));
		if (run.finishedAt !== null) await this.store.cleaned(run.id);
	}

	executeRemoteTest(run: RemoteRun, shutdown: AbortSignal, checkpoint: RemoteTestCheckpoint): Promise<void> {
		return this.executeRun(run, run.remoteRun.pushPhase === "pending", shutdown, checkpoint, true);
	}

	private async executeRun(
		run: RemoteRun,
		dispatch: boolean,
		shutdown: AbortSignal,
		checkpoint: RemoteTestCheckpoint,
		remoteTest = false,
	): Promise<void> {
		const deadline = Date.parse(run.remoteRun.deadlineAt);
		const timeout = new AbortController();
		const timer = new AbortController();
		const signal = AbortSignal.any([shutdown, timeout.signal]);
		const remaining = () => deadline - this.now().getTime();
		if (remaining() <= 0) timeout.abort();
		else
			void this.sleep(remaining(), timer.signal).then(
				() => timeout.abort(),
				() => {},
			);
		let conclusion: z.infer<typeof remoteRun> | undefined;
		let failure: string | undefined;
		try {
			if (dispatch && !signal.aborted) failure = await this.push(run, signal, checkpoint, remoteTest);
			let delay = 10_000;
			while (!failure && !signal.aborted && remaining() > 0) {
				let wait = 10_000;
				try {
					const observed = conclusion ?? (await this.observe(run, signal, checkpoint, remoteTest));
					if (observed) {
						const currentState = state(observed);
						if (observed.status === "completed") conclusion = observed;
						else if (run.state !== currentState) {
							run.state = currentState;
							if (currentState === "running")
								run.startedAt ??= observed.run_started_at ?? this.now().toISOString();
							await checkpoint(run);
						}
						run.jobs = await this.jobs(run, signal);
						await checkpoint(run);
						if (conclusion) break;
					}
					delay = 10_000;
				} catch (error) {
					if (signal.aborted) break;
					if (!(error instanceof GithubReadError)) throw error;
					if (!error.transient) {
						failure = "GitHub Actions results could not be read.";
						break;
					}
					wait = Math.max(delay, error.retryAfterMs);
					delay = Math.min(delay * 2, 60_000);
				}
				await this.sleep(Math.max(0, Math.min(wait, remaining())), signal).catch(() => {});
			}
			if (shutdown.aborted && (remoteTest || !conclusion)) return;
			run.remoteRun.conclusion = conclusion?.conclusion ?? undefined;
			run.state = conclusion ? state(conclusion) : "failed";
			run.startedAt ??= conclusion?.run_started_at ?? null;
			run.finishedAt = conclusion?.updated_at ?? this.now().toISOString();
			run.failure = conclusion
				? run.state === "failed"
					? "GitHub Actions completed unsuccessfully."
					: null
				: (failure
					?? (run.remoteRun.runId === undefined
						? "No matching GitHub Actions run appeared before the deadline."
						: remoteTest
							? "GitHub Actions exceeded the remote test deadline."
							: "GitHub Actions exceeded the pipeline deadline."));
			for (const job of run.jobs) {
				if (job.state === "running" || job.state === "pending") {
					job.state = "interrupted";
					job.finishedAt = run.finishedAt;
				}
				for (const step of job.steps) {
					if (step.state === "running" || step.state === "pending") {
						step.state = "interrupted";
						step.finishedAt = run.finishedAt;
					}
				}
			}
			await checkpoint(run, !conclusion && !failure && (timeout.signal.aborted || remaining() <= 0));
		} finally {
			timer.abort();
		}
	}

	private async push(
		run: RemoteRun,
		signal: AbortSignal,
		checkpoint: RemoteTestCheckpoint,
		remoteTest: boolean,
	): Promise<string | undefined> {
		const remote = run.remoteRun;
		const ref = `refs/heads/${remote.branch}`;
		// Once this checkpoint is durable, recovery only observes the saved identity.
		remote.pushPhase = "pushing";
		await checkpoint(run);
		if (signal.aborted) return undefined;
		try {
			const output = await this.git.run(
				[
					"-C",
					join(this.dataDirectory, "repositories", `${run.projectId}.git`),
					"push",
					"--porcelain",
					"--no-follow-tags",
					"--recurse-submodules=no",
					`--force-with-lease=${ref}:`,
					"--",
					`https://github.com/${remote.repository}.git`,
					`${run.commit}:${ref}`,
				],
				undefined,
				signal,
			);
			const update = output
				.split("\n")
				.map((line) => line.split("\t"))
				.find(([, refspec]) => refspec === `${run.commit}:${ref}`);
			if (remoteTest && update?.[0] === "=") return "The generated GitHub Actions branch already exists.";
			if (update?.[0] !== "*")
				return remoteTest
					? undefined
					: "The generated GitHub Actions branch already exists or its creation could not be verified.";
		} catch (error) {
			if (error instanceof GitError && error.leaseRejected)
				return "The generated GitHub Actions branch already exists.";
			if (remoteTest) return undefined;
			return "The selected commit could not be pushed to the GitHub Actions repository.";
		}
		remote.pushPhase = "pushed";
		await checkpoint(run);
		return undefined;
	}

	private async observe(
		run: RemoteRun,
		signal: AbortSignal,
		checkpoint: RemoteTestCheckpoint,
		originalAttempt: boolean,
	) {
		const remote = run.remoteRun;
		const base = `repos/${remote.repository}/actions/runs`;
		const matches = (candidate: z.infer<typeof remoteRun>) =>
			candidate.repository?.full_name.toLowerCase() === remote.repository.toLowerCase()
			&& candidate.path === run.workflowPath
			&& candidate.event === "push"
			&& candidate.head_branch === remote.branch
			&& candidate.head_sha === run.commit;
		const readAttempt = async () => {
			const candidate = await this.client.read(
				`${base}/${remote.runId}/attempts/${remote.attempt}`,
				remoteRun,
				signal,
			);
			if (!matches(candidate) || candidate.id !== remote.runId || candidate.run_attempt !== remote.attempt)
				throw new GithubReadError(originalAttempt);
			return candidate;
		};
		if (remote.runId !== undefined) return readAttempt();
		const query = new URLSearchParams({
			branch: remote.branch,
			event: "push",
			head_sha: run.commit,
			per_page: "100",
		});
		for (let page = 1; page <= 10; page++) {
			const result = await this.client.read(`${base}?${query}&page=${page}`, runPage, signal);
			const candidate = result.workflow_runs.find(matches);
			if (candidate) {
				remote.runId = candidate.id;
				// Run listings can report the latest rerun. A remote test belongs to its original push.
				remote.attempt = originalAttempt ? 1 : candidate.run_attempt;
				await checkpoint(run);
				return remote.attempt === candidate.run_attempt ? candidate : readAttempt();
			}
			if (result.total_count <= page * 100 || result.workflow_runs.length < 100) break;
		}
		return undefined;
	}

	private async jobs(run: RemoteRun, signal: AbortSignal): Promise<PipelineJob[]> {
		const { repository, runId, attempt } = run.remoteRun;
		const base = `repos/${repository}/actions/runs/${runId}/attempts/${attempt}/jobs?per_page=100`;
		const jobs = new Map(run.jobs.map((job) => [job.id, job]));
		const existing = new Set(jobs.keys());
		let received = 0;
		for (let page = 1; page <= 100; page++) {
			const result = await this.client.read(`${base}&page=${page}`, jobPage, signal);
			received += result.jobs.length;
			for (const job of result.jobs) {
				jobs.set(String(job.id), {
					id: String(job.id),
					githubJobId: job.id,
					githubConclusion: job.conclusion ?? null,
					name: job.name,
					matrix: {},
					state: state(job),
					startedAt: job.started_at ?? null,
					finishedAt: job.completed_at ?? null,
					steps: (job.steps ?? [])
						.toSorted((a, b) => a.number - b.number)
						.map((step) => ({
							id: String(step.number),
							name: step.name,
							order: step.number,
							phase: "",
							state: state(step),
							startedAt: step.started_at ?? null,
							finishedAt: step.completed_at ?? null,
						})),
				});
			}
			if (received >= result.total_count || result.jobs.length === 0) break;
		}
		const added = [...jobs.values()].filter((job) => !existing.has(job.id));
		return [...run.jobs.map((job) => jobs.get(job.id)!), ...added.sort((a, b) => a.githubJobId! - b.githubJobId!)];
	}
}

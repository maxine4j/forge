import { createLogger } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import {
	pipelineInputSchema,
	type PipelineBuildLogs,
	type PipelineInput,
	type PipelineRun,
	type PipelineDiscovery,
	type PipelineRunSummary,
} from "@forge/contracts/pipelines";
import type { ForgeSettings } from "@forge/contracts/settings";

import type { Actor } from "../auth/types.ts";
import { ProjectUnavailableError } from "../projects/errors.ts";
import type { IProjectService } from "../projects/project-service.ts";
import { PipelineError } from "./errors.ts";
import type { IWorkflowDiscovery } from "./git-snapshot-client.ts";
import type { IGithubActionsAccess } from "./github-actions-access.ts";
import type { IPipelineProvider } from "./pipeline-provider.ts";
import type { IPipelineStore } from "./pipeline-store.ts";
import type { DiscoveredWorkflow } from "./workflow.ts";

export interface IPipelineService {
	discover(actor: Actor, projectId: string, branch: string): Promise<PipelineDiscovery>;
	submit(actor: Actor, projectId: string, input: PipelineInput): Promise<PipelineRun>;
	history(actor: Actor, projectId: string, offset: number): Promise<{ runs: PipelineRunSummary[]; hasMore: boolean }>;
	get(actor: Actor, projectId: string, runId: string): Promise<PipelineRun>;
	logs(actor: Actor, projectId: string, runId: string, build: number): Promise<PipelineBuildLogs>;
}
export class PipelineService implements IPipelineService {
	private active: { abort: AbortController; done: Promise<void> } | undefined;
	private submitting = false;
	private maintainingStorage = false;
	private closing = false;
	private submission: Promise<void> | undefined;
	private readonly log = createLogger(PipelineService.name);
	constructor(
		private readonly projects: Pick<IProjectService, "get">,
		private readonly store: IPipelineStore,
		private readonly workflows: IWorkflowDiscovery,
		private readonly provider: IPipelineProvider,
		private readonly id: () => string,
		private readonly now: () => Date,
		private readonly sleep: ISleep,
		private readonly deadlineMs = 60 * 60 * 1000,
		private readonly ci?: {
			provider: () => ForgeSettings["ciProvider"];
			github: IGithubActionsAccess;
		},
	) {}
	private async authorize(actor: Actor, projectId: string): Promise<void> {
		if ((await this.projects.get(actor, projectId)).status !== "ready") throw new ProjectUnavailableError();
	}
	async discover(actor: Actor, projectId: string, branch: string): Promise<PipelineDiscovery> {
		await this.authorize(actor, projectId);
		try {
			const remote = this.ci?.provider().kind === "github-actions";
			const { commit, workflows } = await this.workflows.discover(projectId, branch);
			return {
				commit,
				workflows: workflows.map((workflow) => {
					const { path, name, events } = workflow;
					return { path, name, events, messages: remote ? [] : this.provider.validate(workflow).messages };
				}),
			};
		} catch {
			throw new PipelineError(
				"pipeline-invalid",
				"Branch or workflow files are unavailable. Refresh the branch selection.",
			);
		}
	}
	async submit(actor: Actor, projectId: string, value: PipelineInput): Promise<PipelineRun> {
		await this.authorize(actor, projectId);
		const parsed = pipelineInputSchema.safeParse(value);
		if (!parsed.success) throw new PipelineError("pipeline-invalid", "Select a valid branch, workflow and event.");
		if (this.storageBusy()) throw new PipelineError("pipeline-busy");
		if (this.closing) throw new PipelineError("pipeline-unavailable");
		this.submitting = true;
		let submitted!: () => void;
		this.submission = new Promise<void>((resolve) => {
			submitted = resolve;
		});
		try {
			const input = parsed.data;
			const ciProvider = this.ci?.provider();
			let discovery;
			try {
				discovery = await this.workflows.discover(projectId, input.branch);
			} catch {
				throw new PipelineError("pipeline-invalid", "Branch unavailable. Refresh the pipeline selection.");
			}
			const workflow = discovery.workflows.find((workflow) => workflow.path === input.workflowPath);
			if (!workflow || !workflow.events.includes(input.event))
				throw new PipelineError(
					"pipeline-invalid",
					"Workflow or event changed. Refresh the pipeline selection.",
				);
			if (this.ci && ciProvider?.kind === "github-actions") {
				await this.ci.github.check(ciProvider.repository);
				throw new PipelineError("github-actions-unavailable", "GitHub Actions execution is pending.");
			}
			const { jobs, messages } = this.provider.validate(workflow, input.event);
			if (messages.length) throw new PipelineError("pipeline-invalid", messages.join(" ").slice(0, 1000));
			await this.provider.checkAvailability();
			if (this.closing) throw new PipelineError("pipeline-unavailable");
			const run: PipelineRun = {
				...input,
				id: this.id(),
				projectId,
				commit: discovery.commit,
				workflowName: workflow.name,
				state: "pending",
				createdAt: this.now().toISOString(),
				startedAt: null,
				finishedAt: null,
				failure: null,
				jobs: structuredClone(jobs),
			};
			await this.store.save(run);
			const response = structuredClone(run);
			const abort = new AbortController();
			const done = this.execute(run, workflow, abort)
				.catch((err: unknown) =>
					this.log.error({ err, runId: run.id }, "Pipeline persistence or cleanup failed"),
				)
				.finally(() => {
					this.active = undefined;
				});
			this.active = { abort, done };
			return response;
		} finally {
			this.submitting = false;
			submitted();
		}
	}
	async history(actor: Actor, projectId: string, offset: number) {
		await this.authorize(actor, projectId);
		const runs = await this.store.list(projectId, offset);
		return { runs: runs.slice(0, 20).map(({ jobs: _jobs, ...summary }) => summary), hasMore: runs.length > 20 };
	}
	async get(actor: Actor, projectId: string, id: string): Promise<PipelineRun> {
		await this.authorize(actor, projectId);
		const run = await this.store.get(id);
		if (!run || run.projectId !== projectId) throw new PipelineError("pipeline-not-found");
		return run;
	}
	async logs(actor: Actor, projectId: string, id: string, build: number): Promise<PipelineBuildLogs> {
		const run = await this.get(actor, projectId, id);
		const job = run.jobs[build];
		if (!job) throw new PipelineError("pipeline-not-found");
		try {
			return await this.provider.buildLogs(run.id, job);
		} catch (err) {
			this.log.error({ err, runId: run.id }, "Pipeline diagnostics unavailable");
			throw new PipelineError("pipeline-unavailable", "Build logs are unavailable.");
		}
	}
	storageBusy(): boolean {
		return this.submitting || this.active !== undefined || this.maintainingStorage;
	}
	async withStorageMaintenance<T>(operation: () => Promise<T>): Promise<T> {
		if (this.storageBusy()) throw new PipelineError("pipeline-busy");
		this.maintainingStorage = true;
		try {
			return await operation();
		} finally {
			this.maintainingStorage = false;
		}
	}
	private async execute(run: PipelineRun, workflow: DiscoveredWorkflow, abort: AbortController): Promise<void> {
		const timer = new AbortController();
		let timedOut = false;
		let dirty = false;
		let writing: Promise<void> | undefined;
		const persist = () => {
			dirty = true;
			writing ??= (async () => {
				while (dirty) {
					dirty = false;
					await this.store.save(structuredClone(run));
				}
			})()
				.catch(() => {
					abort.abort();
				})
				.finally(() => {
					writing = undefined;
				});
		};
		void this.sleep(this.deadlineMs, timer.signal).then(
			() => {
				timedOut = true;
				abort.abort();
			},
			() => {},
		);
		try {
			run.state = "running";
			run.startedAt = this.now().toISOString();
			await this.store.save(run);
			const outcome = await this.provider.execute(run, workflow, abort.signal, (jobs) => {
				run.jobs = jobs;
				persist();
			});
			run.state = outcome.state;
			run.failure = outcome.failure;
		} catch {
			run.state = "failed";
			run.failure = "Pipeline execution failed before completion.";
		} finally {
			timer.abort();
			await writing;
			if (abort.signal.aborted) {
				run.state = this.closing ? "interrupted" : "failed";
				run.failure = timedOut ? "Pipeline exceeded its 60-minute deadline." : "Pipeline interrupted.";
			}
			run.finishedAt = this.now().toISOString();
			this.settleJobs(run, run.state === "succeeded" ? "skipped" : "interrupted", run.finishedAt);
			await this.store.save(run);
			await this.clean(run);
		}
	}
	private settleJobs(run: PipelineRun, state: "skipped" | "interrupted", at: string): void {
		for (const job of run.jobs) {
			if (job.state === "pending" || job.state === "running") {
				job.state = state;
				job.finishedAt = at;
			}
			for (const step of job.steps) {
				if (step.state === "pending" || step.state === "running") {
					step.state = state;
					step.finishedAt = at;
				}
			}
		}
	}
	private async clean(run: PipelineRun): Promise<void> {
		try {
			await this.provider.cleanup(run.id);
			await this.store.cleaned(run.id);
		} catch (err) {
			this.log.warn({ err, runId: run.id }, "Pipeline cleanup deferred until restart");
		}
	}
	async recover(): Promise<void> {
		let afterId = "";
		for (;;) {
			const records = await this.store.unfinished(afterId);
			if (!records.length) break;
			for (const run of records) {
				afterId = run.id;
				if (!["pending", "running"].includes(run.state)) {
					await this.clean(run);
					continue;
				}
				run.state = "interrupted";
				run.failure = "Forge restarted; workflow was not replayed.";
				run.finishedAt ??= this.now().toISOString();
				this.settleJobs(run, "interrupted", run.finishedAt);
				await this.store.save(run);
				await this.clean(run);
			}
		}
	}
	async shutdown(): Promise<void> {
		this.closing = true;
		await this.submission;
		this.active?.abort.abort();
		await this.active?.done;
	}
}

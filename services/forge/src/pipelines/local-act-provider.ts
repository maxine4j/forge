import type { PipelineJob, PipelineRun } from "@forge/contracts/pipelines";

import type { IActProcess } from "./act-process.ts";
import { PipelineError } from "./errors.ts";
import type { IActSnapshots } from "./git-snapshot-client.ts";
import type { IPipelineProvider, PipelineOutcome } from "./pipeline-provider.ts";
import { applyStatus, buildLogs } from "./status-parser.ts";
import { validateActWorkflow, type DiscoveredWorkflow } from "./workflow.ts";

export class LocalActProvider implements IPipelineProvider {
	constructor(
		private readonly snapshots: IActSnapshots,
		private readonly process: IActProcess,
		private readonly now: () => Date,
	) {}

	validate(workflow: DiscoveredWorkflow, event?: string) {
		const { jobs, messages } = validateActWorkflow(workflow, event);
		return { jobs, messages };
	}

	async checkAvailability(): Promise<void> {
		try {
			await this.process.available();
		} catch {
			throw new PipelineError("docker-unavailable");
		}
	}

	async execute(
		run: Readonly<PipelineRun>,
		workflow: DiscoveredWorkflow,
		signal: AbortSignal,
		progress: (jobs: PipelineJob[]) => void,
	): Promise<PipelineOutcome> {
		const status = structuredClone(run);
		try {
			signal.throwIfAborted();
			const execution = await this.snapshots.create(run.id, run.projectId, run.commit, run, workflow);
			signal.throwIfAborted();
			const code = await this.process.run(execution, run, signal, (line) => {
				if (applyStatus(status, line, this.now().toISOString())) progress(structuredClone(status.jobs));
			});
			return code === 0
				? { state: "succeeded", failure: null }
				: { state: "failed", failure: `act exited with code ${code}.` };
		} catch {
			return {
				state: "failed",
				failure: "Pipeline execution failed before completion. Check the workflow and Docker availability.",
			};
		}
	}

	async cleanup(runId: string): Promise<void> {
		await this.process.cleanup(runId);
		await this.snapshots.remove(runId);
	}

	async buildLogs(runId: string, job: PipelineJob) {
		return buildLogs(await this.snapshots.readDiagnostics(runId), job);
	}
}

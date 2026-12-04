import type { PipelineBuildLogs, PipelineJob, PipelineRun } from "@forge/contracts/pipelines";

import type { DiscoveredWorkflow } from "./workflow.ts";

export type PipelineOutcome = { state: "succeeded"; failure: null } | { state: "failed"; failure: string };

export interface IPipelineProvider {
	/** Without an event, return validation messages for workflow discovery. */
	validate(workflow: DiscoveredWorkflow, event?: string): { jobs: PipelineJob[]; messages: string[] };
	checkAvailability(): Promise<void>;
	/** Report independent snapshots of job progress until execution settles. */
	execute(
		run: Readonly<PipelineRun>,
		workflow: DiscoveredWorkflow,
		signal: AbortSignal,
		progress: (jobs: PipelineJob[]) => void,
	): Promise<PipelineOutcome>;
	cleanup(runId: string): Promise<void>;
	buildLogs(runId: string, job: PipelineJob): Promise<PipelineBuildLogs>;
}

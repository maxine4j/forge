import { z } from "zod";

import { branchNameSchema } from "../repository.ts";
import { ciProviderSchema } from "../settings/index.ts";

// eslint-disable-next-line no-control-regex
export const workflowPathSchema = z.string().regex(/^\.github\/workflows\/[^/\\\x00-\x1f]+\.ya?ml$/u);

export const pipelineStateSchema = z.enum([
	"pending",
	"running",
	"succeeded",
	"failed",
	"skipped",
	"cancelled",
	"interrupted",
]);
export const pipelineInputSchema = z.strictObject({
	branch: branchNameSchema,
	workflowPath: workflowPathSchema,
	event: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/u),
});
export const pipelineStepSchema = z.object({
	id: z.string(),
	name: z.string(),
	order: z.number(),
	phase: z.string(),
	state: pipelineStateSchema,
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
});
export const pipelineJobSchema = z.object({
	id: z.string(),
	githubJobId: z.int().positive().optional(),
	name: z.string(),
	needs: z.array(z.string()).optional(),
	matrix: z.record(z.string(), z.unknown()),
	state: pipelineStateSchema,
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
	steps: z.array(pipelineStepSchema),
});
export const pipelineBuildLogsSchema = z.object({
	available: z.boolean(),
	truncated: z.boolean(),
	lines: z.array(z.object({ stepId: z.string().nullable(), phase: z.string(), text: z.string() })),
});
export const pipelineRemoteRunSchema = z
	.object({
		repository: ciProviderSchema.options[1].shape.repository,
		branch: branchNameSchema,
		deadlineAt: z.iso.datetime(),
		pushPhase: z.enum(["pending", "pushing", "pushed"]),
		runId: z.int().positive().optional(),
		attempt: z.int().positive().optional(),
		conclusion: z.string().optional(),
	})
	.refine(({ runId, attempt }) => (runId === undefined) === (attempt === undefined), {
		message: "GitHub run ID and attempt must be recorded together.",
	});
export const pipelineRunSchema = pipelineInputSchema.extend({
	id: z.uuid(),
	projectId: z.uuid(),
	commit: z.string().regex(/^[a-f0-9]{40}$/u),
	workflowName: z.string(),
	state: pipelineStateSchema,
	createdAt: z.string(),
	startedAt: z.string().nullable(),
	finishedAt: z.string().nullable(),
	failure: z.string().nullable(),
	provider: z.enum(["local-act", "github-actions"]).default("local-act"),
	remoteRun: pipelineRemoteRunSchema.optional(),
	ticketId: z
		.string()
		.regex(/^TASK-\d+$/u)
		.optional(),
	requiredCheck: z.object({ policyRevision: z.string() }).optional(),
	jobs: z.array(pipelineJobSchema),
});
export const pipelineDiscoverySchema = z.object({
	commit: z.string(),
	workflows: z.array(
		z.object({
			path: z.string(),
			name: z.string(),
			events: z.array(z.string()),
			messages: z.array(z.string()),
		}),
	),
});
export const pipelineRunSummarySchema = pipelineRunSchema.omit({ jobs: true });
export const pipelineHistorySchema = z.object({ runs: z.array(pipelineRunSummarySchema), hasMore: z.boolean() });
// Existing local producers may omit provider; parsing always supplies it on responses.
export type PipelineRun = z.input<typeof pipelineRunSchema>;
export type PipelineRunSummary = z.input<typeof pipelineRunSummarySchema>;
export type PipelineJob = z.infer<typeof pipelineJobSchema>;
export type PipelineBuildLogs = z.infer<typeof pipelineBuildLogsSchema>;
export type PipelineInput = z.infer<typeof pipelineInputSchema>;
export type PipelineDiscovery = z.infer<typeof pipelineDiscoverySchema>;

import { z } from "zod";

import { inferenceProviderSchema } from "../settings/index.ts";

const name = z.string().trim().min(1).max(120);
const concurrentAgents = z.int().positive();
const compactionThresholdTokens = z.int().positive();
export const maxHandoffStops = [1, 2, 3, 4, 5, 10] as const;
/** One finite provider handoff limit; `null` (Unlimited) never stops progression on the count. */
export type MaxHandoffLimit = (typeof maxHandoffStops)[number];
export const defaultMaxHandoffs: MaxHandoffLimit = 3;
const maxHandoffLimitOptions = maxHandoffStops.map((stop) => z.literal(stop));
export const maxHandoffLimitSchema = z.union(maxHandoffLimitOptions);
const maxHandoffs = z.union([...maxHandoffLimitOptions, z.null()]);
const comparisonModel = z.string().trim().min(1).max(256).optional();
const comparisonInput = z
	.string()
	.trim()
	.max(256)
	.transform((value) => value || undefined)
	.optional();
export const modelProviderPatchSchema = z.strictObject({
	name: name.optional(),
	kind: z.enum(["openai", "ollama"]).optional(),
	endpoint: z.string().optional(),
	comparisonModel: comparisonInput.nullable(),
	maxConcurrentAgents: concurrentAgents.optional(),
	compactionThresholdTokens: compactionThresholdTokens.nullable().optional(),
	maxHandoffs: maxHandoffs.optional(),
});
export const modelProviderInputSchema = z.discriminatedUnion("kind", [
	z.strictObject({
		name,
		kind: z.literal("openai"),
		maxConcurrentAgents: concurrentAgents.default(1),
		compactionThresholdTokens: compactionThresholdTokens.optional(),
		maxHandoffs: maxHandoffs.default(defaultMaxHandoffs),
	}),
	z
		.strictObject({
			name,
			kind: z.literal("ollama"),
			endpoint: inferenceProviderSchema.options[1].shape.endpoint,
			comparisonModel: comparisonInput,
			maxConcurrentAgents: concurrentAgents.default(1),
			compactionThresholdTokens: compactionThresholdTokens.optional(),
			maxHandoffs: maxHandoffs.default(defaultMaxHandoffs),
		})
		.refine(
			(value) => URL.parse(value.endpoint)?.pathname.endsWith("/v1") ?? false,
			"Use a Responses API base URL ending in /v1.",
		),
]);
export const modelProviderSchema = z.object({
	id: z.uuid(),
	name,
	kind: z.enum(["openai", "ollama"]),
	endpoint: z.string().optional(),
	comparisonModel,
	retired: z.boolean(),
	maxConcurrentAgents: concurrentAgents.default(1),
	compactionThresholdTokens: compactionThresholdTokens.optional(),
	maxHandoffs: maxHandoffs.default(defaultMaxHandoffs),
	contextWindow: z.int().positive().optional(),
	supportedConcurrency: z.int().positive().optional(),
});
export const modelProvidersSchema = z.array(modelProviderSchema);
export const comparisonModelsSchema = z.object({ models: z.array(z.string().min(1)), defaultModel: z.string().min(1) });
export const modelProviderHealthSchema = z.object({
	providerId: z.uuid(),
	status: z.enum(["healthy", "unhealthy", "usage-limits-reached"]),
});
export const modelProviderHealthListSchema = z.array(modelProviderHealthSchema);
export const relayGpuMemorySchema = z
	.object({ used: z.int().nonnegative(), total: z.int().positive() })
	.refine(({ used, total }) => used <= total);
export const relayMetricsListSchema = z.array(
	z.object({
		providerId: z.uuid(),
		freshness: z.enum(["fresh", "stale", "offline", "unavailable"]),
		receivedAt: z.string().nullable(),
		gpuDataSource: z.enum(["nvtop", "powermetrics", "nvidia-smi", "unavailable"]).optional().catch(undefined),
		gpuMemory: relayGpuMemorySchema.optional().catch(undefined),
		clientCommit: z
			.string()
			.regex(/^[0-9a-f]{40}$/u)
			.optional(),
		macos: z
			.object({
				chipName: z.string().nullable(),
				deviceModel: z.string().nullable(),
				macosVersion: z.string().nullable(),
				ollamaVersion: z.string().nullable(),
				batteryPercent: z.number().nullable(),
				powerWatts: z.number().nullable(),
				powerSource: z.enum(["battery", "ac"]).nullable(),
				gpuUtilization: z.number().nullable(),
				memory: z.object({ total: z.number(), free: z.number() }).nullable(),
			})
			.optional(),
	}),
);
export type RelayMetrics = z.infer<typeof relayMetricsListSchema>[number];
export type ModelProviderHealth = z.infer<typeof modelProviderHealthSchema>;
export type ModelProvider = z.infer<typeof modelProviderSchema>;
export type ModelProviderInput = z.infer<typeof modelProviderInputSchema>;

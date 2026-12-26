import { z } from "zod";

import { epicIdSchema, ticketStatusSchema } from "./tickets/index.ts";

const count = z.int().nonnegative();
const amount = z.number().nonnegative();
const tokens = z.object({ input: count, cached: count, output: count });

export const defaultCostRange = "-7d";
export const costRangeSchema = z
	.string()
	.regex(/^-[1-9]\d*(?:d|hr)$/u)
	.refine((range) => Number.isSafeInteger(Number.parseInt(range, 10)));

export const costPhaseSchema = z.enum(["planning", "implementation", "review", "rebase", "chat", "code-review"]);
export const weeklyObservationSchema = z.object({
	bucketId: z.string(),
	bucket: z.string(),
	observedAt: z.iso.datetime(),
	usedPercent: z.number().min(0).max(100),
	minutes: z.literal(10080),
	resetsAt: z.iso.datetime(),
});
export const weeklyBudgetSchema = z.object({
	window: z.object({ from: z.iso.datetime(), to: z.iso.datetime() }),
	defaultBucketId: z.string().optional(),
	buckets: z.array(
		z.object({
			bucketId: z.string(),
			bucket: z.string(),
			observations: z.array(weeklyObservationSchema),
			remainingPercent: z.number(),
			lastObservedAt: z.iso.datetime(),
			resetsAt: z.iso.datetime(),
			fresh: z.boolean(),
			additionalTickets: count.optional(),
			unavailable: z.enum(["learning", "stale", "reset-passed"]).optional(),
			completedTickets: count,
			coverageHours: amount,
			consumption: amount,
			periodStart: z.iso.datetime().optional(),
			periodEnd: z.iso.datetime().optional(),
		}),
	),
});
export type WeeklyObservation = z.infer<typeof weeklyObservationSchema>;
export type WeeklyBudget = z.infer<typeof weeklyBudgetSchema>;
const providerDetails = z.object({
	apiUsd: amount.optional(),
	uncachedAud: amount.optional(),
	uncachedUsd: amount.optional(),
	pricedTurns: count,
	noPrice: count,
	noFx: count,
	backfilled: count,
	approximate: count,
	durationMs: count,
	timedTurns: count,
	completedTurns: count,
	failedTurns: count,
	interruptedTurns: count,
	unknownOutcome: count,
	partialTurns: count,
	requestUsage: z.object({ requests: count, input: count, output: count }).optional(),
	benchmarkModels: z.array(z.string()),
});
const providerMetrics = tokens.extend({
	turns: count,
	apiAud: amount.optional(),
	incomplete: count,
	incompleteTokens: count,
	details: providerDetails.optional(),
});
const ollamaMetrics = providerMetrics.extend({ weeklySavedPercent: amount.optional(), incompleteWeekly: count });
export const ticketEstimateSchema = tokens.extend({
	turns: count,
	apiUsd: amount.optional(),
	weeklyUsagePercent: amount.optional(),
	effectiveUsd: amount.optional(),
	incomplete: z.object({ api: count, weekly: count, effective: count, conversion: count, tokens: count }),
	weeklyBuckets: z.array(z.object({ bucketId: z.string(), percent: amount })),
	quotaBackfilledTurns: count.optional(),
	localCurrencies: z.array(
		z.object({ currency: z.string(), api: amount.optional(), effective: amount.optional(), incomplete: count }),
	),
	providerTotals: z.object({ openai: providerMetrics, ollama: ollamaMetrics }).optional(),
});
export type CostSummary = z.infer<typeof ticketEstimateSchema>;
const phaseSummary = ticketEstimateSchema.extend({ phase: costPhaseSchema });
export const ticketCostSchema = z.object({
	since: z.iso.datetime(),
	ticket: ticketEstimateSchema,
	phases: z.array(phaseSummary),
});
export type TicketCost = z.infer<typeof ticketCostSchema>;
const costProvider = z.object({ id: z.string(), name: z.string(), workSharePercent: amount });
export const costsSchema = z.object({
	since: z.iso.datetime(),
	providerTotals: z.object({ openai: providerMetrics, ollama: ollamaMetrics }),
	providers: z.array(
		z.discriminatedUnion("kind", [
			costProvider.extend({ ...providerMetrics.shape, kind: z.literal("openai"), current: z.boolean() }),
			costProvider.extend({ ...ollamaMetrics.shape, kind: z.literal("ollama") }),
		]),
	),
	weeklyBudget: weeklyBudgetSchema.optional(),
	quotaAttribution: z.array(
		z.object({ bucketId: z.string(), consumption: amount, allocated: amount, unallocated: amount }),
	),
	totals: ticketEstimateSchema,
	chats: ticketEstimateSchema,
	ticketEstimates: ticketEstimateSchema,
	phases: z.array(phaseSummary),
	days: z.array(tokens.extend({ date: z.iso.date() })),
	hours: z.array(tokens.extend({ date: z.iso.datetime() })).optional(),
	tickets: z.array(
		ticketEstimateSchema.extend({
			id: z.string(),
			title: z.string(),
			epicId: epicIdSchema.optional(),
			status: ticketStatusSchema.optional(),
			archivedAt: z.iso.datetime().optional(),
			phases: z.array(phaseSummary),
		}),
	),
	limits: z
		.object({
			plan: z.string().optional(),
			windows: z.array(
				z.object({
					bucketId: z.string().optional(),
					bucket: z.string(),
					minutes: count.optional(),
					usedPercent: amount,
					resetsAt: z.iso.datetime().optional(),
				}),
			),
		})
		.optional(),
});
export type Costs = z.infer<typeof costsSchema>;

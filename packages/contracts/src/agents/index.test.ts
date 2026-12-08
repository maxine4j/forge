import { expect, test } from "vitest";

import { agentPerformanceSchema, agentThreadSchema, agentViewSchema } from "./index.ts";

const threadId = "123e4567-e89b-42d3-a456-426614174000";
const thread = {
	id: threadId,
	projectId: threadId,
	workspaceId: threadId,
	title: "Chat",
	createdAt: "2026-11-20T00:00:00.000Z",
	status: "completed",
};
const performance = {
	turnId: "turn",
	outputTokens: 100,
	requestCount: 1,
	requestDurationMs: 5000,
	firstTokenLatencyMs: 1000,
	generationDurationMs: 4000,
	state: "complete",
};

test("threads accept an optional prefill start and reject malformed ones", () => {
	expect(agentThreadSchema.safeParse(thread).success).toBe(true);
	expect(agentThreadSchema.safeParse({ ...thread, turnStartedAt: 0 }).success).toBe(true);
	for (const turnStartedAt of [-1, "1800000000000", null, Infinity])
		expect(agentThreadSchema.safeParse({ ...thread, turnStartedAt }).success).toBe(false);
});

test("performance input token counts are optional, non-negative and cached never exceeds input", () => {
	expect(agentPerformanceSchema.safeParse(performance).success).toBe(true);
	expect(
		agentPerformanceSchema.safeParse({ ...performance, inputTokens: 200_534, cachedInputTokens: 200_534 }).success,
	).toBe(true);
	expect(agentPerformanceSchema.safeParse({ ...performance, cachedInputTokens: 200_535 }).success).toBe(false);
	expect(agentPerformanceSchema.safeParse({ ...performance, cachedInputTokens: 1 }).success).toBe(false);
	expect(agentPerformanceSchema.safeParse({ ...performance, inputTokens: -1 }).success).toBe(false);
	expect(agentPerformanceSchema.safeParse({ ...performance, cachedInputTokens: -1 }).success).toBe(false);
});

test("views without the new optional fields still validate", () => {
	expect(
		agentViewSchema.safeParse({
			thread: { ...thread, turnId: "turn" },
			items: [],
			requests: [],
			truncated: false,
			performance,
		}).success,
	).toBe(true);
	expect(
		agentViewSchema.safeParse({
			thread: { ...thread, status: "running", turnId: "turn", turnStartedAt: 1_800_000_000_000 },
			items: [],
			requests: [],
			truncated: false,
			performance: { ...performance, inputTokens: 100, cachedInputTokens: 40 },
		}).success,
	).toBe(true);
});

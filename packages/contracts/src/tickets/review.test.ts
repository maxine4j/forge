import { expect, test } from "vitest";

import {
	ticketExecutionSettingsSchema,
	ticketReviewAreaLabels,
	ticketReviewAreas,
	ticketReviewResponseSchema,
	ticketReviewSchema,
	ticketWorkflowSchema,
} from "./index.ts";

const area = (score: number, summary = "No blocking findings.") => ({ score, summary });
const areas = (score: number) => ({
	correctness: area(score),
	maintainability: area(score),
	performance: area(score),
	security: area(score),
});

test("review settings stay optional and legacy tickets load with review off", () => {
	const legacy = ticketExecutionSettingsSchema.parse({ permissions: "full-access" });
	expect(legacy.reviewEnabled).toBeUndefined();
	expect(legacy.reviewerAgentId).toBeUndefined();
	expect(ticketExecutionSettingsSchema.safeParse({ reviewerAgentId: "not-a-uuid" }).success).toBe(false);
	const reviewerAgentId = "123e4567-e89b-42d3-a456-426614174001";
	expect(ticketExecutionSettingsSchema.parse({ reviewEnabled: true, reviewerAgentId }).reviewerAgentId).toBe(
		reviewerAgentId,
	);
	for (const reviewEnabled of [true, false])
		expect(ticketExecutionSettingsSchema.safeParse({ reviewEnabled }).success).toBe(true);
});

test("review responses require both outcomes, four bounded areas and strict shapes", () => {
	for (const outcome of ["approve", "request-changes"] as const) {
		const response = ticketReviewResponseSchema.parse({ outcome, reviewAreas: areas(100) });
		expect(response.outcome).toBe(outcome);
		for (const key of ticketReviewAreas) expect(ticketReviewAreaLabels[key]).toBeTruthy();
	}
	expect(ticketReviewResponseSchema.safeParse({ outcome: "reject", reviewAreas: areas(0) }).success).toBe(false);
	expect(ticketReviewResponseSchema.safeParse({ reviewAreas: areas(0) }).success).toBe(false);
	for (const score of [-1, 101, 1.5, "80", null] as unknown[])
		expect(
			ticketReviewResponseSchema.safeParse({ outcome: "approve", reviewAreas: areas(score as number) }).success,
		).toBe(false);
	for (const score of [0, 100])
		expect(ticketReviewResponseSchema.safeParse({ outcome: "approve", reviewAreas: areas(score) }).success).toBe(
			true,
		);
});

test("missing, extra and invalid review areas are rejected", () => {
	expect(ticketReviewResponseSchema.safeParse({ outcome: "approve", reviewAreas: areas(50) }).success).toBe(true);
	for (const reviewAreas of [
		{ ...areas(50), correctness: undefined },
		{ ...areas(50), reliability: area(50) },
		{ ...areas(50), correctness: { score: 50 } },
		{ ...areas(50), correctness: { score: 50, summary: "Finding", extra: true } },
	])
		expect(ticketReviewResponseSchema.safeParse({ outcome: "approve", reviewAreas }).success).toBe(false);
});

test("review summaries must be one nonblank paragraph within the limit", () => {
	for (const summary of ["", "   ", "x".repeat(2001), "\u0000text", null, 42]) {
		const reviewAreas = { ...areas(50), security: { score: 50, summary } };
		expect(ticketReviewResponseSchema.safeParse({ outcome: "approve", reviewAreas }).success).toBe(false);
	}
	const summary = "x".repeat(2000);
	expect(
		ticketReviewResponseSchema.safeParse({
			outcome: "request-changes",
			reviewAreas: { ...areas(50), security: { score: 0, summary } },
		}).success,
	).toBe(true);
});

test("saved reviews bind both commits, keep the timestamp and mark supersession", () => {
	const baseSha = "a".repeat(40);
	const candidateSha = "b".repeat(40);
	const reviewedAt = "2026-12-24T00:00:00.000Z";
	const saved = ticketReviewSchema.parse({
		outcome: "approve",
		reviewAreas: areas(88),
		baseSha,
		candidateSha,
		reviewedAt,
	});
	expect(saved).toEqual({ outcome: "approve", reviewAreas: areas(88), baseSha, candidateSha, reviewedAt });
	expect(saved).not.toHaveProperty("superseded");
	expect(ticketReviewSchema.parse({ ...saved, superseded: true }).superseded).toBe(true);
	for (const update of [
		{ baseSha: "not-a-sha" },
		{ candidateSha: undefined },
		{ reviewedAt: "yesterday" },
		{ superseded: false },
		{ reviewerInstructions: "secret" },
	])
		expect(ticketReviewSchema.safeParse({ ...saved, ...update }).success).toBe(false);
});

test("workflow projection carries the review only when present", () => {
	const workflow = { ticketId: "TASK-1", mergeAttempts: 0, phase: "review" as const, state: "queued" as const };
	expect(ticketWorkflowSchema.parse(workflow)).not.toHaveProperty("review");
	const review = ticketReviewSchema.parse({
		outcome: "request-changes",
		reviewAreas: areas(20),
		baseSha: "c".repeat(40),
		candidateSha: "d".repeat(40),
		reviewedAt: "2026-12-24T00:00:00.000Z",
	});
	expect(ticketWorkflowSchema.parse({ ...workflow, review }).review).toEqual(review);
});

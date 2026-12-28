import { z } from "zod";

import { gitShaSchema } from "../workspace.ts";

export const ticketReviewOutcomeSchema = z.enum(["approve", "request-changes"]);
export type TicketReviewOutcome = z.infer<typeof ticketReviewOutcomeSchema>;

/** One nonblank paragraph of findings or rationale, bounded for storage and display. */
export const ticketReviewSummarySchema = z
	.string()
	.max(2000)
	.refine((value) => value.trim().length > 0 && !value.includes("\0"));
export type TicketReviewSummary = z.infer<typeof ticketReviewSummarySchema>;

export const ticketReviewAreaSchema = z.strictObject({
	score: z.int().min(0).max(100),
	summary: ticketReviewSummarySchema,
});
export type TicketReviewArea = z.infer<typeof ticketReviewAreaSchema>;

export const ticketReviewAreasSchema = z.strictObject({
	correctness: ticketReviewAreaSchema,
	maintainability: ticketReviewAreaSchema,
	performance: ticketReviewAreaSchema,
	security: ticketReviewAreaSchema,
});
export type TicketReviewAreas = z.infer<typeof ticketReviewAreasSchema>;

/** Display order and headings of the four quality areas. */
export const ticketReviewAreas = ["correctness", "maintainability", "performance", "security"] as const;
export type TicketReviewAreaKey = (typeof ticketReviewAreas)[number];
export const ticketReviewAreaLabels: Readonly<Record<TicketReviewAreaKey, string>> = {
	correctness: "Correctness",
	maintainability: "Maintainability",
	performance: "Performance",
	security: "Security",
};

export const ticketReviewMinimumScore = 80;

export const ticketReviewFindingSchema = z.strictObject({
	area: z.enum(ticketReviewAreas),
	severity: z.enum(["Critical", "High", "Medium", "Low"]),
	disposition: z.enum(["blocking", "advisory"]),
	summary: ticketReviewSummarySchema,
});

export const ticketReviewResponseSchema = z.strictObject({
	reviewAreas: ticketReviewAreasSchema,
	findings: z.array(ticketReviewFindingSchema),
});
export type TicketReviewResponse = z.infer<typeof ticketReviewResponseSchema>;

/** Persisted review bound to the reviewed candidate and the local main commit it was taken against. */
export const ticketReviewSchema = ticketReviewResponseSchema.extend({
	outcome: ticketReviewOutcomeSchema,
	/** Absent on results recorded before Forge computed the verdict. */
	findings: ticketReviewResponseSchema.shape.findings.optional(),
	/** Pinned local `main` commit the reviewed diff was taken against. */
	baseSha: gitShaSchema,
	/** Candidate branch commit the Reviewer judged. */
	candidateSha: gitShaSchema,
	reviewedAt: z.iso.datetime(),
	/** True once the pending candidate no longer matches `candidateSha`. */
	superseded: z.literal(true).optional(),
});
export type TicketReview = z.infer<typeof ticketReviewSchema>;

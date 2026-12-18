import { expect, test } from "vitest";

import {
	agentFollowUpSchema,
	agentMessageSchema,
	agentPerformanceSchema,
	agentPreviewFeedbackSchema,
	agentThreadSchema,
	agentViewSchema,
} from "./index.ts";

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

/** Minimal JPEG whose first start-of-frame marker declares the given dimensions. */
const jpegBase64 = (width: number, height: number, padBytes = 0): string => {
	const bytes = new Uint8Array(17 + padBytes);
	bytes.set([
		0xff,
		0xd8, // SOI
		0xff,
		0xc0,
		0x00,
		0x0b,
		0x08, // SOF0 with one component
		(height >> 8) & 0xff,
		height & 0xff,
		(width >> 8) & 0xff,
		width & 0xff,
		0x01,
		0x01,
		0x11,
		0x00,
		0xff,
		0xd9, // EOI
	]);
	return Buffer.from(bytes.buffer, 0, bytes.length).toString("base64");
};
const region = (overrides: Record<string, unknown> = {}) => ({
	x: 0,
	y: 0,
	width: 10,
	height: 10,
	note: "Change this",
	...overrides,
});
const feedback = (overrides: Record<string, unknown> = {}) => ({
	image: jpegBase64(64, 32),
	width: 64,
	height: 32,
	revision: 7,
	regions: [region()],
	...overrides,
});

test("preview feedback accepts valid captures and trims region notes", () => {
	const parsed = agentPreviewFeedbackSchema.safeParse(feedback({ regions: [region({ note: "  padded note  " })] }));
	expect(parsed.success).toBe(true);
	if (parsed.success) expect(parsed.data.regions[0]?.note).toBe("padded note");
});

test("preview feedback rejects non-JPEG images and invalid base64", () => {
	expect(agentPreviewFeedbackSchema.safeParse(feedback({ image: "not base64!!" })).success).toBe(false);
	expect(
		agentPreviewFeedbackSchema.safeParse(feedback({ image: Buffer.from("plain text").toString("base64") })).success,
	).toBe(false);
});

test("preview feedback rejects declared dimensions that differ from the JPEG", () => {
	expect(agentPreviewFeedbackSchema.safeParse(feedback({ width: 65 })).success).toBe(false);
	expect(agentPreviewFeedbackSchema.safeParse(feedback({ height: 33 })).success).toBe(false);
	expect(agentPreviewFeedbackSchema.safeParse(feedback({ width: 0 })).success).toBe(false);
	expect(agentPreviewFeedbackSchema.safeParse(feedback({ revision: 0 })).success).toBe(false);
});

test("preview feedback bounds the decoded JPEG at one MiB", () => {
	expect(
		agentPreviewFeedbackSchema.safeParse(feedback({ image: jpegBase64(64, 32, 1024 * 1024 - 17) })).success,
	).toBe(true);
	expect(
		agentPreviewFeedbackSchema.safeParse(feedback({ image: jpegBase64(64, 32, 1024 * 1024 - 16) })).success,
	).toBe(false);
});

test("preview feedback requires 1-10 positive in-bounds regions with bounded notes", () => {
	for (const regions of [
		[],
		Array.from({ length: 11 }, () => region()),
		[region({ x: 55 })],
		[region({ y: 25 })],
		[region({ width: 0 })],
		[region({ height: -1 })],
		[region({ x: 1.5 })],
		[region({ note: "" })],
		[region({ note: "   " })],
		[region({ note: "x".repeat(501) })],
		[region({ extra: true })],
	])
		expect(agentPreviewFeedbackSchema.safeParse(feedback({ regions })).success).toBe(false);
	expect(
		agentPreviewFeedbackSchema.safeParse(feedback({ regions: [region({ note: "x".repeat(500) })] })).success,
	).toBe(true);
	expect(
		agentPreviewFeedbackSchema.safeParse(
			feedback({ regions: Array.from({ length: 10 }, (_, index) => region({ x: index })) }),
		).success,
	).toBe(true);
});

test("follow-ups allow attachment-only text but reject unknown keys and oversized text", () => {
	expect(agentFollowUpSchema.safeParse({ text: " Hello " }).success).toBe(true);
	expect(agentFollowUpSchema.safeParse(agentFollowUpSchema.parse({ text: "  Hello  " })).success).toBe(true);
	expect(agentFollowUpSchema.safeParse({ text: "" }).success).toBe(false);
	expect(agentFollowUpSchema.safeParse({ text: "   " }).success).toBe(false);
	expect(agentFollowUpSchema.safeParse({ text: "x".repeat(8001) }).success).toBe(false);
	expect(agentFollowUpSchema.safeParse({ text: "x".repeat(8000) }).success).toBe(true);
	expect(agentFollowUpSchema.safeParse({ text: "", previewFeedback: feedback() }).success).toBe(true);
	expect(agentFollowUpSchema.safeParse({ text: "   ", previewFeedback: feedback() }).success).toBe(true);
	expect(
		agentFollowUpSchema.safeParse({ text: "", previewFeedback: feedback({ image: "not base64!!" }) }).success,
	).toBe(false);
	expect(agentFollowUpSchema.safeParse({ text: "Hello", providerId: "extra" }).success).toBe(false);
	// The first-message and ticket schemas stay text-only.
	expect(agentMessageSchema.safeParse({ text: "Hello", previewFeedback: feedback() }).success).toBe(false);
	expect(agentMessageSchema.safeParse({ text: "" }).success).toBe(false);
});

test("follow-up batches share the region count and image byte limits", () => {
	const parse = (previewFeedback: unknown) => agentFollowUpSchema.safeParse({ previewFeedback });
	expect(parse(Array.from({ length: 10 }, () => feedback())).success).toBe(true);
	expect(parse([feedback({ regions: Array.from({ length: 10 }, () => region()) }), feedback()]).success).toBe(false);
	const largeCapture = feedback({ image: jpegBase64(64, 32, 600 * 1024) });
	expect(parse([largeCapture, largeCapture]).success).toBe(false);
	expect(parse([]).success).toBe(false);
});

import { z } from "zod";

import type { AgentOptions, AgentSettings } from "./types.ts";

export { readFinalJson, type FinalJsonObject } from "./final-json.ts";

export const agentStatusSchema = z.enum([
	"creating",
	"idle",
	"running",
	"waiting",
	"completed",
	"interrupted",
	"failed",
	"uncertain",
]);
/** Normalized classification of a failed agent turn, shared by full views and delta metadata. */
export const agentTurnFailureSchema = z.enum(["provider-request", "context-window", "usage-limit", "other"]);
export const createAgentSchema = z.strictObject({ title: z.string().trim().min(1).max(120), providerId: z.uuid() });
export const agentSettingsSchema = z.strictObject({
	model: z.string().min(1).max(256).optional(),
	reasoningEffort: z.string().min(1).max(256).optional(),
	permissions: z.enum(["ask", "approve-for-me", "full-access"]).optional(),
});
export const agentMessageSchema = agentSettingsSchema.extend({ text: z.string().trim().min(1).max(8000) });
export const agentResumeSchema = z.strictObject({ retry: z.literal(true).optional() });
export type AgentResume = z.infer<typeof agentResumeSchema>;
export const createProjectChatSchema = agentMessageSchema.extend({ providerId: z.uuid() });
export type CreateProjectChat = z.infer<typeof createProjectChatSchema>;
export const projectChatCapacitySchema = z.strictObject({
	error: z.literal("provider-capacity"),
	providerId: z.uuid(),
	blockingTicket: z
		.strictObject({
			id: z.string().regex(/^TASK-\d+$/),
			key: z.string().regex(/^TASK-\d+$/),
		})
		.optional(),
});
export const projectChatRecoverySchema = z.strictObject({
	error: z.literal("agent-unavailable"),
	chatId: z.uuid(),
});
export const agentOptionsSchema = z.strictObject({
	models: z
		.array(
			z.strictObject({
				id: z.string().min(1).max(256),
				name: z.string().max(256),
				isDefault: z.boolean(),
				apiPricingUnavailable: z.literal(true).optional(),
				supportedReasoningEfforts: z
					.array(
						z.strictObject({
							reasoningEffort: z.string().min(1).max(256),
							description: z.string().max(4000),
						}),
					)
					.optional(),
				defaultReasoningEffort: z.string().min(1).max(256).optional(),
			}),
		)
		.max(500),
	skills: z.array(z.strictObject({ name: z.string().min(1).max(256), description: z.string().max(4000) })).max(500),
	defaultModel: agentSettingsSchema.shape.model,
	defaultReasoningEffort: agentSettingsSchema.shape.reasoningEffort,
	supportsAutoReview: z.literal(false).optional(),
});

export const resolveAgentSettings = (options: AgentOptions, settings: AgentSettings) => {
	const model = settings.model
		? options.models.find((entry) => entry.id === settings.model)
		: (options.models.find((entry) => entry.id === options.defaultModel)
			?? options.models.find((entry) => entry.isDefault));
	const supportsEffort = (effort: string) =>
		model?.supportedReasoningEfforts?.some((entry) => entry.reasoningEffort === effort) ?? false;
	const inherited = options.defaultReasoningEffort;
	return {
		model,
		reasoningEffort:
			settings.reasoningEffort
			?? (inherited && supportsEffort(inherited) ? inherited : model?.defaultReasoningEffort),
		supported:
			(!settings.model || !!model)
			&& (!settings.reasoningEffort || supportsEffort(settings.reasoningEffort))
			&& (settings.permissions !== "approve-for-me" || options.supportsAutoReview !== false),
	};
};
export const agentFilesSchema = z.array(z.string().min(1).max(4096)).max(100);
export const agentReplySchema = z.strictObject({
	requestId: z.string().min(1).max(256),
	decision: z.enum(["accept", "decline"]).optional(),
	answers: z.record(z.string().max(256), z.string().min(1).max(4000)).optional(),
});
export const agentThreadSchema = agentSettingsSchema.extend({
	providerId: z.uuid().optional(),
	providerName: z.string().optional(),
	id: z.uuid(),
	projectId: z.uuid(),
	workspaceId: z.uuid(),
	title: z.string().min(1).max(120),
	createdAt: z.iso.datetime(),
	status: agentStatusSchema,
	turnId: z.string().min(1).max(256).optional(),
	turnStartedAt: z.number().nonnegative().optional(),
});
export const agentThreadsSchema = z.array(agentThreadSchema);
export const projectChatSummarySchema = agentThreadSchema
	.pick({
		id: true,
		projectId: true,
		title: true,
		createdAt: true,
		status: true,
		providerId: true,
		providerName: true,
	})
	.extend({ working: z.boolean(), attention: z.boolean() });
export const projectChatSummariesSchema = z.array(projectChatSummarySchema);
export type ProjectChatSummary = z.infer<typeof projectChatSummarySchema>;
export const agentItemSchema = z.strictObject({
	finalAnswer: z.literal(true).optional(),
	id: z.string().min(1).max(256),
	role: z.enum(["user", "assistant", "activity"]),
	kind: z.literal("plan").optional(),
	text: z.string().max(32000),
	title: z.string().max(256).optional(),
	status: z.enum(["running", "completed", "failed", "interrupted"]).optional(),
});
export const agentRequestSchema = z.strictObject({
	id: z.string().min(1).max(256),
	kind: z.enum(["command", "file", "input"]),
	description: z.string().max(8000),
	questions: z
		.array(
			z.strictObject({
				id: z.string().min(1).max(256),
				question: z.string().max(4000),
				secret: z.boolean(),
				options: z.array(z.string().max(1000)).max(20),
			}),
		)
		.max(10),
});
export const agentContextWindowSchema = z.strictObject({
	used: z.int().nonnegative(),
	max: z.int().positive(),
});
export const agentPerformanceSchema = z
	.strictObject({
		turnId: z.string().min(1).max(256),
		outputTokens: z.int().nonnegative(),
		inputTokens: z.int().nonnegative().optional(),
		cachedInputTokens: z.int().nonnegative().optional(),
		requestCount: z.int().nonnegative(),
		requestDurationMs: z.number().nonnegative(),
		firstTokenLatencyMs: z.number().nonnegative().optional(),
		generationDurationMs: z.number().positive().optional(),
		state: z.enum(["complete", "partial", "unavailable"]),
	})
	.refine((p) => p.state === "unavailable" || (p.requestCount > 0 && p.requestDurationMs > 0))
	.refine((p) => p.cachedInputTokens === undefined || (p.inputTokens ?? 0) >= p.cachedInputTokens)
	.refine(
		(p) => p.state !== "complete" || (p.firstTokenLatencyMs !== undefined && p.generationDurationMs !== undefined),
	)
	.refine((p) => p.generationDurationMs === undefined || p.generationDurationMs <= p.requestDurationMs);
export const agentPreviewSchema = z.strictObject({
	revision: z.int().positive(),
	status: z.enum(["requested", "streaming", "unavailable", "failed"]),
});
export const agentPreviewClickSchema = z.strictObject({
	x: z.number().min(0).lt(1),
	y: z.number().min(0).lt(1),
});
export type AgentPreviewClick = z.infer<typeof agentPreviewClickSchema>;
export const agentPreviewElementSchema = z.strictObject({
	x: z.int().nonnegative(),
	y: z.int().nonnegative(),
	width: z.int().positive(),
	height: z.int().positive(),
});
export const agentPreviewCaptureSchema = z.strictObject({
	image: z.string().base64(),
	width: z.int().positive(),
	height: z.int().positive(),
	elements: z.array(agentPreviewElementSchema).max(1000),
});
export type AgentPreviewElement = z.infer<typeof agentPreviewElementSchema>;
export type AgentPreviewCapture = z.infer<typeof agentPreviewCaptureSchema>;
export const previewFeedbackImageLimit = 1024 * 1024;
export const previewFeedbackMaxRegions = 10;
const base64Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const base64Digits = new Int16Array(128).fill(-1);
for (let index = 0; index < base64Alphabet.length; index++) base64Digits[base64Alphabet.charCodeAt(index)] = index;
/** Minimal standard-base64 decoder for browser and Node bundles without Buffer. */
const decodeBase64 = (value: string): Uint8Array | undefined => {
	const bytes: number[] = [];
	let accumulator = 0;
	let bits = 0;
	for (let index = 0; index < value.length; index++) {
		const code = value.charCodeAt(index);
		const digit = code < 128 ? (base64Digits[code] ?? -1) : -1;
		if (digit < 0) {
			if (code === 0x3d) break; // Trailing padding ends the payload.
			return undefined;
		}
		accumulator = (accumulator << 6) | digit;
		bits += 6;
		if (bits >= 8) {
			bits -= 8;
			bytes.push((accumulator >>> bits) & 0xff);
		}
	}
	return Uint8Array.from(bytes);
};
/** Reads intrinsic dimensions from the first JPEG start-of-frame marker. */
const jpegDimensions = (bytes: Uint8Array): { width: number; height: number } | undefined => {
	const byte = (offset: number): number => bytes[offset] ?? 0;
	if (bytes.length < 4 || byte(0) !== 0xff || byte(1) !== 0xd8) return undefined;
	let offset = 2;
	while (offset + 1 < bytes.length) {
		if (byte(offset) !== 0xff) {
			offset++;
			continue;
		}
		while (offset + 1 < bytes.length && byte(offset + 1) === 0xff) offset++;
		const marker = byte(offset + 1);
		offset += 2;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xd8) continue;
		if (marker === 0xd9) return undefined;
		if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xcc) {
			// A start-of-frame segment carries precision, height, width, then component data.
			if (offset + 7 > bytes.length) return undefined;
			const height = (byte(offset + 3) << 8) | byte(offset + 4);
			const width = (byte(offset + 5) << 8) | byte(offset + 6);
			return width > 0 && height > 0 ? { width, height } : undefined;
		}
		if (marker === 0xda || offset + 2 > bytes.length) return undefined;
		const length = (byte(offset) << 8) | byte(offset + 1);
		if (length < 2) return undefined;
		offset += length;
	}
	return undefined;
};
export const agentPreviewFeedbackRegionSchema = z.strictObject({
	x: z.int().nonnegative(),
	y: z.int().nonnegative(),
	width: z.int().positive(),
	height: z.int().positive(),
	note: z.string().trim().min(1).max(500),
});
export const agentPreviewFeedbackSchema = z
	.strictObject({
		image: z
			.string()
			.base64()
			.max(4 * Math.ceil(previewFeedbackImageLimit / 3)),
		width: z.int().positive(),
		height: z.int().positive(),
		revision: z.int().positive(),
		regions: z.array(agentPreviewFeedbackRegionSchema).min(1).max(previewFeedbackMaxRegions),
	})
	.superRefine((feedback, ctx) => {
		const image = decodeBase64(feedback.image);
		if (!image || image.length === 0 || image.length > previewFeedbackImageLimit) {
			ctx.addIssue({ code: "custom", message: "preview-feedback-image-limit" });
			return;
		}
		const dimensions = jpegDimensions(image);
		if (!dimensions || dimensions.width !== feedback.width || dimensions.height !== feedback.height) {
			ctx.addIssue({ code: "custom", message: "preview-feedback-dimensions" });
			return;
		}
		for (const region of feedback.regions)
			if (region.x + region.width > feedback.width || region.y + region.height > feedback.height) {
				ctx.addIssue({ code: "custom", message: "preview-feedback-bounds" });
				return;
			}
	});
const base64ByteLength = (image: string) =>
	(image.length * 3) / 4 - (image.endsWith("==") ? 2 : image.endsWith("=") ? 1 : 0);
export const agentPreviewFeedbackInputSchema = z.union([
	agentPreviewFeedbackSchema,
	z
		.array(agentPreviewFeedbackSchema)
		.min(1)
		.max(previewFeedbackMaxRegions)
		.refine(
			(captures) =>
				captures.reduce((count, capture) => count + capture.regions.length, 0) <= previewFeedbackMaxRegions
				&& captures.reduce((bytes, capture) => bytes + base64ByteLength(capture.image), 0)
					<= previewFeedbackImageLimit,
			"preview-feedback-batch-limit",
		),
]);
export const agentFollowUpSchema = agentMessageSchema
	.extend({
		text: z.string().trim().max(8000).default(""),
		previewFeedback: agentPreviewFeedbackInputSchema.optional(),
	})
	.refine((input) => input.previewFeedback !== undefined || input.text.length > 0);
export type AgentPreviewFeedbackRegion = z.infer<typeof agentPreviewFeedbackRegionSchema>;
export type AgentPreviewFeedback = z.infer<typeof agentPreviewFeedbackSchema>;
export type AgentPreviewFeedbackInput = z.infer<typeof agentPreviewFeedbackInputSchema>;
export const agentViewSchema = z
	.strictObject({
		thread: agentThreadSchema,
		items: z.array(agentItemSchema).max(500),
		requests: z.array(agentRequestSchema).max(32),
		truncated: z.boolean(),
		contextWindow: agentContextWindowSchema.optional(),
		compactionThresholdTokens: z.int().positive().optional(),
		turnFailure: agentTurnFailureSchema.optional(),
		performance: agentPerformanceSchema.optional(),
		preview: agentPreviewSchema.optional(),
	})
	.refine((v) => !v.performance || v.performance.turnId === v.thread.turnId);
/** Opaque browser cursor: `1:<chat uuid>:<generation>:<revision>`. Malformed syntax is rejected with 400. */
export const agentUpdatesCursorSchema = z
	.string()
	.regex(/^1:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:\d{1,15}:\d{1,15}$/i);
/** Non-item fields of an AgentView; a delta metadata block replaces them wholesale. */
export const agentViewMetadataSchema = z
	.strictObject({
		thread: agentThreadSchema,
		requests: z.array(agentRequestSchema).max(32),
		truncated: z.boolean(),
		contextWindow: agentContextWindowSchema.optional(),
		compactionThresholdTokens: z.int().positive().optional(),
		turnFailure: agentTurnFailureSchema.optional(),
		performance: agentPerformanceSchema.optional(),
		preview: agentPreviewSchema.optional(),
	})
	.refine((v) => !v.performance || v.performance.turnId === v.thread.turnId);
export const agentItemUpsertSchema = z.strictObject({ item: agentItemSchema, index: z.int().nonnegative() });
export const agentUpdatesSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("snapshot"), cursor: agentUpdatesCursorSchema.nullable(), view: agentViewSchema }),
	z.strictObject({
		kind: z.literal("delta"),
		base: agentUpdatesCursorSchema,
		cursor: agentUpdatesCursorSchema,
		metadata: agentViewMetadataSchema,
		removed: z.array(z.string().min(1).max(256)).max(500),
		upserts: z.array(agentItemUpsertSchema).max(500),
	}),
]);
export type AgentUpdates = z.infer<typeof agentUpdatesSchema>;
export type AgentViewMetadata = z.infer<typeof agentViewMetadataSchema>;
export type AgentItemUpsert = z.infer<typeof agentItemUpsertSchema>;
/** Owner-only active-viewing report for one standalone chat. Revisions increase per `viewId`. */
export const agentChatViewPresenceSchema = z.strictObject({
	viewId: z.uuid(),
	revision: z.int().nonnegative(),
	active: z.boolean(),
});
export type AgentChatViewPresence = z.infer<typeof agentChatViewPresenceSchema>;
export type {
	AgentPerformance,
	AgentStatus,
	AgentItem,
	AgentQuestion,
	AgentRequest,
	AgentThread,
	AgentView,
	AgentPreview,
	AgentContextWindow,
	AgentTurnFailure,
	AgentReply,
	AgentSettings,
	AgentOptions,
} from "./types.ts";

import { z } from "zod";

import { agentSettingsSchema, agentRequestSchema, agentStatusSchema } from "../agents/index.ts";
import { maxHandoffLimitSchema } from "../model-providers/index.ts";
import { ticketAssigneeSchema } from "../task-agents/index.ts";
import { gitShaSchema } from "../workspace.ts";
import { structuredTicketPlanSchema } from "./plan.ts";
import { ticketReviewSchema } from "./review.ts";
export { ticketDiffSchema } from "../repository.ts";
export type { TicketDiff } from "../repository.ts";
export * from "./plan.ts";
export * from "./review.ts";

/** Aggregate scheduler activity; never includes ticket details or provider credentials. */
export const ticketAgentMetricsSchema = z.strictObject({
	providers: z.array(
		z.strictObject({ providerId: z.uuid(), running: z.int().nonnegative(), reserved: z.int().nonnegative() }),
	),
	agents: z.array(z.strictObject({ agentId: z.uuid(), queued: z.int().nonnegative() })),
});
export type TicketAgentMetrics = z.infer<typeof ticketAgentMetricsSchema>;

export const ticketWorkflowPresetSchema = z.enum(["planner-subtasks", "planner-implementer", "one-shot"]);
export const ticketExecutionSettingsSchema = agentSettingsSchema.extend({
	workflowPreset: ticketWorkflowPresetSchema.optional(),
	plannerAgentId: z.uuid().optional(),
	implementerAgentId: z.uuid().optional(),
	providerId: z.uuid().optional(),
	implementation: z
		.discriminatedUnion("mode", [
			z.strictObject({ mode: z.literal("same-as-planner") }),
			agentSettingsSchema.omit({ permissions: true }).extend({ mode: z.literal("custom"), providerId: z.uuid() }),
		])
		.optional(),
	skipPlanning: z.boolean().optional(),
	acceptRecommendations: z.boolean().optional(),
	autoApprovePlan: z.boolean().optional(),
	reviewEnabled: z.boolean().optional(),
	reviewerAgentId: z.uuid().optional(),
});
export type TicketExecutionSettings = z.infer<typeof ticketExecutionSettingsSchema>;
export function resolveTicketWorkflowPreset(
	settings?: TicketExecutionSettings,
): z.infer<typeof ticketWorkflowPresetSchema> {
	return settings?.workflowPreset ?? (settings?.skipPlanning ? "one-shot" : "planner-subtasks");
}
export type TicketAgentPhase = "planning" | "implementation" | "code-review";
export const ticketAgentId = (settings: TicketExecutionSettings | undefined, phase: TicketAgentPhase) =>
	phase === "planning"
		? settings?.plannerAgentId
		: phase === "code-review"
			? settings?.reviewerAgentId
			: settings?.implementerAgentId;
/** Preserve omitted overrides so dispatch can inherit current provider defaults. */
export function ticketPhaseSettings(settings: TicketExecutionSettings = {}, phase: TicketAgentPhase) {
	const selection =
		phase === "implementation" && settings.implementation?.mode === "custom" ? settings.implementation : settings;
	return {
		providerId: selection.providerId,
		model: selection.model,
		reasoningEffort: selection.reasoningEffort,
		permissions: settings.permissions,
	};
}

export const ticketStatuses = ["backlog", "todo", "in-progress", "done"] as const;
export const ticketStatusSchema = z.enum(ticketStatuses);
export const ticketPriorities = ["P0", "P1", "P2", "P3", "P4"] as const;
export const ticketPrioritySchema = z.enum(ticketPriorities);
export const ticketHistoryEventSchema = z.strictObject({
	id: z.number().int().positive(),
	ticketId: z.string().regex(/^TASK-[1-9]\d{0,14}$/u),
	at: z.iso.datetime(),
	visitId: z.number().int().positive(),
	status: ticketStatusSchema,
	type: z.enum([
		"status",
		"planning",
		"plan-created",
		"plan-adjusted",
		"awaiting-approval",
		"plan-approved",
		"implementing",
		"implemented",
		"merge-queued",
		"rebasing",
		"merged",
		"retry",
		"action-required",
		"resumed",
		"failure",
		"canceled",
		"cleanup",
		"recovery",
		"ticket-created",
		"workflow-selected",
		"agent-assigned",
		"description-updated",
		"title-updated",
		"model-provider-assigned",
		"worktree-created",
		"worktree-cleaned-up",
		"revising-plan",
		"implementing-subtask",
		"handed-off",
	]),
	outcome: z.enum(["completed", "working", "failed", "action-required", "queued", "canceled"]),
	revision: z.number().int().positive().optional(),
	subtaskNumber: z.number().int().positive().optional(),
	/** Consecutive accepted-handoff count captured at write time; only handed-off events carry it. */
	handoffNumber: z.number().int().positive().optional(),
	/** Projection-only identity of the display phase; never persisted. */
	phaseId: z.number().int().positive().optional(),
	reason: z.string().max(500).optional(),
});
export const ticketHistoryQuerySchema = z.strictObject({
	after: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
});
export const ticketHistorySchema = z.strictObject({
	recordedFrom: z.iso.datetime(),
	bootstrapped: z.boolean(),
	events: z.array(ticketHistoryEventSchema).max(100),
	outcomeUpdates: z.array(ticketHistoryEventSchema.pick({ id: true, outcome: true })),
	/** Group header outcomes keyed by projected phase ID, computed before pagination. */
	phaseOutcomes: z.record(z.string(), ticketHistoryEventSchema.shape.outcome).optional(),
	nextCursor: z.number().int().positive().optional(),
});
export type TicketHistoryEvent = z.infer<typeof ticketHistoryEventSchema>;
export type TicketHistory = z.infer<typeof ticketHistorySchema>;
export const ticketIdSchema = z.string().regex(/^TASK-[1-9]\d{0,14}$/u);
/** Unique prerequisite ticket keys; graph validation lives outside the contract layer. */
export const ticketDependencyIdsSchema = z.array(ticketIdSchema).refine((ids) => new Set(ids).size === ids.length);
export const epicIdSchema = z.string().regex(/^EPIC-[1-9]\d{0,14}$/u);
/** Workflow states that can drive a subtask progress indicator; planning and settle states are omitted. */
export const ticketSubtaskProgressStates = [
	"queued",
	"dispatching",
	"running",
	"setup-failed",
	"failed",
	"uncertain",
] as const;
export const ticketSubtaskProgressStateSchema = z.enum(ticketSubtaskProgressStates);
export type TicketSubtaskProgressState = z.infer<typeof ticketSubtaskProgressStateSchema>;
/** Display-only summary of a saved structured plan; never carries plan bodies or execution metadata. */
export const ticketSubtaskProgressSchema = z.strictObject({
	titles: z.array(z.string().min(1)),
	completedCount: z.number().int().nonnegative(),
	currentState: ticketSubtaskProgressStateSchema.optional(),
});
export type TicketSubtaskProgress = z.infer<typeof ticketSubtaskProgressSchema>;
export const createTicketSchema = z.strictObject({
	epicId: epicIdSchema.nullable().optional(),
	projectId: z.uuid(),
	executionSettings: ticketExecutionSettingsSchema.optional(),
	dependencyIds: ticketDependencyIdsSchema.optional(),
	title: z.string().trim().min(1).max(120),
	description: z.string().max(4000).default(""),
	priority: ticketPrioritySchema.default("P3"),
});
export const updateTicketSchema = createTicketSchema.omit({ executionSettings: true });
export const updateTicketParentSchema = z.strictObject({ epicId: epicIdSchema.nullable() });
export const moveTicketSchema = z.strictObject({
	status: ticketStatusSchema,
	beforeId: ticketIdSchema.optional(),
	scope: z.literal("global").optional(),
});
export const approveTicketPlanSchema = z.strictObject({ revision: z.number().int().positive() });
export const ticketMessageSchema = z.strictObject({
	text: z.string().trim().min(1).max(8000),
	expectedThreadId: z.uuid().optional(),
	expectedTurnId: z.string().min(1).max(256).optional(),
	revision: z.number().int().positive().optional(),
});
export const ticketChatSubtaskSchema = z.strictObject({
	revision: z.int().positive(),
	number: z.int().positive(),
	title: structuredTicketPlanSchema.shape.subtasks.element.shape.title,
});
export const ticketChatThreadSchema = z.strictObject({
	id: z.uuid(),
	phase: z.enum(["planning", "implementation", "code-review"]),
	createdAt: z.iso.datetime().optional(),
	subtask: ticketChatSubtaskSchema.optional(),
	predecessorId: z.uuid().optional(),
	status: agentStatusSchema.optional(),
	model: agentSettingsSchema.shape.model,
	providerName: z.string().optional(),
	preview: z
		.array(
			z.strictObject({
				role: z.enum(["user", "assistant"]),
				text: z.string().min(1).max(240),
			}),
		)
		.max(3)
		.optional(),
});
export const ticketChatThreadsSchema = z.array(ticketChatThreadSchema);
export type TicketChatThread = z.infer<typeof ticketChatThreadSchema>;
export const ticketSchema = z.strictObject({
	epicId: epicIdSchema.nullable().optional(),
	executionSettings: ticketExecutionSettingsSchema.optional(),
	dependencyIds: ticketDependencyIdsSchema.optional(),
	id: ticketIdSchema,
	projectId: z.uuid().nullable(),
	title: z.string().min(1).max(120),
	description: z.string().max(4000),
	status: ticketStatusSchema,
	createdAt: z.iso.datetime(),
	priority: ticketPrioritySchema.default("P3"),
	completedAt: z.iso.datetime().optional(),
	archivedAt: z.iso.datetime().optional(),
	needsAttention: z.literal(true).optional(),
	agentStatus: z.enum(["queued", "working"]).optional(),
	assignee: ticketAssigneeSchema.optional(),
	subtaskProgress: ticketSubtaskProgressSchema.optional(),
	canReturnToBacklog: z.literal(true).optional(),
	resetting: z.literal(true).optional(),
});
// The active board is capped by the store; retained archives can exceed that cap.
export const ticketsSchema = z.array(ticketSchema);
export const editEpicSchema = createTicketSchema.pick({ title: true, description: true });
export const createEpicSchema = editEpicSchema.extend({ projectId: z.uuid() });
/** Keyset paging for archived collection pages; `after` carries the last returned numeric key. */
export const archivedPageQuerySchema = z.strictObject({
	projectId: z.uuid(),
	after: z.coerce.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
});
export const epicSchema = editEpicSchema.extend({
	id: epicIdSchema,
	projectId: z.uuid().nullable(),
	createdAt: z.iso.datetime(),
	archivedAt: z.iso.datetime().optional(),
});
export const epicChildCountsSchema = z.strictObject({
	backlog: z.number().int().nonnegative(),
	todo: z.number().int().nonnegative(),
	"in-progress": z.number().int().nonnegative(),
	done: z.number().int().nonnegative(),
});
export type EpicChildCounts = z.infer<typeof epicChildCountsSchema>;
export const epicSummarySchema = epicSchema.extend({
	counts: epicChildCountsSchema,
	total: z.number().int().nonnegative(),
	done: z.number().int().nonnegative(),
	complete: z.boolean(),
});
export const epicsSchema = z.array(epicSummarySchema);
export const epicDetailSchema = epicSummarySchema.extend({ children: ticketsSchema });
/** At most 100 archived records per request; `nextCursor` is null on the final page. */
export const archivedTicketPageSchema = z.strictObject({
	items: ticketsSchema,
	nextCursor: z.number().int().positive().nullable(),
	parentEpics: epicsSchema,
});
export const archivedEpicPageSchema = z.strictObject({
	items: epicsSchema,
	nextCursor: z.number().int().positive().nullable(),
});
export type ArchivedTicketPage = z.infer<typeof archivedTicketPageSchema>;
export type ArchivedEpicPage = z.infer<typeof archivedEpicPageSchema>;
export type Epic = z.infer<typeof epicSchema>;
export type CreateEpic = z.input<typeof createEpicSchema>;
export type EditEpic = z.input<typeof editEpicSchema>;
export type UpdateTicketParent = z.input<typeof updateTicketParentSchema>;
export type EpicSummary = z.infer<typeof epicSummarySchema>;
export type EpicDetail = z.infer<typeof epicDetailSchema>;
/** One reported Codex rate-limit window identity; missing identity or reset time stays unavailable. */
export const ticketQuotaWindowSchema = z.strictObject({
	window: z.enum(["five-hour", "weekly"]).optional(),
	resetsAt: z.iso.datetime().optional(),
});
/** Public quota-wait summary of the exhausted windows behind one interrupted operation. */
export const ticketQuotaWaitSchema = z.strictObject({
	windows: z.array(ticketQuotaWindowSchema),
	/** Identity of the interrupted operation; the owner echoes it to guard a quota reassignment. */
	threadId: z.string().min(1).max(256).optional(),
	turnId: z.string().min(1).max(256).optional(),
});
export type TicketQuotaWindow = z.infer<typeof ticketQuotaWindowSchema>;
export type TicketQuotaWait = z.infer<typeof ticketQuotaWaitSchema>;
/** Owner-directed quota reassignment request; the expected identity guards a stale action. */
export const ticketQuotaReassignSchema = z.strictObject({
	agentId: z.uuid(),
	expectedThreadId: z.string().min(1).max(256).optional(),
	expectedTurnId: z.string().min(1).max(256).optional(),
});
export type TicketQuotaReassign = z.infer<typeof ticketQuotaReassignSchema>;
export const ticketWorkflowSchema = z.strictObject({
	planningProvider: z
		.strictObject({
			providerId: z.uuid().optional(),
			providerName: z.string().optional(),
			providerLocked: z.literal(true),
		})
		.optional(),
	implementationProvider: z
		.strictObject({
			providerId: z.uuid().optional(),
			providerName: z.string().optional(),
			providerLocked: z.literal(true),
		})
		.optional(),
	providerSelectionError: z.boolean().optional(),
	executionError: z.string().min(1).max(500).optional(),
	contextFailure: z.enum(["telemetry", "headroom", "checkpoint", "report", "no-progress"]).optional(),
	completionFailure: z.enum(["incomplete", "invalid-report", "handoff-loop"]).optional(),
	/** Finite handoff limit captured when a handoff-loop failure stopped progression; absent on legacy failures. */
	handoffFailureLimit: maxHandoffLimitSchema.optional(),
	mergeRetryEligible: z.literal(true).optional(),
	mergeCheck: z
		.strictObject({
			state: z.enum(["waiting", "running", "blocked"]),
			runId: z.uuid().optional(),
			reason: z.string().optional(),
		})
		.optional(),
	cleanupPending: z.literal(true).optional(),
	ticketId: ticketIdSchema,
	executionRepositoryId: z.uuid().optional(),
	workspaceId: z.uuid().optional(),
	plannerId: z.uuid().optional(),
	implementerId: z.uuid().optional(),
	reviewerId: z.uuid().optional(),
	previousImplementerIds: z.array(z.uuid()).optional(),
	phase: z.enum(["planning", "implementation", "review", "rebase", "code-review"]),
	state: z.enum([
		"idle",
		"queued",
		"dispatching",
		"running",
		"merge-queued",
		"setup-failed",
		"failed",
		"uncertain",
		"resetting",
		"quota-wait",
	]),
	resetStage: z.enum(["stopping", "cleanup"]).optional(),
	resetError: z.string().optional(),
	/** Public projection of the exhausted quota windows behind a quota-wait interruption. */
	quotaWait: ticketQuotaWaitSchema.optional(),
	plan: z
		.strictObject({
			revision: z.number().int().positive(),
			sourceThreadId: z.uuid().optional(),
			text: z.string().min(1).max(32000),
			structured: structuredTicketPlanSchema.optional(),
		})
		.optional(),
	approvedRevision: z.number().int().positive().optional(),
	completedSubtaskCount: z.number().int().nonnegative().optional(),
	message: z.string().max(8000).optional(),
	/** Latest persisted Reviewer outcome; absent for tickets without review. */
	review: ticketReviewSchema.optional(),
	baseSha: z
		.string()
		.regex(/^[a-f0-9]{40}$/u)
		.optional(),
	mergeAttempts: z.number().int().min(0).max(3),
	resultSha: z
		.string()
		.regex(/^[a-f0-9]{40}$/u)
		.optional(),
	/** Squashed commit that advanced local main; the durable diff anchor of a merged ticket. */
	mergedSha: z
		.string()
		.regex(/^[a-f0-9]{40}$/u)
		.optional(),
});
export type TicketWorkflow = z.infer<typeof ticketWorkflowSchema>;
export const ticketUtilityRequestSchema = z.strictObject({});
export const ticketCheckpointSchema = z.strictObject({
	outcome: z.enum(["committed", "unchanged"]),
	sha: gitShaSchema,
});
export const ticketManualMergeSchema = z.strictObject({ workflow: ticketWorkflowSchema, sha: gitShaSchema });
export type TicketCheckpoint = z.infer<typeof ticketCheckpointSchema>;
/** One reported Codex rate-limit window identity; missing identity or reset time stays unavailable. */
const notificationIdentity = {
	id: z.string().min(1),
	at: z.iso.datetime(),
};
const ticketWorkflowNotificationSchema = z.strictObject({
	...notificationIdentity,
	ticket: ticketSchema,
	epic: epicSchema.optional(),
	kind: z.enum(["request", "plan", "recovery", "review", "quota"]),
	workflow: ticketWorkflowSchema,
	request: agentRequestSchema.optional(),
	agentId: z.uuid().optional(),
	message: z.string().optional(),
	action: z.enum(["reconcile", "merge"]).optional(),
	/** Optional owner-directed replacement candidate for an active quota wait. */
	quotaReassignment: z.strictObject({ agentId: z.uuid(), name: z.string().min(1).max(120) }).optional(),
});
const chatRequestNotificationSchema = z.strictObject({
	...notificationIdentity,
	kind: z.literal("chat-request"),
	projectId: z.uuid(),
	chatId: z.uuid(),
	title: z.string(),
	request: agentRequestSchema,
});
/** Standalone chat completion. Carries only public labels and the bounded Markdown excerpt. */
const chatCompletedNotificationSchema = z.strictObject({
	...notificationIdentity,
	kind: z.literal("chat-completed"),
	projectId: z.uuid(),
	projectName: z.string(),
	chatId: z.uuid(),
	title: z.string(),
	excerpt: z
		.string()
		.refine((text) => Array.from(text).length <= 240, "Excerpt must be at most 240 Unicode code points"),
});
export const ticketNotificationSchema = z.union([
	ticketWorkflowNotificationSchema,
	chatRequestNotificationSchema,
	chatCompletedNotificationSchema,
]);
export const ticketNotificationsSchema = z.array(ticketNotificationSchema);
export type TicketNotification = z.infer<typeof ticketNotificationSchema>;
/** Shared status-menu and drag eligibility. The server rechecks under workflow serialization. */
export function ticketMoveTargets(ticket: z.infer<typeof ticketSchema>): z.infer<typeof ticketStatusSchema>[] {
	if (ticket.archivedAt || ticket.resetting || ticket.status === "done") return [];
	if (ticket.status === "backlog") return ["todo"];
	if (!ticket.canReturnToBacklog) return [];
	return ticket.status === "in-progress" ? ["backlog", "todo"] : ["backlog"];
}
export type { Ticket, TicketStatus, TicketPriority, CreateTicket, MoveTicket } from "./types.ts";
export * from "./board-settings.ts";

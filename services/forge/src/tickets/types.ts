import { workflowPathSchema } from "@forge/contracts/pipelines";
import {
	ticketSubtaskProgressStateSchema,
	ticketWorkflowSchema,
	type TicketHistoryEvent,
	type TicketSubtaskProgress,
	type TicketWorkflow,
} from "@forge/contracts/tickets";
import { z } from "zod";

import { providerSnapshotSchema } from "../model-providers/types.ts";
import { reportDiagnosticLimit } from "./completion-report.ts";

/** One raw Codex rate-limit window from an account read, used only for quota recovery decisions. */
export interface CodexQuotaWindowSample {
	usedPercent?: number;
	minutes?: number;
	resetsAt?: string;
}

export interface TicketHistoryRecording {
	recordedFrom: string;
	bootstrapped: boolean;
	events: TicketHistoryEvent[];
}

export const ticketWorkflowRecordSchema = ticketWorkflowSchema
	.omit({ completedSubtaskCount: true, quotaWait: true })
	.extend({
		planningProviderSnapshot: providerSnapshotSchema.optional(),
		implementationProviderSnapshot: providerSnapshotSchema.optional(),
		reviewProviderSnapshot: providerSnapshotSchema.optional(),
		reservation: z.string().min(1).optional(),
		previousTurnId: z.string().min(1).max(256).optional(),
		dispatchUnsent: z.literal(true).optional(),
		reportRetrySourceTurnId: z.string().min(1).max(256).optional(),
		invalidReportCount: z.number().int().min(0).optional(),
		reportDiagnostics: z.array(z.string().min(1).max(400)).max(reportDiagnosticLimit).optional(),
		incompleteRetry: z
			.object({
				threadId: z.string().min(1).max(256),
				attempts: z.number().int().min(0).max(3),
				pendingSourceTurnId: z.string().min(1).max(256).optional(),
			})
			.optional(),
		handoffAttempts: z.number().int().min(0).optional(),
		handoffPredecessorId: z.uuid().optional(),
		subtaskIndex: z.number().int().nonnegative().optional(),
		turnId: z.string().min(1).max(256).optional(),
		context: z
			.object({
				prompt: z.string().optional(),
				handover: z.string().optional(),
				previousSubtaskSummary: z.string().optional(),
				workTurn: z.string().optional(),
				attempted: z.string().optional(),
				crossedTurnId: z.string().optional(),
				insufficient: z.boolean().optional(),
				stage: z.enum(["work", "report"]),
			})
			.optional(),
		workspaceCleaned: z.literal(true).optional(),
		cleanupFailed: z.literal(true).optional(),
		manualMergeSha: ticketWorkflowSchema.shape.resultSha,
		automaticMergeSha: ticketWorkflowSchema.shape.resultSha,
		reviewMergeSha: ticketWorkflowSchema.shape.resultSha,
		reviewBaseSha: ticketWorkflowSchema.shape.resultSha,
		checkPolicy: z
			.object({
				projectId: z.uuid(),
				commit: ticketWorkflowSchema.shape.resultSha.unwrap(),
				workflowPath: workflowPathSchema,
				repository: z.string().nullable(),
				revision: z.string(),
			})
			.optional(),
		ciRepairAttempts: z.int().min(0).max(3).optional(),
		ciRepairPrompt: z.string().max(8000).optional(),
		reviewRepairAttempts: z.int().min(0).max(3).optional(),
		reviewRepairPrompt: z.string().max(8000).optional(),
		manualCleanupThreads: z.array(z.uuid()).optional(),
		abandonment: z
			.object({
				workspaceId: z.string().optional(),
				plannerId: z.string().optional(),
				implementerId: z.string().optional(),
				reviewerId: z.string().optional(),
				reviewing: z.literal(true).optional(),
			})
			.optional(),
		/** Private scheduling identity of one quota wait; never projected to a notification. */
		quotaWait: z
			.object({
				windows: z.array(
					z.object({
						window: z.enum(["five-hour", "weekly"]).optional(),
						resetsAt: z.iso.datetime().optional(),
					}),
				),
				nextCheckAt: z.number(),
				threadId: z.string().min(1).max(256).optional(),
				turnId: z.string().min(1).max(256).optional(),
			})
			.optional(),
		/** Task agent chosen by an owner quota reassignment; cleared once the replacement pin commits. */
		quotaReassignmentAgentId: z.string().min(1).max(256).optional(),
	});

export type TicketWorkflowRecord = z.infer<typeof ticketWorkflowRecordSchema>;

/** One unsettled P0 preemption intent: the victim ticket and its saved execution identity. */
export const ticketPreemptionSchema = z.object({
	ticketId: z.string().min(1).max(64),
	threadId: z.string().min(1).max(256).optional(),
	turnId: z.string().min(1).max(256).optional(),
});
export type TicketPreemption = z.infer<typeof ticketPreemptionSchema>;

/** One public projection for workflow reads and notification payloads. */
export function ticketWorkflowSummary({
	previousTurnId: _previous,
	dispatchUnsent: _dispatchUnsent,
	reportRetrySourceTurnId: _retry,
	invalidReportCount: _invalidReportCount,
	reportDiagnostics: _reportDiagnostics,
	incompleteRetry: _incompleteRetry,
	handoffAttempts: _handoffAttempts,
	handoffPredecessorId: _handoffPredecessor,
	handoffFailureLimit: _handoffFailureLimit,
	subtaskIndex,
	turnId: _turn,
	context: _context,
	workspaceCleaned: _cleaned,
	cleanupFailed: _cleanupFailed,
	manualMergeSha: _manualMergeSha,
	automaticMergeSha: _automaticMergeSha,
	reviewMergeSha: _reviewMergeSha,
	reviewBaseSha: _reviewBaseSha,
	checkPolicy: _checkPolicy,
	ciRepairAttempts: _ciRepairAttempts,
	ciRepairPrompt: _ciRepairPrompt,
	reviewProviderSnapshot: _reviewSnapshot,
	reviewRepairAttempts: _reviewAttempts,
	reviewRepairPrompt: _reviewRepairPrompt,
	manualCleanupThreads,
	abandonment: _abandonment,
	planningProviderSnapshot,
	implementationProviderSnapshot,
	reservation: _reservation,
	quotaWait: _quotaWait,
	quotaReassignmentAgentId: _quotaReassignment,
	...workflow
}: TicketWorkflowRecord): TicketWorkflow {
	const identity = (snapshot: TicketWorkflowRecord["planningProviderSnapshot"]) =>
		snapshot && {
			providerId: snapshot.providerId,
			providerName: snapshot.providerName,
			providerLocked: true as const,
		};
	const subtaskCount = workflow.plan?.structured?.subtasks.length ?? 0;
	const completedSubtaskCount =
		workflow.phase === "planning"
		|| workflow.state === "resetting"
		|| workflow.approvedRevision !== workflow.plan?.revision
			? 0
			: workflow.resultSha
				? subtaskCount
				: Math.min(subtaskIndex ?? 0, subtaskCount);
	return {
		...workflow,
		mergeCheck:
			workflow.phase === "code-review" && workflow.mergeCheck?.state !== "blocked"
				? undefined
				: workflow.mergeCheck,
		...(subtaskCount > 0 && { completedSubtaskCount }),
		...(_quotaWait && {
			quotaWait: {
				windows: _quotaWait.windows,
				...(_quotaWait.threadId && { threadId: _quotaWait.threadId }),
				...(_quotaWait.turnId && { turnId: _quotaWait.turnId }),
			},
		}),
		...(manualCleanupThreads && !_cleaned && { cleanupPending: true as const }),
		// Only a handoff-loop failure explains itself with the limit that stopped it.
		...(workflow.completionFailure === "handoff-loop"
			&& _handoffFailureLimit !== undefined && { handoffFailureLimit: _handoffFailureLimit }),
		plan: workflow.plan && {
			revision: workflow.plan.revision,
			...(workflow.plan.sourceThreadId && { sourceThreadId: workflow.plan.sourceThreadId }),
			text: workflow.plan.text,
			...(workflow.plan.structured && { structured: workflow.plan.structured }),
		},
		planningProvider: identity(planningProviderSnapshot),
		implementationProvider: identity(implementationProviderSnapshot),
	};
}

/** Normalize attempt-wide routing before any recovery or subsequent save. */
export function normalizeTicketWorkflow(input: unknown): TicketWorkflowRecord {
	const legacy = z.object({ providerSnapshot: providerSnapshotSchema.optional() }).parse(input);
	const {
		providerSnapshot: _legacy,
		providerId: _id,
		providerName: _name,
		providerLocked: _locked,
		...rest
	} = input as Record<string, unknown>;
	const record = ticketWorkflowRecordSchema.parse(rest);
	if (legacy.providerSnapshot) {
		record.planningProviderSnapshot ??= legacy.providerSnapshot;
		record.implementationProviderSnapshot ??= legacy.providerSnapshot;
	}
	return record;
}

/**
 * Display-only summary of the saved plan's ordered subtasks for the board collection.
 * Includes currentState only while an approved current revision is implementing with remaining subtasks.
 */
export function ticketSubtaskProgress(workflow: TicketWorkflow): TicketSubtaskProgress | undefined {
	const titles = workflow.plan?.structured?.subtasks.map((subtask) => subtask.title) ?? [];
	if (!titles.length) return undefined;
	const completedCount = workflow.completedSubtaskCount ?? 0;
	const state = ticketSubtaskProgressStateSchema.safeParse(workflow.state);
	return {
		titles,
		completedCount,
		...(state.success
			&& workflow.phase === "implementation"
			&& workflow.approvedRevision === workflow.plan?.revision
			&& completedCount < titles.length && { currentState: state.data }),
	};
}

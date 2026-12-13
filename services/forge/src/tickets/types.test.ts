import { ticketWorkflowSchema } from "@forge/contracts/tickets";
import { expect, test } from "vitest";

import { normalizeTicketWorkflow, ticketWorkflowRecordSchema, ticketWorkflowSummary } from "./types.ts";

test("completed subtask count projects only progress for the approved plan", () => {
	const subtask = {
		number: 1,
		title: "First",
		files: "a",
		dependencies: "None",
		expectedChanges: "Change",
		exclusions: "None",
		completionCriteria: "Done",
	};
	const structured = {
		title: "Plan",
		goals: "Goals",
		scope: "Scope",
		decisions: "Decisions",
		acceptanceCriteria: "Criteria",
		tests: "Tests",
		subtasks: [subtask, { ...subtask, number: 2 }, { ...subtask, number: 3 }],
	};
	const base = {
		ticketId: "TASK-1",
		phase: "implementation",
		state: "queued",
		mergeAttempts: 0,
		plan: { revision: 2, text: "Plan", structured },
		approvedRevision: 2,
	};
	for (const [changes, expected] of [
		[{ approvedRevision: undefined }, 0],
		[{}, 0],
		[{ subtaskIndex: 1 }, 1],
		[{ subtaskIndex: 2, state: "failed" }, 2],
		[{ subtaskIndex: 2, state: "uncertain" }, 2],
		[{ subtaskIndex: 20 }, 3],
		[{ subtaskIndex: 2, resultSha: "a".repeat(40), state: "merge-queued" }, 3],
		[{ subtaskIndex: 2, resultSha: "a".repeat(40), phase: "rebase" }, 3],
		[{ subtaskIndex: 2, resultSha: "a".repeat(40), approvedRevision: 1 }, 0],
		[{ subtaskIndex: 2, resultSha: "a".repeat(40), phase: "planning" }, 0],
		[{ subtaskIndex: 2, resultSha: "a".repeat(40), state: "resetting" }, 0],
	] as const) {
		const result = ticketWorkflowSchema.parse(
			ticketWorkflowSummary(normalizeTicketWorkflow({ ...base, ...changes })),
		);
		expect(result.completedSubtaskCount).toBe(expected);
		expect(result).not.toHaveProperty("subtaskIndex");
	}
	for (const plan of [
		undefined,
		{ revision: 1, text: "Legacy" },
		{ ...base.plan, structured: { ...structured, subtasks: [] } },
	]) {
		expect(ticketWorkflowSummary(normalizeTicketWorkflow({ ...base, plan }))).not.toHaveProperty(
			"completedSubtaskCount",
		);
	}
	expect(() => ticketWorkflowRecordSchema.parse({ ...base, completedSubtaskCount: 1 })).toThrow();
	for (const count of [-1, 0.5])
		expect(() => ticketWorkflowSchema.parse({ ...base, completedSubtaskCount: count })).toThrow();
});

test("public workflow preserves structured and legacy plans", () => {
	const structured = {
		title: "Plan",
		goals: "Goals",
		scope: "Scope",
		decisions: "Decisions",
		acceptanceCriteria: "Criteria",
		tests: "Tests",
		subtasks: [
			{
				number: 1,
				title: "First",
				files: "a",
				dependencies: "None",
				expectedChanges: "Change",
				exclusions: "None",
				completionCriteria: "Done",
			},
		],
	};
	for (const plan of [
		{ revision: 1, text: "Original" },
		{ revision: 2, text: "Revised", structured },
	]) {
		const record = normalizeTicketWorkflow({
			ticketId: "TASK-1",
			phase: "planning",
			state: "idle",
			mergeAttempts: 0,
			plan,
		});
		expect(ticketWorkflowSchema.parse(ticketWorkflowSummary(record)).plan).toEqual(plan);
	}
});

test("legacy snapshots normalize both phases and public projections expose only phase identities", () => {
	const snapshot = {
		providerId: "123e4567-e89b-42d3-a456-426614174000",
		providerName: "Historical",
		configuration: { kind: "ollama", endpoint: "http://historical/v1", model: "original" },
	};
	const record = normalizeTicketWorkflow({
		ticketId: "TASK-1",
		phase: "implementation",
		state: "uncertain",
		mergeAttempts: 0,
		providerSnapshot: snapshot,
		turnId: "private-turn",
	});
	expect(record.planningProviderSnapshot).toEqual(snapshot);
	expect(record.implementationProviderSnapshot).toEqual(snapshot);
	const publicRecord = ticketWorkflowSummary(record);
	for (const phase of ["planningProvider", "implementationProvider"] as const)
		expect(publicRecord[phase]).toEqual({
			providerId: snapshot.providerId,
			providerName: "Historical",
			providerLocked: true,
		});
	for (const privateValue of ["http://", "configuration", "Snapshot", "private-turn"])
		expect(JSON.stringify(publicRecord)).not.toContain(privateValue);
	expect(normalizeTicketWorkflow(record)).toEqual(record);
});

test("incomplete retry state is bounded, private, and optional for legacy records", () => {
	const legacy = { ticketId: "TASK-1", phase: "implementation", state: "running", mergeAttempts: 0 };
	expect(normalizeTicketWorkflow(legacy).incompleteRetry).toBeUndefined();
	for (const attempts of [0, 1, 3]) {
		const record = normalizeTicketWorkflow({
			...legacy,
			incompleteRetry: { threadId: "thread", attempts, pendingSourceTurnId: "turn" },
		});
		expect(record.incompleteRetry?.attempts).toBe(attempts);
		expect(ticketWorkflowSummary(record)).not.toHaveProperty("incompleteRetry");
	}
	for (const attempts of [-1, 4, 0.5])
		expect(() =>
			normalizeTicketWorkflow({ ...legacy, incompleteRetry: { threadId: "thread", attempts } }),
		).toThrow();
});

test("invalid-report counts and diagnostics are bounded, private, and optional for legacy records", () => {
	const legacy = { ticketId: "TASK-1", phase: "implementation", state: "running", mergeAttempts: 0 };
	expect(normalizeTicketWorkflow(legacy).invalidReportCount).toBeUndefined();
	expect(normalizeTicketWorkflow(legacy).reportDiagnostics).toBeUndefined();
	for (const count of [0, 1, 2, 3, 10]) {
		const record = normalizeTicketWorkflow({ ...legacy, invalidReportCount: count });
		expect(record.invalidReportCount).toBe(count);
		expect(ticketWorkflowSummary(record)).not.toHaveProperty("invalidReportCount");
		expect(ticketWorkflowSummary(record)).not.toHaveProperty("reportDiagnostics");
	}
	for (const count of [-1, 0.5, "1"])
		expect(() => normalizeTicketWorkflow({ ...legacy, invalidReportCount: count })).toThrow();
	expect(
		normalizeTicketWorkflow(normalizeTicketWorkflow({ ...legacy, invalidReportCount: 2 })).invalidReportCount,
	).toBe(2);
	for (const diagnostics of [
		[],
		["The remaining field is required for this outcome."],
		Array.from({ length: 8 }, (_, index) => `Rule ${index}`),
	]) {
		const record = normalizeTicketWorkflow({ ...legacy, reportDiagnostics: diagnostics });
		expect(record.reportDiagnostics).toEqual(diagnostics);
		expect(ticketWorkflowSummary(record)).not.toHaveProperty("reportDiagnostics");
	}
	for (const diagnostics of [
		Array.from({ length: 9 }, (_, index) => `Rule ${index}`),
		[""],
		["x".repeat(401)],
		"not-an-array",
	])
		expect(() => normalizeTicketWorkflow({ ...legacy, reportDiagnostics: diagnostics })).toThrow();
});

test("consecutive handoff attempts are bounded, private, and optional for legacy records", () => {
	const legacy = { ticketId: "TASK-1", phase: "implementation", state: "running", mergeAttempts: 0 };
	expect(normalizeTicketWorkflow(legacy).handoffAttempts).toBeUndefined();
	for (const attempts of [0, 1, 2, 3, 10]) {
		const record = normalizeTicketWorkflow({ ...legacy, handoffAttempts: attempts });
		expect(record.handoffAttempts).toBe(attempts);
		expect(ticketWorkflowSummary(record)).not.toHaveProperty("handoffAttempts");
	}
	for (const attempts of [-1, 0.5, "1"])
		expect(() => normalizeTicketWorkflow({ ...legacy, handoffAttempts: attempts })).toThrow();
	expect(normalizeTicketWorkflow(normalizeTicketWorkflow({ ...legacy, handoffAttempts: 2 })).handoffAttempts).toBe(2);
});

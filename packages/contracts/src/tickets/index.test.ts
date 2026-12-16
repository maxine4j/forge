import { expect, test } from "vitest";

import {
	createTicketSchema,
	updateTicketSchema,
	updateTicketParentSchema,
	moveTicketSchema,
	ticketSchema,
	ticketsSchema,
	ticketSubtaskProgressSchema,
	epicSchema,
	epicSummarySchema,
	ticketStatuses,
	ticketPriorities,
	ticketPrioritySchema,
	ticketExecutionSettingsSchema,
	ticketPhaseSettings,
	ticketAgentMetricsSchema,
	resolveTicketWorkflowPreset,
} from "./index.ts";

test("scheduler metrics accept only aggregate UUID rows with nonnegative integer counts", () => {
	const id = "550e8400-e29b-41d4-a716-446655440000";
	const value = { providers: [{ providerId: id, running: 2, reserved: 3 }], agents: [{ agentId: id, queued: 0 }] };
	expect(ticketAgentMetricsSchema.parse(value)).toEqual(value);
	expect(ticketAgentMetricsSchema.safeParse({ providers: [], agents: [] }).success).toBe(true);
	for (const invalid of [
		{ ...value, providers: [{ providerId: id, running: -1, reserved: 3 }] },
		{ ...value, agents: [{ agentId: id, queued: 0.5 }] },
		{ ...value, agents: [{ agentId: "invalid", queued: 0 }] },
		{ ...value, providers: [{ ...value.providers[0], credential: "secret" }] },
	])
		expect(ticketAgentMetricsSchema.safeParse(invalid).success).toBe(false);
});

test("workflow presets validate and resolve legacy settings", () => {
	for (const workflowPreset of ["planner-subtasks", "planner-implementer", "one-shot"])
		expect(ticketExecutionSettingsSchema.safeParse({ workflowPreset }).success).toBe(true);
	expect(ticketExecutionSettingsSchema.safeParse({ workflowPreset: "invalid" }).success).toBe(false);
	// Absent and partial settings default to Planner + subtasks.
	expect(resolveTicketWorkflowPreset()).toBe("planner-subtasks");
	expect(resolveTicketWorkflowPreset({ skipPlanning: false })).toBe("planner-subtasks");
	expect(resolveTicketWorkflowPreset({ plannerAgentId: undefined, acceptRecommendations: true })).toBe(
		"planner-subtasks",
	);
	// Legacy skipPlanning keeps its explicit one-shot behavior and loses to an explicit preset.
	expect(resolveTicketWorkflowPreset({ skipPlanning: true })).toBe("one-shot");
	for (const workflowPreset of ["planner-subtasks", "planner-implementer", "one-shot"] as const) {
		expect(resolveTicketWorkflowPreset({ workflowPreset })).toBe(workflowPreset);
		expect(resolveTicketWorkflowPreset({ workflowPreset, skipPlanning: true })).toBe(workflowPreset);
	}
});

test("phase selections parse strictly and legacy tickets inherit without materializing defaults", () => {
	const providerId = "123e4567-e89b-42d3-a456-426614174001";
	const legacy = ticketExecutionSettingsSchema.parse({ providerId, permissions: "ask" });
	expect(ticketPhaseSettings(legacy, "implementation")).toEqual(ticketPhaseSettings(legacy, "planning"));
	expect(ticketPhaseSettings(legacy, "implementation").model).toBeUndefined();
	const settings = ticketExecutionSettingsSchema.parse({
		...legacy,
		implementation: { mode: "custom", providerId, model: "other", reasoningEffort: "high" },
	});
	expect(ticketPhaseSettings(settings, "implementation")).toMatchObject({
		providerId,
		model: "other",
		reasoningEffort: "high",
		permissions: "ask",
	});
	expect(ticketPhaseSettings(settings, "planning").model).toBeUndefined();
	for (const implementation of [
		{ mode: "custom" },
		{ mode: "same-as-planner", model: "other" },
		{ mode: "custom", providerId, permissions: "full-access" },
		{ mode: "unknown" },
	])
		expect(ticketExecutionSettingsSchema.safeParse({ implementation }).success).toBe(false);
	expect(
		ticketPhaseSettings({ ...settings, implementation: { mode: "same-as-planner" } }, "implementation").model,
	).toBeUndefined();
});

test("ticket collections can include retained archives beyond active board capacity", () => {
	const archived = Array.from({ length: 1001 }, (_, index) => ({
		id: `TASK-${index + 1}`,
		title: "Archived ticket",
		description: "",
		projectId: null,
		status: "done",
		priority: "P3",
		createdAt: "2026-11-03T00:00:00.000Z",
		archivedAt: "2026-11-04T00:00:00.000Z",
	}));
	expect(ticketsSchema.parse(archived)).toEqual(archived);
});

test("priorities form a closed P0-P4 enum with P3 as the omitted default", () => {
	expect(ticketPriorities).toEqual(["P0", "P1", "P2", "P3", "P4"]);
	for (const priority of ticketPriorities) {
		expect(ticketPrioritySchema.safeParse(priority).success).toBe(true);
		expect(createTicketSchema.parse({ projectId, title: "Task", priority }).priority).toBe(priority);
	}
	for (const priority of ["P5", "p0", "", "P-1", "P00", " P3", 0, null, ["P3"]])
		expect(ticketPrioritySchema.safeParse(priority).success).toBe(false);
	for (const priority of ["P5", "p0", "", null, 0])
		expect(createTicketSchema.safeParse({ projectId, title: "Task", priority }).success).toBe(false);
	// Omitted creation values default to P3 and every saved response carries a priority.
	expect(createTicketSchema.parse({ projectId, title: "Task" }).priority).toBe("P3");
	const saved = {
		id: "TASK-1",
		title: "Task",
		description: "",
		projectId: null,
		status: "todo" as const,
		createdAt: "2026-11-03T00:00:00.000Z",
	};
	expect(ticketSchema.parse(saved).priority).toBe("P3");
	expect(ticketSchema.parse({ ...saved, priority: "P0" }).priority).toBe("P0");
	for (const priority of ["P5", "p0", ""]) expect(ticketSchema.safeParse({ ...saved, priority }).success).toBe(false);
});

test("ticket-only flags are optional booleans with omitted values off", () => {
	const omitted = ticketExecutionSettingsSchema.parse({});
	expect(omitted.skipPlanning ?? false).toBe(false);
	expect(omitted.acceptRecommendations ?? false).toBe(false);
	expect(omitted.autoApprovePlan ?? false).toBe(false);
	for (const key of ["skipPlanning", "acceptRecommendations", "autoApprovePlan"]) {
		for (const value of ["true", 1, null])
			expect(ticketExecutionSettingsSchema.safeParse({ [key]: value }).success).toBe(false);
	}
	expect(
		createTicketSchema.parse({
			title: "Direct",
			projectId,
			executionSettings: { skipPlanning: true, acceptRecommendations: false, autoApprovePlan: true },
		}).executionSettings,
	).toEqual({ skipPlanning: true, acceptRecommendations: false, autoApprovePlan: true });
});

test("return capability is optional and only true when supplied", () => {
	const ticket = {
		id: "TASK-1",
		title: "Task",
		description: "",
		projectId: null,
		status: "todo",
		createdAt: "2026-11-03T00:00:00.000Z",
	};
	expect(ticketSchema.safeParse(ticket).success).toBe(true);
	expect(ticketSchema.parse({ ...ticket, canReturnToBacklog: true }).canReturnToBacklog).toBe(true);
	expect(ticketSchema.safeParse({ ...ticket, canReturnToBacklog: false }).success).toBe(false);
});

test("subtask progress stays a compact optional display projection", () => {
	const ticket = {
		id: "TASK-1",
		title: "Task",
		description: "",
		projectId: null,
		status: "in-progress" as const,
		createdAt: "2026-11-03T00:00:00.000Z",
	};
	// Omitted progress remains valid and absent from the parsed ticket.
	expect(ticketSchema.safeParse(ticket).success).toBe(true);
	expect(ticketSchema.parse(ticket)).not.toHaveProperty("subtaskProgress");
	const progress = { titles: ["First", "Second"], completedCount: 1 };
	expect(ticketSchema.parse({ ...ticket, subtaskProgress: progress }).subtaskProgress).toEqual(progress);
	// Only the six live-workflow states may drive the indicator; plan bodies and metadata are rejected.
	for (const currentState of ["queued", "dispatching", "running", "setup-failed", "failed", "uncertain"])
		expect(ticketSubtaskProgressSchema.safeParse({ ...progress, currentState }).success).toBe(true);
	for (const value of [
		{ ...progress, completedCount: -1 },
		{ ...progress, completedCount: 0.5 },
		{ ...progress, titles: [""] },
		{ ...progress, currentState: "idle" },
		{ ...progress, currentState: "merge-queued" },
		{ ...progress, currentState: "resetting" },
		{ ...progress, body: "plan text" },
		{ ...progress, plan: { revision: 1 } },
	])
		expect(ticketSchema.safeParse({ ...ticket, subtaskProgress: value }).success).toBe(false);
});

test("board exposes exactly four workflow stages", () => {
	expect(ticketStatuses).toEqual(["backlog", "todo", "in-progress", "done"]);
	expect(moveTicketSchema.safeParse({ status: "planning" }).success).toBe(false);
});

const projectId = "123e4567-e89b-42d3-a456-426614174000";

test("membership is optional, nullable or an epic key and ticket keys use TASK", () => {
	expect(updateTicketSchema.parse({ projectId, title: "Draft" })).not.toHaveProperty("epicId");
	for (const epicId of [null, "EPIC-1", "EPIC-100"])
		expect(createTicketSchema.parse({ projectId, title: "Draft", epicId }).epicId).toBe(epicId);
	for (const epicId of ["EPIC-0", "EPIC-01", "TASK-1", "missing", 1])
		expect(createTicketSchema.safeParse({ projectId, title: "Draft", epicId }).success).toBe(false);
	expect(moveTicketSchema.safeParse({ status: "todo", beforeId: "FORGE-1" }).success).toBe(false);
});

test("ticket settings are optional on creation and independent of scope edits", () => {
	const input = {
		title: "Ticket",
		projectId,
		executionSettings: { model: "runtime-id", reasoningEffort: "high", permissions: "full-access" },
	};
	expect(createTicketSchema.parse(input)).toEqual({ ...input, description: "", priority: "P3" });
	expect(updateTicketSchema.safeParse(input).success).toBe(false);
	expect(
		createTicketSchema.safeParse({ projectId, title: "Ticket", executionSettings: { reasoningEffort: "" } })
			.success,
	).toBe(false);
	expect(createTicketSchema.parse({ projectId, title: "Ticket", executionSettings: {} }).executionSettings).toEqual(
		{},
	);
});

test("dependencies are optional unique TASK keys on inputs and responses", () => {
	expect(createTicketSchema.parse({ projectId, title: "Draft" })).not.toHaveProperty("dependencyIds");
	expect(updateTicketSchema.parse({ projectId, title: "Draft" })).not.toHaveProperty("dependencyIds");
	const dependencyIds = ["TASK-1", "TASK-2"];
	expect(createTicketSchema.parse({ projectId, title: "Draft", dependencyIds }).dependencyIds).toEqual(dependencyIds);
	// An update may replace the saved list with an explicitly empty one.
	expect(updateTicketSchema.parse({ projectId, title: "Draft", dependencyIds: [] }).dependencyIds).toEqual([]);
	for (const invalid of [["TASK-1", "TASK-1"], ["TASK-0"], ["TASK-01"], ["EPIC-1"], ["nope"], [1], "TASK-1"])
		for (const schema of [createTicketSchema, updateTicketSchema])
			expect(schema.safeParse({ projectId, title: "Draft", dependencyIds: invalid }).success).toBe(false);
	const ticket = {
		id: "TASK-3",
		title: "Task",
		description: "",
		projectId: null,
		status: "todo",
		createdAt: "2026-11-03T00:00:00.000Z",
	};
	expect(ticketSchema.safeParse(ticket)).not.toHaveProperty("dependencyIds");
	expect(ticketSchema.parse({ ...ticket, dependencyIds }).dependencyIds).toEqual(dependencyIds);
	expect(ticketSchema.parse({ ...ticket, dependencyIds: [] }).dependencyIds).toEqual([]);
	expect(ticketSchema.safeParse({ ...ticket, dependencyIds: ["TASK-1", "TASK-1"] }).success).toBe(false);
	expect(ticketsSchema.parse([{ ...ticket, dependencyIds }])[0]?.dependencyIds).toEqual(dependencyIds);
});

test("tickets have bounded plain fields, immutable keys and explicit manual moves", () => {
	expect(createTicketSchema.parse({ projectId, title: "  First task  ", description: "Details" })).toEqual({
		title: "First task",
		description: "Details",
		projectId,
		priority: "P3",
	});
	for (const value of [
		{ projectId, title: " " },
		{ projectId, title: "x".repeat(121) },
		{ projectId, title: "Task", description: "x".repeat(4001) },
		{ projectId, title: "Task", status: "done" },
	])
		expect(createTicketSchema.safeParse(value).success).toBe(false);
	expect(moveTicketSchema.parse({ status: "done", beforeId: "TASK-2" })).toEqual({
		status: "done",
		beforeId: "TASK-2",
	});
	expect(moveTicketSchema.safeParse({ status: "unknown" }).success).toBe(false);
	expect(ticketSchema.safeParse({ id: "TASK-0" }).success).toBe(false);
});

test("tickets require one project and reject the legacy repository field", () => {
	expect(createTicketSchema.parse({ title: "Owned", projectId }).projectId).toBe(projectId);
	for (const value of [
		{ title: "Missing" },
		{ title: "Invalid", projectId: "invalid" },
		{ title: "Legacy", projectId, repositoryIds: [projectId] },
	])
		expect(createTicketSchema.safeParse(value).success).toBe(false);
});

test("epic responses expose an optional archive timestamp and stay strict", () => {
	const epic = {
		id: "EPIC-1",
		title: "Epic",
		description: "",
		projectId: null,
		createdAt: "2026-11-03T00:00:00.000Z",
	};
	expect(epicSchema.parse(epic)).not.toHaveProperty("archivedAt");
	const archivedAt = "2026-11-04T00:00:00.000Z";
	expect(epicSchema.parse({ ...epic, archivedAt }).archivedAt).toBe(archivedAt);
	const summary = epicSummarySchema.parse({
		...epic,
		archivedAt,
		counts: { backlog: 0, todo: 0, "in-progress": 0, done: 0 },
		total: 0,
		done: 0,
		complete: false,
	});
	expect(summary.archivedAt).toBe(archivedAt);
	for (const invalid of [null, "yesterday", "", 1])
		expect(epicSchema.safeParse({ ...epic, archivedAt: invalid }).success).toBe(false);
	expect(epicSchema.safeParse({ ...epic, extra: true }).success).toBe(false);
});

test("parent change requires a strict nullable epic key", () => {
	expect(updateTicketParentSchema.parse({ epicId: "EPIC-1" })).toEqual({ epicId: "EPIC-1" });
	expect(updateTicketParentSchema.parse({ epicId: null })).toEqual({ epicId: null });
	for (const value of [
		{},
		{ epicId: undefined },
		{ epicId: "EPIC-0" },
		{ epicId: "TASK-1" },
		{ epicId: "" },
		{ epicId: null, extra: 1 },
	])
		expect(updateTicketParentSchema.safeParse(value).success).toBe(false);
});

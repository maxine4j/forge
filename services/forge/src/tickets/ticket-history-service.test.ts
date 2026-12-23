import type { TaskAgent } from "@forge/contracts/task-agents";
import type { TicketHistoryEvent } from "@forge/contracts/tickets";
import { expect, test } from "vitest";

import type { ITaskAgentStore } from "../task-agents/task-agent-store.ts";
import { TicketHistoryService } from "./ticket-history-service.ts";

const status: TicketHistoryEvent = {
	id: 1,
	visitId: 1,
	ticketId: "TASK-55",
	at: "2026-11-13T11:12:38.000Z",
	status: "in-progress",
	type: "status",
	outcome: "completed",
};
const step = (
	id: number,
	type: TicketHistoryEvent["type"],
	outcome: TicketHistoryEvent["outcome"],
): TicketHistoryEvent => ({ ...status, id, type, outcome });

const assigned = (id: number, reason?: string): TicketHistoryEvent => ({
	...step(id, "agent-assigned", "completed"),
	reason,
});

const agentFor = (id: string, name: string, retired = false): TaskAgent => ({
	id,
	name,
	models: [],
	maxConcurrentTickets: 1,
	retired,
	avatarColour: "Coral",
	avatarSymbol: "Robot",
});

/** Tracks lookup calls so each distinct recorded ID resolves once per page. */
const agentLookup = (names: Map<string, string>, state: { retired?: boolean } = {}) => {
	const calls: string[] = [];
	const store: ITaskAgentStore = {
		async get(id) {
			calls.push(id);
			const name = names.get(id);
			return name === undefined ? undefined : agentFor(id, name, !!state.retired);
		},
		list: async () => [],
		save: async () => {},
		retire: async () => false,
	};
	return { calls, store };
};

const historyFor = (events: TicketHistoryEvent[], names = new Map<string, string>()) =>
	new TicketHistoryService(
		{ read: async () => ({ recordedFrom: status.at, bootstrapped: true, events }) },
		agentLookup(names).store,
	);

test("a resumed bootstrapped execution shows active work without inventing earlier milestones", async () => {
	const history = historyFor([status, step(2, "recovery", "action-required"), step(3, "resumed", "working")]);
	expect((await history.read(status.ticketId, 0)).events).toMatchObject([
		{ type: "status", outcome: "working" },
		{ type: "recovery", outcome: "completed" },
		{ type: "resumed", outcome: "working" },
	]);
});

test("resuming a known phase keeps completed plans and only the active phase working", async () => {
	const events = [
		status,
		step(2, "plan-created", "completed"),
		step(3, "implementing", "queued"),
		step(4, "implementing", "working"),
		step(5, "action-required", "action-required"),
		step(6, "resumed", "working"),
	];
	const { events: rows } = await historyFor(events).read(status.ticketId, 0);
	expect(rows.map(({ id, outcome }) => [id, outcome])).toEqual([
		[1, "working"],
		[2, "completed"],
		[3, "completed"],
		[4, "working"],
		[5, "completed"],
		[6, "completed"],
	]);
	expect(events.at(-2)?.outcome).toBe("action-required");
});

test("TASK-55 cleanup settles across the page boundary and appends after the same-time Backlog transition", async () => {
	const cleanup = step(98, "cleanup", "working");
	const backlog: TicketHistoryEvent = { ...status, id: 100, visitId: 100, status: "backlog" };
	const complete = { ...step(101, "cleanup", "completed"), at: "2026-11-13T11:12:41.000Z" };
	const history = historyFor([
		complete,
		backlog,
		step(99, "canceled", "canceled"),
		cleanup,
		...Array.from({ length: 96 }, (_, index) => step(index + 2, "plan-adjusted", "completed")),
		status,
	]);
	const first = await history.read(status.ticketId, 0);
	expect(first.events.map(({ id }) => id)).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
	expect(first.events.at(-3)).toMatchObject({ id: 98, outcome: "completed", at: backlog.at });
	expect(first.events.at(-1)).toEqual({ ...backlog, phaseId: 100 });
	expect(first.nextCursor).toBe(100);
	expect((await history.read(status.ticketId, 100)).events).toEqual([{ ...complete, phaseId: 101 }]);
});

test("polling appends late events and updates outcomes by ID across already loaded rows", async () => {
	const backlog: TicketHistoryEvent = { ...status, id: 3, visitId: 3, status: "backlog" };
	const nextVisit = { ...status, id: 4, visitId: 4 };
	const ongoing = { ...step(5, "implementing", "working"), visitId: nextVisit.id };
	const events = [status, step(2, "cleanup", "working"), backlog, nextVisit, ongoing];
	const history = historyFor(events);
	expect((await history.read(status.ticketId, 0)).events.at(1)?.outcome).toBe("working");
	// Late records can carry an older timestamp than the last visible row.
	const complete = { ...step(6, "cleanup", "completed"), at: "2026-11-13T11:12:37.000Z" };
	events.push(complete);
	const update = await history.read(status.ticketId, ongoing.id);
	expect(update.events).toEqual([{ ...complete, phaseId: 6 }]);
	expect(update.outcomeUpdates).toContainEqual({ id: 2, outcome: "completed" });
	expect(update.outcomeUpdates).toContainEqual({ id: ongoing.id, outcome: "working" });
	expect(update.nextCursor).toBeUndefined();
	expect((await history.read(status.ticketId, complete.id)).events).toEqual([]);
});

test("explicitly tracked work rows keep their own outcomes without legacy settlement", async () => {
	const subtask = { ...step(2, "implementing-subtask", "working"), subtaskNumber: 2 };
	const backlog: TicketHistoryEvent = { ...status, id: 4, visitId: 4, status: "backlog" };
	const history = historyFor([status, subtask, step(3, "worktree-created", "working"), backlog]);
	const { events } = await history.read(status.ticketId, 0);
	// Leaving In progress cancels legacy pending work but never tracked rows settled by their writers.
	expect(events.map(({ id, outcome }) => [id, outcome])).toEqual([
		[1, "completed"],
		[2, "working"],
		[3, "working"],
		[4, "completed"],
	]);
	expect(events.at(1)).toMatchObject({ type: "implementing-subtask", subtaskNumber: 2, phaseId: 1 });
});

test("phase runs key contiguous visits, continue late events and follow the latest child", async () => {
	const backlog: TicketHistoryEvent = { ...status, id: 5, visitId: 5, status: "backlog" };
	const late = { ...step(6, "implemented", "completed"), visitId: 1 };
	const history = historyFor([
		status,
		step(2, "plan-created", "completed"),
		{ ...status, id: 3, visitId: 3, status: "in-progress" },
		{ ...step(4, "implementing", "working"), visitId: 3 },
		backlog,
		late,
	]);
	const page = await history.read(status.ticketId, 0);
	expect(page.events.map(({ id, phaseId }) => [id, phaseId])).toEqual([
		[1, 1],
		[2, 1],
		[3, 3],
		[4, 3],
		[5, 5],
		[6, 6],
	]);
	// The Backlog visit cancels the legacy working step, and headers follow projected outcomes.
	expect(page.phaseOutcomes).toEqual({ "1": "completed", "3": "canceled", "5": "completed", "6": "completed" });
});

test("group headers use the latest child even when it arrives after a page boundary", async () => {
	const failure = { ...step(150, "failure", "failed") };
	const history = historyFor([
		status,
		...Array.from({ length: 148 }, (_, index) => step(index + 2, "plan-adjusted", "completed")),
		failure,
	]);
	const first = await history.read(status.ticketId, 0);
	expect(first.events).toHaveLength(100);
	expect(first.nextCursor).toBe(100);
	expect(first.phaseOutcomes).toEqual({ "1": "failed" });
	const last = await history.read(status.ticketId, first.nextCursor!);
	expect(last.phaseOutcomes).toEqual({ "1": "failed" });
	expect(last.events.at(-1)).toMatchObject({ id: 150, outcome: "failed", phaseId: 1 });
});

test("post-merge worktree cleanup stays in Done across cursors and live updates", async () => {
	const done: TicketHistoryEvent = { ...status, id: 100, visitId: 100, status: "done" };
	const events = [
		status,
		...Array.from({ length: 98 }, (_, index) => step(index + 2, "implemented", "completed")),
		done,
		step(101, "cleanup", "working"),
	];
	const history = historyFor(events);
	const first = await history.read(status.ticketId, 0);
	expect(first.nextCursor).toBe(done.id);
	expect(first.phaseOutcomes).toEqual({ "1": "completed", "100": "working" });
	const active = await history.read(status.ticketId, done.id);
	expect(active.events).toEqual([{ ...events[100], phaseId: done.id }]);
	expect(active.phaseOutcomes).toEqual(first.phaseOutcomes);

	events.push(step(102, "cleanup", "completed"), step(103, "worktree-cleaned-up", "completed"));
	const settled = await history.read(status.ticketId, 101);
	expect(settled.events).toEqual(events.slice(-2).map((event) => ({ ...event, phaseId: done.id })));
	expect(settled.outcomeUpdates).toContainEqual({ id: 101, outcome: "completed" });
	expect(settled.phaseOutcomes).toEqual({ "1": "completed", "100": "completed" });

	events.push({ ...status, id: 104, visitId: 104, status: "backlog" });
	const reopened = await history.read(status.ticketId, 103);
	expect(reopened.events).toMatchObject([{ id: 104, phaseId: 104, status: "backlog" }]);
});

test("assignment rows show saved names, resolve each ID once, and preserve other reasons", async () => {
	const planner = "11111111-1111-4111-8111-111111111111";
	const implementer = "22222222-2222-4222-8222-222222222222";
	const missing = "33333333-3333-4333-8333-333333333333";
	const lookup = agentLookup(
		new Map([
			[planner, "Atlas"],
			[implementer, "Mercury"],
		]),
	);
	const events = [
		status,
		assigned(2, `Planner: ${planner}`),
		assigned(3, `Implementer: ${implementer}`),
		assigned(4, `Planner: ${planner}`),
		assigned(5, "Planner: removed"),
		assigned(6, `Planner: ${missing}`),
		assigned(7, "Planner: invented"),
		{ ...step(8, "revising-plan", "completed"), reason: `Planner: ${planner}` },
	];
	const history = new TicketHistoryService(
		{ read: async () => ({ recordedFrom: status.at, bootstrapped: true, events }) },
		lookup.store,
	);
	const { events: rows } = await history.read(status.ticketId, 0);
	expect(rows.filter((event) => event.type === "agent-assigned").map((event) => event.reason)).toEqual([
		"Planner: Atlas",
		"Implementer: Mercury",
		"Planner: Atlas",
		"Planner: removed",
		"Planner: Unknown agent",
		"Planner: invented",
	]);
	// Reasons outside the exact recorded format stay untouched, including on unrelated event types.
	expect(rows.at(-1)).toMatchObject({ type: "revising-plan", reason: `Planner: ${planner}` });
	// Each distinct recorded ID resolves once per page.
	expect(lookup.calls).toEqual([planner, implementer, missing]);
	// Source events keep their original IDs, timestamps and reasons.
	expect(events.map(({ id, reason }) => [id, reason])).toEqual([
		[1, undefined],
		[2, `Planner: ${planner}`],
		[3, `Implementer: ${implementer}`],
		[4, `Planner: ${planner}`],
		[5, "Planner: removed"],
		[6, `Planner: ${missing}`],
		[7, "Planner: invented"],
		[8, `Planner: ${planner}`],
	]);
});

test("a fresh read reflects renames and keeps a retired agent's saved name", async () => {
	const planner = "11111111-1111-4111-8111-111111111111";
	const names = new Map([[planner, "Atlas"]]);
	const state: { retired?: boolean } = {};
	const history = historyFor([status, assigned(2, `Planner: ${planner}`)], names);
	const reason = async () => (await history.read(status.ticketId, 0)).events[1]?.reason;
	expect(await reason()).toBe("Planner: Atlas");
	names.set(planner, "Atlas renamed");
	expect(await reason()).toBe("Planner: Atlas renamed");
	state.retired = true;
	const lookup = agentLookup(names, state);
	const retired = new TicketHistoryService(
		{
			read: async () => ({
				recordedFrom: status.at,
				bootstrapped: true,
				events: [status, assigned(2, `Planner: ${planner}`)],
			}),
		},
		lookup.store,
	);
	expect((await retired.read(status.ticketId, 0)).events[1]?.reason).toBe("Planner: Atlas renamed");
});

test("assignment names project onto cursor-loaded pages", async () => {
	const planner = "11111111-1111-4111-8111-111111111111";
	const history = historyFor(
		[
			status,
			...Array.from({ length: 100 }, (_, index) => step(index + 2, "plan-adjusted", "completed")),
			assigned(102, `Planner: ${planner}`),
		],
		new Map([[planner, "Atlas"]]),
	);
	const first = await history.read(status.ticketId, 0);
	expect(first.events).toHaveLength(100);
	expect(first.nextCursor).toBe(100);
	expect(first.events.some((event) => event.type === "agent-assigned")).toBe(false);
	const second = await history.read(status.ticketId, first.nextCursor!);
	expect(second.events.at(-1)).toMatchObject({ type: "agent-assigned", reason: "Planner: Atlas", phaseId: 1 });
	expect(second.nextCursor).toBeUndefined();
});

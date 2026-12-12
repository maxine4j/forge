import type { TicketHistoryEvent } from "@forge/contracts/tickets";
import { expect, test } from "vitest";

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

const historyFor = (events: TicketHistoryEvent[]) =>
	new TicketHistoryService({
		read: async () => ({ recordedFrom: status.at, bootstrapped: true, events }),
	});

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

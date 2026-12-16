import type { EpicSummary, Ticket } from "@forge/contracts/tickets";
import { expect, test } from "vitest";

import { groupInProgressByEpic, groupReadyRuns } from "./active-tasks.tsx";

const ticket = (fields: Partial<Ticket> = {}): Ticket => ({
	id: "TASK-1",
	title: "Ticket",
	description: "",
	projectId: "6f1f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f",
	status: "todo",
	priority: "P3",
	createdAt: "2026-12-15T00:00:00.000Z",
	...fields,
});

const epic = (fields: Partial<EpicSummary> = {}): EpicSummary => ({
	id: "EPIC-1",
	title: "Epic",
	description: "",
	projectId: "6f1f6f6f-6f6f-4f6f-8f6f-6f6f6f6f6f6f",
	createdAt: "2026-12-15T00:00:00.000Z",
	counts: { backlog: 0, todo: 0, "in-progress": 0, done: 0 },
	total: 0,
	done: 0,
	complete: false,
	...fields,
});

test("in progress groups cover only unarchived in-progress tickets across projects", () => {
	const tickets = [
		ticket({ id: "TASK-2", status: "in-progress", epicId: "EPIC-1" }),
		ticket({ id: "TASK-1", status: "in-progress" }),
		ticket({ id: "TASK-3", status: "in-progress", epicId: "EPIC-1", archivedAt: "2026-12-14T00:00:00.000Z" }),
		ticket({ id: "TASK-4", status: "todo" }),
		ticket({ id: "TASK-5", status: "backlog" }),
		ticket({ id: "TASK-6", status: "done" }),
	];
	const groups = groupInProgressByEpic(tickets, [epic()]);
	expect(groups.map((group) => [group.epic?.id ?? null, group.tickets.map((value) => value.id)])).toEqual([
		[null, ["TASK-1"]],
		["EPIC-1", ["TASK-2"]],
	]);
});

test("in progress groups sort with the backlog comparator within groups and by first ticket", () => {
	const tickets = [
		ticket({ id: "TASK-9", status: "in-progress", epicId: "EPIC-2" }),
		ticket({ id: "TASK-2", status: "in-progress", epicId: "EPIC-1", agentStatus: "working" }),
		ticket({ id: "TASK-1", status: "in-progress", epicId: "EPIC-1", needsAttention: true }),
		ticket({ id: "TASK-10", status: "in-progress", epicId: "EPIC-2" }),
	];
	const groups = groupInProgressByEpic(tickets, [epic({ id: "EPIC-1" }), epic({ id: "EPIC-2" })]);
	expect(groups.map((group) => group.epic?.id)).toEqual(["EPIC-1", "EPIC-2"]);
	expect(groups[0]?.tickets.map((value) => value.id)).toEqual(["TASK-1", "TASK-2"]);
	expect(groups[1]?.tickets.map((value) => value.id)).toEqual(["TASK-9", "TASK-10"]);
});

test("tickets with missing or archived epic metadata group under no epic", () => {
	const tickets = [
		ticket({ id: "TASK-1", status: "in-progress", epicId: "EPIC-9" }),
		ticket({ id: "TASK-2", status: "in-progress", epicId: "EPIC-1" }),
	];
	const groups = groupInProgressByEpic(tickets, [epic({ id: "EPIC-1", archivedAt: "2026-12-14T00:00:00.000Z" })]);
	expect(groups).toHaveLength(1);
	expect(groups[0]?.epic).toBeUndefined();
	expect(groups[0]?.tickets.map((value) => value.id)).toEqual(["TASK-1", "TASK-2"]);
});

test("ready runs keep collection order and repeat headings for interleaved epics", () => {
	const tickets = [
		ticket({ id: "TASK-1", status: "todo", epicId: "EPIC-1" }),
		ticket({ id: "TASK-2", status: "in-progress", epicId: "EPIC-1" }),
		ticket({ id: "TASK-3", status: "todo", epicId: "EPIC-2" }),
		ticket({ id: "TASK-4", status: "todo", epicId: "EPIC-1" }),
		ticket({ id: "TASK-5", status: "todo", archivedAt: "2026-12-14T00:00:00.000Z" }),
		ticket({ id: "TASK-6", status: "todo" }),
		ticket({ id: "TASK-7", status: "todo" }),
		ticket({ id: "TASK-8", status: "backlog" }),
	];
	const groups = groupReadyRuns(tickets, [epic({ id: "EPIC-1" }), epic({ id: "EPIC-2" })]);
	expect(groups.map((group) => [group.epic?.id ?? null, group.tickets.map((value) => value.id)])).toEqual([
		["EPIC-1", ["TASK-1"]],
		["EPIC-2", ["TASK-3"]],
		["EPIC-1", ["TASK-4"]],
		[null, ["TASK-6", "TASK-7"]],
	]);
});

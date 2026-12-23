import type { EpicSummary, Ticket } from "@forge/contracts/tickets";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, expect, test, vi } from "vitest";

import * as backlogSort from "./backlog-sort.ts";
import { TaskBacklog } from "./task-backlog.tsx";
import * as ticketIndicator from "./ticket-indicator.tsx";

const epicCount = 20;
const perEpic = 50;
const statuses = ["in-progress", "todo", "backlog", "done"] as const;
const createdAt = "2026-11-14T00:00:00.000Z";

const ticket = (fields: Partial<Ticket> = {}): Ticket => ({
	id: "TASK-1",
	title: "Ticket",
	description: "",
	projectId: null,
	status: "backlog",
	priority: "P3",
	createdAt,
	...fields,
});

const shuffle = <Value>(items: Value[]): Value[] => {
	const result = [...items];
	let state = 0x9e3779b9;
	for (let index = result.length - 1; index > 0; index -= 1) {
		state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
		const swap = state % (index + 1);
		[result[index], result[swap]] = [result[swap]!, result[index]!];
	}
	return result;
};

const epics: EpicSummary[] = Array.from({ length: epicCount }, (_, epic) => ({
	id: `EPIC-${epic + 1}`,
	title: `Epic ${epic + 1}`,
	description: "",
	projectId: null,
	createdAt,
	counts: { backlog: perEpic, todo: 0, "in-progress": 0, done: 0 },
	total: perEpic,
	done: 0,
	complete: false,
}));

const unassignedTickets = [
	ticket({ id: "TASK-1", title: "Unassigned done", status: "done" }),
	ticket({ id: "TASK-2", title: "Unassigned in progress", status: "in-progress" }),
];

const epicTickets = new Map<string, Ticket[]>(
	epics.map((epic, epicIndex) => [
		epic.id,
		Array.from({ length: perEpic }, (_, slot) =>
			ticket({
				id: `TASK-${1000 + epicIndex * perEpic + slot + 1}`,
				title: `Epic ${epicIndex + 1} ticket ${slot + 1}`,
				epicId: epic.id,
				status: statuses[slot % statuses.length]!,
			}),
		),
	]),
);

const tickets = shuffle([...unassignedTickets, ...epics.flatMap((epic) => epicTickets.get(epic.id)!)]);
const unassignedOrder = ["TASK-2", "TASK-1"];

const comparedIds = () =>
	new Set(vi.mocked(backlogSort.compareBacklogTickets).mock.calls.flatMap(([left, right]) => [left.id, right.id]));

const renderedIndicatorIds = () =>
	vi.mocked(ticketIndicator.TicketIndicator).mock.calls.map(([props]) => props.ticket.id);

const renderedRows = (markup: string) =>
	[...markup.matchAll(/class="backlog-open"[^>]*aria-label="([^ "]+)/g)].map((match) => match[1]!);

const backlogOrder = (epicId: string) =>
	statuses.flatMap((_, rank) =>
		epicTickets
			.get(epicId)!
			.filter((_, slot) => slot % statuses.length === rank)
			.map((value) => value.id),
	);

const renderBacklog = (collapsed: string[]) =>
	renderToStaticMarkup(
		createElement(TaskBacklog, {
			tickets,
			busy: false,
			loading: false,
			error: "",
			open: () => undefined,
			epics,
			collapsed,
			toggleEpic: () => undefined,
			openEpic: () => undefined,
			createInEpic: () => undefined,
			createUnassigned: () => undefined,
		}),
	);

afterEach(() => {
	vi.restoreAllMocks();
});

test("collapsed epics skip sorting and row construction for a large backlog", () => {
	const compare = vi.spyOn(backlogSort, "compareBacklogTickets");
	const indicator = vi.spyOn(ticketIndicator, "TicketIndicator");

	const markup = renderBacklog(epics.map((epic) => epic.id));

	expect(tickets).toHaveLength(1002);
	expect(epics.map((epic) => epicTickets.get(epic.id)).every((value) => value?.length === perEpic)).toBe(true);
	expect(markup.match(/<table[^>]*hidden="/g)).toHaveLength(epicCount);
	expect(markup.match(/<tbody/g)).toHaveLength(1);
	expect(markup.match(/aria-expanded="false"/g)).toHaveLength(epicCount);
	expect(
		epics.every(
			(epic) =>
				markup.includes(`aria-controls="children-${epic.id}"`) && markup.includes(`id="children-${epic.id}"`),
		),
	).toBe(true);
	expect(renderedRows(markup)).toEqual(unassignedOrder);
	expect(comparedIds()).toEqual(new Set(unassignedTickets.map((value) => value.id)));
	expect(compare.mock.calls.length).toBeLessThan(10);
	expect(renderedIndicatorIds()).toEqual(unassignedOrder);
	expect(indicator).toHaveBeenCalledTimes(unassignedOrder.length);
});

test("reopening one epic sorts and renders only its tickets", () => {
	const compare = vi.spyOn(backlogSort, "compareBacklogTickets");
	const indicator = vi.spyOn(ticketIndicator, "TicketIndicator");
	const opened = epics[6]!.id;

	const markup = renderBacklog(epics.map((epic) => epic.id).filter((id) => id !== opened));

	const allowed = new Set([...unassignedOrder, ...epicTickets.get(opened)!.map((value) => value.id)]);
	expect(compare.mock.calls.length).toBeLessThan(epicCount * perEpic);
	expect([...comparedIds()].every((id) => allowed.has(id))).toBe(true);
	expect(renderedIndicatorIds()).toEqual([...unassignedOrder, ...backlogOrder(opened)]);
	expect(renderedRows(markup)).toEqual([...unassignedOrder, ...backlogOrder(opened)]);
	expect(markup.match(/<tbody/g)).toHaveLength(2);
	expect(markup.match(/<table[^>]*hidden="/g)).toHaveLength(epicCount - 1);
	expect(indicator).toHaveBeenCalledTimes(unassignedOrder.length + perEpic);
});

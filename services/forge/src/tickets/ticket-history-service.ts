import type { TicketHistory, TicketHistoryEvent } from "@forge/contracts/tickets";

import type { ITicketHistoryStore } from "./ticket-history-store.ts";

export interface ITicketHistoryService {
	/** Returns the next page in append order and current outcomes for previously loaded rows. */
	read(ticketId: string, after: number): Promise<TicketHistory>;
}

interface Visit {
	status: TicketHistoryEvent;
	pending: TicketHistoryEvent[];
	last?: TicketHistoryEvent;
}

const pageSize = 100;
const isPending = (event: TicketHistoryEvent): boolean =>
	["working", "queued", "action-required"].includes(event.outcome);
const isActivePhase = (event: TicketHistoryEvent): boolean =>
	["planning", "implementing", "rebasing"].includes(event.type) && event.outcome === "working";

export class TicketHistoryService implements ITicketHistoryService {
	constructor(private readonly store: ITicketHistoryStore) {}

	async read(ticketId: string, after: number): Promise<TicketHistory> {
		const { events: recorded, ...metadata } = await this.store.read(ticketId);
		const ordered = recorded.toSorted((left, right) => left.id - right.id);
		const timeline = ordered.map((event) => ({ ...event }));
		this.resolveOutcomes(timeline);

		const events: TicketHistoryEvent[] = [];
		const outcomeUpdates: TicketHistory["outcomeUpdates"] = [];
		let nextCursor: number | undefined;
		for (const [index, event] of timeline.entries()) {
			if (event.id <= after) {
				const original = ordered.at(index)!;
				if (original.type === "status" || isPending(original)) {
					outcomeUpdates.push({ id: event.id, outcome: event.outcome });
				}
			} else if (events.length < pageSize) {
				events.push(event);
			} else {
				nextCursor = events.at(-1)?.id;
				break;
			}
		}
		return { ...metadata, events, outcomeUpdates, ...(nextCursor !== undefined && { nextCursor }) };
	}

	private resolveOutcomes(timeline: TicketHistoryEvent[]): void {
		const visits = new Map<number, Visit>();
		let current: Visit | undefined;
		for (const event of timeline) {
			if (event.type === "status") {
				if (current) this.closeVisit(current, event);
				current = { status: event, pending: [] };
				visits.set(event.id, current);
			} else {
				const visit = visits.get(event.visitId);
				if (visit) this.recordMilestone(visit, event);
			}
		}
		if (current && ["todo", "in-progress"].includes(current.status.status)) {
			current.status.outcome =
				current.pending.at(-1)?.outcome
				?? current.last?.outcome
				?? (current.status.status === "todo" ? "queued" : "completed");
		}
	}

	private closeVisit(visit: Visit, transition: TicketHistoryEvent): void {
		const completed =
			transition.status === "done" || (visit.status.status === "todo" && transition.status === "in-progress");
		for (const step of visit.pending) {
			// Cleanup can outlive the visit that allocated the workspace.
			if (step.type !== "cleanup") step.outcome = completed ? "completed" : "canceled";
		}
		visit.pending = visit.pending.filter(isPending);
	}

	private recordMilestone(visit: Visit, event: TicketHistoryEvent): void {
		const queued =
			event.outcome === "working"
				? visit.pending.findLast((step) => step.type === event.type && step.outcome === "queued")
				: undefined;
		for (const step of visit.pending) {
			if (step.type === "cleanup") {
				if (event.type === "cleanup" && event.outcome === "completed") step.outcome = "completed";
				else if (event.type === "failure") step.outcome = "failed";
			} else if (
				event.outcome === "working"
				&& (step === queued
					|| (step.type === "retry" && step.outcome === "queued")
					|| (step.type === "awaiting-approval"
						&& step.outcome === "action-required"
						&& event.type === "planning"))
			) {
				step.outcome = "completed";
			} else if (!queued && event.type !== "cleanup") {
				this.resolveMilestone(step, event);
			}
		}
		visit.pending = visit.pending.filter(isPending);
		if (event.type === "resumed" && visit.pending.some(isActivePhase)) event.outcome = "completed";
		if (isPending(event)) visit.pending.push(event);
		visit.last = event;
	}

	private resolveMilestone(step: TicketHistoryEvent, event: TicketHistoryEvent): void {
		if (event.type === "failure" || event.type === "canceled") step.outcome = event.outcome;
		else if (event.type === "action-required" || event.type === "recovery") step.outcome = "action-required";
		else if (event.type === "resumed") {
			step.outcome = ["planning", "implementing", "rebasing"].includes(step.type) ? "working" : "completed";
		} else if (
			["plan-created", "plan-adjusted", "plan-approved", "implemented", "merged", "rebasing"].includes(event.type)
		) {
			step.outcome = "completed";
		}
	}
}

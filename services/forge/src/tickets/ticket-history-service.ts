import type { TicketHistory, TicketHistoryEvent } from "@forge/contracts/tickets";
import { z } from "zod";

import type { ITaskAgentStore } from "../task-agents/task-agent-store.ts";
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
/** Explicitly tracked rows carry their own settlement; legacy broad matching never settles them. */
const trackedTypes: ReadonlySet<TicketHistoryEvent["type"]> = new Set([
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
]);
interface PhaseRun {
	id: number;
	visitId: number;
	done: boolean;
	child?: TicketHistoryEvent["outcome"];
	status?: TicketHistoryEvent["outcome"];
}

export class TicketHistoryService implements ITicketHistoryService {
	constructor(
		private readonly store: ITicketHistoryStore,
		private readonly agents: Pick<ITaskAgentStore, "get">,
	) {}

	async read(ticketId: string, after: number): Promise<TicketHistory> {
		const { events: recorded, ...metadata } = await this.store.read(ticketId);
		const ordered = recorded.toSorted((left, right) => left.id - right.id);
		const timeline = ordered.map((event) => ({ ...event }));
		this.resolveOutcomes(timeline);
		const phases = this.projectPhases(timeline);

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
		// Group headers reflect the latest child of every run intersecting loaded or returned rows,
		// even when that child has not been paged in yet.
		const bound = events.at(-1)?.id ?? after;
		const phaseOutcomes: Record<string, TicketHistoryEvent["outcome"]> = {};
		let grouped = false;
		for (const [id, outcome] of phases) {
			if (id <= bound) {
				phaseOutcomes[String(id)] = outcome;
				grouped = true;
			}
		}
		await this.projectAssignments(events);
		return {
			...metadata,
			events,
			outcomeUpdates,
			...(grouped && { phaseOutcomes }),
			...(nextCursor !== undefined && { nextCursor }),
		};
	}

	/** Swap recorded Planner/Implementer UUID reasons for each agent's current saved display name. */
	private async projectAssignments(events: TicketHistoryEvent[]): Promise<void> {
		const labels = new Map<string, string>();
		for (const event of events) {
			if (event.type !== "agent-assigned") continue;
			const match = /^(Planner|Implementer): (\S+)$/u.exec(event.reason ?? "");
			if (!match) continue;
			const [, role, id] = match;
			if (role === undefined || id === undefined) continue;
			if (!z.uuid().safeParse(id).success) continue;
			let label = labels.get(id);
			if (label === undefined) {
				const agent = await this.agents.get(id);
				label = agent ? `${role}: ${agent.name}` : `${role}: Unknown agent`;
				labels.set(id, label);
			}
			event.reason = label;
		}
	}

	/** Keys visit runs by their first event ID and keeps post-completion activity in Done. */
	private projectPhases(timeline: TicketHistoryEvent[]): Map<number, TicketHistoryEvent["outcome"]> {
		const outcomes = new Map<number, TicketHistoryEvent["outcome"]>();
		const runs: PhaseRun[] = [];
		let current: PhaseRun | undefined;
		for (const event of timeline) {
			const transition = event.type === "status";
			if (!current || transition || (!current.done && event.visitId !== current.visitId)) {
				current = { id: event.id, visitId: event.visitId, done: transition && event.status === "done" };
				runs.push(current);
			}
			event.phaseId = current.id;
			if (transition) current.status = event.outcome;
			else current.child = event.outcome;
		}
		for (const run of runs) outcomes.set(run.id, run.child ?? run.status ?? "completed");
		return outcomes;
	}

	private resolveOutcomes(timeline: TicketHistoryEvent[]): void {
		const visits = new Map<number, Visit>();
		let current: Visit | undefined;
		for (const event of timeline) {
			if (event.type === "status") {
				if (current) this.closeVisit(current, event);
				current = { status: event, pending: [] };
				visits.set(event.id, current);
			} else if (!trackedTypes.has(event.type)) {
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

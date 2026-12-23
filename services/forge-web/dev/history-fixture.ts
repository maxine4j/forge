import type { TicketHistory, TicketHistoryEvent } from "@forge/contracts/tickets";

/** Mirrors the server's visit grouping and keeps post-completion activity in Done. */
export function projectPhases(events: TicketHistoryEvent[]): Record<string, TicketHistoryEvent["outcome"]> {
	const phaseOutcomes: Record<string, TicketHistoryEvent["outcome"]> = {};
	const children = new Map<number, TicketHistoryEvent["outcome"]>();
	const rows = new Map<number, TicketHistoryEvent["outcome"]>();
	let run: { id: number; visitId: number; done: boolean } | undefined;
	for (const event of events) {
		const transition = event.type === "status";
		if (!run || transition || (!run.done && event.visitId !== run.visitId)) {
			run = { id: event.id, visitId: event.visitId, done: transition && event.status === "done" };
			phaseOutcomes[String(run.id)] = "completed";
		}
		event.phaseId = run.id;
		if (transition) rows.set(run.id, event.outcome);
		else children.set(run.id, event.outcome);
	}
	for (const key of Object.keys(phaseOutcomes))
		phaseOutcomes[key] = children.get(Number(key)) ?? rows.get(Number(key)) ?? "completed";
	return phaseOutcomes;
}

/** Controlled history for mock development and browser state coverage. */
export function historyFixture(
	ticketId: string,
	currentStatus?: TicketHistoryEvent["status"],
	activeOutcome: "queued" | "working" = "queued",
): TicketHistory {
	const events: TicketHistoryEvent[] = [];
	let visitId = 1;
	let status: TicketHistoryEvent["status"] = "backlog";
	const add = (
		type: TicketHistoryEvent["type"],
		outcome: TicketHistoryEvent["outcome"],
		extra?: { revision?: number; subtaskNumber?: number; reason?: string },
	) => {
		const id = events.length + 1;
		if (type === "status") visitId = id;
		events.push({
			id,
			ticketId,
			visitId,
			status,
			type,
			outcome,
			at: `2026-11-13T12:${String(id).padStart(2, "0")}:00.000Z`,
			...extra,
		});
	};
	add("status", "completed");
	add("ticket-created", "completed");
	add("workflow-selected", "completed", { reason: "planner-implementer" });
	add("agent-assigned", "completed", { reason: "Planner: Atlas" });
	add("agent-assigned", "completed", { reason: "Implementer: Mercury" });
	status = "todo";
	add("status", "completed");
	add("model-provider-assigned", "completed", { reason: "OpenAI" });
	status = "in-progress";
	add("status", "completed");
	add("worktree-created", "completed");
	add("planning", "failed");
	add("failure", "failed", { reason: "Execution failed. Review Chat and retry." });
	add("retry", "queued");
	add("implementing", "canceled");
	add("canceled", "canceled");
	status = "backlog";
	add("status", "completed");
	status = "todo";
	add("status", "completed");
	status = "in-progress";
	add("status", currentStatus === undefined || currentStatus === "in-progress" ? activeOutcome : "completed");
	add("plan-approved", "completed", { revision: 2 });
	if (currentStatus === "done") {
		add("implementing-subtask", "completed", { subtaskNumber: 1 });
		add("implementing-subtask", "completed", { subtaskNumber: 2 });
		add("implemented", "completed");
		add("merge-queued", "completed");
		add("merged", "completed");
		status = "done";
		add("status", "completed");
	} else if (currentStatus && currentStatus !== status) {
		add("implementing", "canceled");
		add("canceled", "canceled");
		status = currentStatus;
		add("status", status === "todo" ? "queued" : "completed");
	} else {
		add("implementing", activeOutcome);
	}
	return {
		recordedFrom: events[0]!.at,
		bootstrapped: false,
		events,
		outcomeUpdates: [],
		phaseOutcomes: projectPhases(events),
	};
}

import type { TicketHistory, TicketHistoryEvent } from "@forge/contracts/tickets";

/** Controlled history for mock development and browser state coverage. */
export function historyFixture(ticketId: string, currentStatus?: TicketHistoryEvent["status"]): TicketHistory {
	const events: TicketHistoryEvent[] = [];
	let visitId = 1;
	let status: TicketHistoryEvent["status"] = "backlog";
	const add = (
		type: TicketHistoryEvent["type"],
		outcome: TicketHistoryEvent["outcome"],
		revision?: number,
		reason?: string,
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
			...(revision && { revision }),
			...(reason && { reason }),
		});
	};
	add("status", "completed");
	status = "todo";
	add("status", "completed");
	status = "in-progress";
	add("status", "completed");
	add("planning", "completed");
	add("plan-created", "completed", 1);
	add("awaiting-approval", "completed");
	add("planning", "completed");
	add("plan-adjusted", "completed", 2);
	add("awaiting-approval", "completed");
	add("plan-approved", "completed", 2);
	add("implementing", "failed");
	add("failure", "failed", undefined, "Agent turn failed. Review Chat and retry.");
	add("retry", "completed");
	add("implementing", "canceled");
	add("canceled", "canceled");
	status = "backlog";
	add("status", "completed");
	status = "todo";
	add("status", "completed");
	status = "in-progress";
	add("status", currentStatus === undefined || currentStatus === "in-progress" ? "queued" : "completed");
	add("plan-approved", "completed", 2);
	add(
		"implementing",
		currentStatus === "done" ? "completed" : currentStatus && currentStatus !== status ? "canceled" : "queued",
	);
	if (currentStatus === "done") {
		add("implementing", "completed");
		add("implemented", "completed");
		add("merge-queued", "completed");
		add("merged", "completed");
		status = "done";
		add("status", "completed");
	} else if (currentStatus && currentStatus !== status) {
		add("canceled", "canceled");
		status = currentStatus;
		add("status", status === "todo" ? "queued" : "completed");
	}
	return { recordedFrom: events[0]!.at, bootstrapped: false, events, outcomeUpdates: [] };
}

import type { TicketWorkflow } from "@forge/contracts/tickets";

import { TicketActivityIcon, type TicketActivity } from "./ticket-indicator.tsx";
import { TicketListRow } from "./ticket-table.tsx";

export const TicketSubtasks = ({ workflow }: { workflow: TicketWorkflow }) => {
	const subtasks = workflow.plan?.structured?.subtasks;
	if (!subtasks?.length) return null;
	const completed = Math.min(subtasks.length, workflow.completedSubtaskCount ?? 0);
	const active = workflow.phase === "implementation" && workflow.approvedRevision === workflow.plan?.revision;
	const states: Partial<
		Record<TicketWorkflow["state"], { label: string; activity: TicketActivity; status: string }>
	> = {
		queued: { label: "Queued", activity: "queued", status: "ready" },
		dispatching: { label: "In progress", activity: "working", status: "in-progress" },
		running: { label: "In progress", activity: "working", status: "in-progress" },
		"setup-failed": { label: "Failed", activity: "failed", status: "in-progress" },
		failed: { label: "Failed", activity: "failed", status: "in-progress" },
		uncertain: { label: "Action required", activity: "attention", status: "in-progress" },
	};
	return (
		<fieldset className='ticket-detail-section ticket-subtasks'>
			<legend>Subtasks</legend>
			<table className='backlog-table compact-ticket-table' aria-label='Subtasks'>
				<colgroup>
					<col className='backlog-number-column' />
					<col />
					<col className='backlog-status-column' />
				</colgroup>
				<tbody>
					{subtasks.map((subtask, index) => {
						const current = active && index === completed ? states[workflow.state] : undefined;
						const done = index < completed;
						return (
							<TicketListRow
								key={index}
								leading={index + 1}
								title={subtask.title}
								statusText={done ? "Done" : (current?.label ?? "Pending")}
								statusClassName={`ticket-status-${done ? "done" : (current?.status ?? "backlog")}`}
								indicator={current && <TicketActivityIcon activity={current.activity} />}
							/>
						);
					})}
				</tbody>
			</table>
		</fieldset>
	);
};

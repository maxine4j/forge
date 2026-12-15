import type { TicketSubtaskProgress, TicketWorkflow } from "@forge/contracts/tickets";

import { TicketActivityIcon, type TicketActivity } from "./ticket-indicator.tsx";
import { TicketListRow } from "./ticket-table.tsx";

type SubtaskPresentation = { label: string; activity: TicketActivity; status: string };

/** Shared subtask state labels and activity indicators for the Details view and the home task grid. */
export const subtaskStatePresentation: Partial<Record<TicketWorkflow["state"], SubtaskPresentation>> = {
	queued: { label: "Queued", activity: "queued", status: "ready" },
	dispatching: { label: "In progress", activity: "working", status: "in-progress" },
	running: { label: "In progress", activity: "working", status: "in-progress" },
	"setup-failed": { label: "Failed", activity: "failed", status: "in-progress" },
	failed: { label: "Failed", activity: "failed", status: "in-progress" },
	uncertain: { label: "Action required", activity: "attention", status: "in-progress" },
};

const subtaskRowState = (index: number, completed: number, state?: TicketWorkflow["state"]) => {
	const done = index < completed;
	const current = !done && index === completed && state ? subtaskStatePresentation[state] : undefined;
	return { done, current };
};

const SubtaskRow = ({
	index,
	title,
	completed,
	state,
	leading,
	className,
}: {
	index: number;
	title: string;
	completed: number;
	state?: TicketWorkflow["state"];
	leading: number | string;
	className?: string;
}) => {
	const { done, current } = subtaskRowState(index, completed, state);
	return (
		<TicketListRow
			className={className}
			leading={leading}
			title={title}
			statusText={done ? "Done" : (current?.label ?? "Pending")}
			statusClassName={`ticket-status-${done ? "done" : (current?.status ?? "backlog")}`}
			indicator={current && <TicketActivityIcon activity={current.activity} />}
		/>
	);
};

export const TicketSubtasks = ({ workflow }: { workflow: TicketWorkflow }) => {
	const subtasks = workflow.plan?.structured?.subtasks;
	if (!subtasks?.length) return null;
	const completed = Math.min(subtasks.length, workflow.completedSubtaskCount ?? 0);
	const active = workflow.phase === "implementation" && workflow.approvedRevision === workflow.plan?.revision;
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
					{subtasks.map((subtask, index) => (
						<SubtaskRow
							key={index}
							index={index}
							title={subtask.title}
							completed={completed}
							state={active ? workflow.state : undefined}
							leading={index + 1}
						/>
					))}
				</tbody>
			</table>
		</fieldset>
	);
};

/** Numbered child rows rendered directly beneath a qualifying parent row in the home task grid. */
export const TicketSubtaskChildRows = ({ progress }: { progress: TicketSubtaskProgress }) => {
	const completed = Math.min(progress.titles.length, progress.completedCount);
	return (
		<>
			{progress.titles.map((title, index) => (
				<SubtaskRow
					key={index}
					index={index}
					title={`${index + 1}. ${title}`}
					completed={completed}
					state={progress.currentState}
					leading=''
					className='ticket-subtask-row'
				/>
			))}
		</>
	);
};

import type { EpicSummary, Ticket } from "@forge/contracts/tickets";
import { Fragment, type ReactNode } from "react";

import { compareBacklogTickets } from "./backlog-sort.ts";
import { TicketIndicator } from "./ticket-indicator.tsx";
import { ticketLabels } from "./ticket-labels.ts";

export const EpicProgress = ({ done, total }: Pick<EpicSummary, "done" | "total">) => {
	const label = `${done} / ${total} done`;
	return (
		<span
			className='epic-progress'
			role='progressbar'
			aria-label={label}
			aria-valuemin={0}
			aria-valuemax={total || 1}
			aria-valuenow={done}
			aria-valuetext={label}
			title={label}
		>
			<svg className='epic-progress-ring' viewBox='0 0 20 20' aria-hidden='true'>
				<circle className='epic-progress-track' cx='10' cy='10' r='8' />
				<circle
					className='epic-progress-completion'
					cx='10'
					cy='10'
					r='8'
					pathLength='100'
					strokeDasharray={`${total ? (done / total) * 100 : 0} 100`}
				/>
			</svg>
			<progress value={done} max={total || 1} aria-hidden='true' />
			<span aria-hidden='true'>{label}</span>
		</span>
	);
};

export const TicketListRow = ({
	className,
	leading,
	title,
	indicator,
	statusText,
	statusClassName,
	needsAttention,
}: {
	className?: string;
	leading: ReactNode;
	title: string;
	indicator?: ReactNode;
	statusText: string;
	statusClassName: string;
	needsAttention?: boolean;
}) => (
	<tr className={[needsAttention ? "needs-attention" : "", className].filter(Boolean).join(" ")}>
		<td>{leading}</td>
		<td className='backlog-title'>
			<div className='backlog-title-content'>
				<span className='backlog-title-text' title={title}>
					{title}
				</span>
				{indicator}
			</div>
		</td>
		<td>
			<span className={`backlog-status ${statusClassName}`} title={statusText}>
				{statusText}
			</span>
		</td>
	</tr>
);

export const TicketTable = ({
	tickets,
	labelId,
	id,
	hidden,
	busy,
	open,
	emptyMessage,
	className,
	order = "backlog",
	subtaskChildren,
}: {
	tickets: Ticket[];
	labelId: string;
	id?: string;
	hidden?: boolean;
	busy: boolean;
	open: (ticket: Ticket) => void;
	emptyMessage?: string;
	className?: string;
	/** Render rows in the given order instead of the default backlog sorting. */
	order?: "backlog" | "input";
	/** Extra rows rendered directly beneath each parent row, such as saved-plan subtasks. */
	subtaskChildren?: (ticket: Ticket) => ReactNode;
}) => (
	<table
		className={`backlog-table${className ? ` ${className}` : ""}`}
		id={id}
		aria-labelledby={labelId}
		hidden={hidden}
	>
		<colgroup>
			<col className='backlog-key-column' />
			<col />
			<col className='backlog-status-column' />
		</colgroup>
		<tbody>
			{(order === "input" ? tickets : tickets.toSorted(compareBacklogTickets)).flatMap((ticket) => {
				const row = (
					<TicketListRow
						key={ticket.id}
						needsAttention={ticket.needsAttention}
						title={ticket.title}
						indicator={<TicketIndicator ticket={ticket} />}
						statusText={ticket.archivedAt ? "Archived" : ticketLabels[ticket.status]}
						statusClassName={`ticket-status-${ticket.archivedAt ? "archived" : ticket.status}`}
						leading={
							<button
								className='backlog-open'
								disabled={busy}
								aria-label={`${ticket.id} ${ticket.title}`}
								title={ticket.title}
								onClick={() => open(ticket)}
							>
								<span
									className={`ticket-type ${ticket.status === "done" ? "ticket-complete" : ""}`}
									aria-hidden='true'
								>
									✓
								</span>
								{ticket.id}
							</button>
						}
					/>
				);
				const children = subtaskChildren?.(ticket);
				return children ? [row, <Fragment key={`${ticket.id}-subtasks`}>{children}</Fragment>] : [row];
			})}
			{!tickets.length && emptyMessage && (
				<tr>
					<td colSpan={3}>{emptyMessage}</td>
				</tr>
			)}
		</tbody>
	</table>
);

import type { TaskViewProps } from "./task-board.tsx";
import { compareTicketPriority } from "./ticket-labels.ts";
import { TicketTable } from "./ticket-table.tsx";
import { useRecentDoneTickets } from "./use-recent-done-tickets.ts";

const overviewDoneLimit = 10;

const ActiveTaskRegion = ({
	title,
	titleId,
	tickets,
	order,
	emptyMessage,
	busy,
	loading,
	error,
	open,
}: TaskViewProps & {
	title: string;
	titleId: string;
	order: "backlog" | "input";
	emptyMessage: string;
}) => (
	<section className='backlog-section active-task-region' aria-labelledby={titleId}>
		<div className='backlog-section-header'>
			<h3 id={titleId}>{title}</h3>
		</div>
		{tickets.length > 0 && (
			<TicketTable labelId={titleId} order={order} tickets={tickets} busy={busy} open={open} />
		)}
		{!loading && !error && !tickets.length && <p className='kanban-empty'>{emptyMessage}</p>}
	</section>
);

export const ActiveTasks = ({ tickets, busy, loading, error, open }: TaskViewProps) => {
	const active = tickets.filter((ticket) => !ticket.archivedAt);
	const done = useRecentDoneTickets(active).slice(0, overviewDoneLimit);
	return (
		<div className='task-backlog active-tasks'>
			<div
				className='backlog-scroll'
				role='region'
				aria-label='Active tasks'
				tabIndex={0}
				aria-busy={busy || loading}
			>
				<ActiveTaskRegion
					title='In progress'
					titleId='active-tasks-in-progress'
					tickets={active.filter((ticket) => ticket.status === "in-progress")}
					order='backlog'
					emptyMessage='No tickets in progress.'
					busy={busy}
					loading={loading}
					error={error}
					open={open}
				/>
				<ActiveTaskRegion
					title='Ready for development'
					titleId='active-tasks-ready'
					tickets={active.filter((ticket) => ticket.status === "todo").sort(compareTicketPriority)}
					order='input'
					emptyMessage='No tickets ready for development.'
					busy={busy}
					loading={loading}
					error={error}
					open={open}
				/>
				<ActiveTaskRegion
					title='Done'
					titleId='active-tasks-done'
					tickets={done}
					order='input'
					emptyMessage='No tickets completed in the past 7 days.'
					busy={busy}
					loading={loading}
					error={error}
					open={open}
				/>
			</div>
		</div>
	);
};

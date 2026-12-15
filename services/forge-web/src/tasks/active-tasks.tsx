import type { EpicSummary, Ticket } from "@forge/contracts/tickets";

import { compareBacklogTickets } from "./backlog-sort.ts";
import { EpicIcon } from "./epic-icon.tsx";
import type { TaskViewProps } from "./task-board.tsx";
import { TicketSubtaskChildRows } from "./ticket-subtasks.tsx";
import { EpicProgress, TicketTable } from "./ticket-table.tsx";

export interface ActiveTaskGroup {
	epic?: EpicSummary;
	tickets: Ticket[];
}

const availableEpics = (epics: EpicSummary[]) =>
	new Map(epics.filter((epic) => !epic.archivedAt).map((epic) => [epic.id, epic]));

/** In progress tickets grouped by epic, ordered by the backlog comparator within groups and by each group's first ticket. */
export const groupInProgressByEpic = (tickets: Ticket[], epics: EpicSummary[]): ActiveTaskGroup[] => {
	const epicsById = availableEpics(epics);
	const groups = new Map<string | null, Ticket[]>();
	for (const ticket of tickets) {
		if (ticket.archivedAt || ticket.status !== "in-progress") continue;
		const key = ticket.epicId && epicsById.has(ticket.epicId) ? ticket.epicId : null;
		const rows = groups.get(key);
		if (rows) rows.push(ticket);
		else groups.set(key, [ticket]);
	}
	return [...groups.entries()]
		.map(([key, rows]) => ({
			epic: key ? epicsById.get(key) : undefined,
			tickets: rows.toSorted(compareBacklogTickets),
		}))
		.sort((a, b) => compareBacklogTickets(a.tickets[0]!, b.tickets[0]!));
};

/** Ready tickets in collection order, grouped into sections by consecutive runs of the same epic. */
export const groupReadyRuns = (tickets: Ticket[], epics: EpicSummary[]): ActiveTaskGroup[] => {
	const epicsById = availableEpics(epics);
	const groups: ActiveTaskGroup[] = [];
	for (const ticket of tickets) {
		if (ticket.archivedAt || ticket.status !== "todo") continue;
		const epic = ticket.epicId ? epicsById.get(ticket.epicId) : undefined;
		const last = groups.at(-1);
		if (last && last.epic?.id === epic?.id) last.tickets.push(ticket);
		else groups.push({ epic, tickets: [ticket] });
	}
	return groups;
};

const ActiveTaskRegion = ({
	title,
	titleId,
	groups,
	order,
	emptyMessage,
	busy,
	loading,
	error,
	open,
	openEpic,
}: {
	title: string;
	titleId: string;
	groups: ActiveTaskGroup[];
	order: "backlog" | "input";
	emptyMessage: string;
	busy: boolean;
	loading: boolean;
	error: string;
	open: (ticket: Ticket) => void;
	openEpic: (id: string) => void;
}) => (
	<section className='backlog-section active-task-region' aria-labelledby={titleId}>
		<div className='backlog-section-header'>
			<h3 id={titleId}>{title}</h3>
		</div>
		{groups.map((group, index) => {
			const epic = group.epic;
			return (
				<div className='active-task-group' key={`${epic?.id ?? "no-epic"}-${index}`}>
					<div className='backlog-section-header active-task-group-header'>
						<h3 id={`${titleId}-group-${index}`}>
							{epic ? (
								<button
									className='backlog-epic-link'
									title={epic.title}
									onClick={() => openEpic(epic.id)}
								>
									<EpicIcon />
									<span>
										<span className='backlog-epic-key'>{epic.id}</span>
										{" · "}
										{epic.title}
									</span>
								</button>
							) : (
								"No epic"
							)}
						</h3>
						{epic && <EpicProgress done={epic.done} total={epic.total} />}
					</div>
					<TicketTable
						labelId={`${titleId}-group-${index}`}
						order={order}
						subtaskChildren={(ticket) =>
							ticket.subtaskProgress?.titles.length ? (
								<TicketSubtaskChildRows progress={ticket.subtaskProgress} />
							) : undefined
						}
						tickets={group.tickets}
						busy={busy}
						open={open}
					/>
				</div>
			);
		})}
		{!loading && !error && !groups.length && <p className='kanban-empty'>{emptyMessage}</p>}
	</section>
);

export const ActiveTasks = ({
	tickets,
	epics,
	busy,
	loading,
	error,
	open,
	openEpic,
}: TaskViewProps & { epics: EpicSummary[]; openEpic: (id: string) => void }) => {
	const inProgress = groupInProgressByEpic(tickets, epics);
	const ready = groupReadyRuns(tickets, epics);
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
					groups={inProgress}
					order='backlog'
					emptyMessage='No tickets in progress.'
					busy={busy}
					loading={loading}
					error={error}
					open={open}
					openEpic={openEpic}
				/>
				<ActiveTaskRegion
					title='Ready for development'
					titleId='active-tasks-ready'
					groups={ready}
					order='input'
					emptyMessage='No tickets ready for development.'
					busy={busy}
					loading={loading}
					error={error}
					open={open}
					openEpic={openEpic}
				/>
			</div>
		</div>
	);
};

import type { EpicSummary } from "@forge/contracts/tickets";

import { DropdownSurface } from "../dropdown.tsx";
import { InterfaceIcon } from "../navigation/interface-icon.tsx";
import type { BacklogFilters } from "./backlog-filters.ts";
import { EpicIcon } from "./epic-icon.tsx";
import type { TaskViewProps } from "./task-board.tsx";
import { EpicProgress, TicketTable } from "./ticket-table.tsx";
export const BacklogFilterControl = ({
	filters,
	changeFilter,
}: {
	filters: BacklogFilters;
	changeFilter: (key: keyof BacklogFilters, checked: boolean) => void;
}) => (
	<DropdownSurface
		label='Filters'
		size='toolbar'
		className='backlog-filters'
		trigger={
			<>
				<InterfaceIcon name='filters' />
				Filters
			</>
		}
	>
		{() => (
			<>
				<label className='dropdown-option'>
					<input
						type='checkbox'
						checked={filters.showDone}
						onChange={(event) => changeFilter("showDone", event.target.checked)}
					/>
					Show done
				</label>
				<label className='dropdown-option'>
					<input
						type='checkbox'
						checked={filters.showArchived}
						onChange={(event) => changeFilter("showArchived", event.target.checked)}
					/>
					Show archived
				</label>
			</>
		)}
	</DropdownSurface>
);

export const TaskBacklog = ({
	tickets,
	busy,
	loading,
	error,
	open,
	epics,
	collapsed,
	toggleEpic,
	openEpic,
	createInEpic,
	createUnassigned,
}: TaskViewProps & {
	epics: EpicSummary[];
	collapsed: string[];
	toggleEpic: (id: string) => void;
	openEpic: (id: string) => void;
	createInEpic: (id: string) => void;
	createUnassigned: () => void;
}) => {
	return (
		<div className='task-backlog'>
			<div
				className='backlog-scroll'
				role='region'
				aria-label='Visible tickets'
				tabIndex={0}
				aria-busy={busy || loading}
			>
				{[undefined, ...epics].map((epic) => {
					const rows = tickets.filter((ticket) => (ticket.epicId ?? undefined) === epic?.id);
					const expanded = !epic || !collapsed.includes(epic.id);
					const titleId = `backlog-title-${epic?.id ?? "no-epic"}`;
					const childrenId = `children-${epic?.id ?? "no-epic"}`;
					return (
						<section key={titleId} className='backlog-section' aria-labelledby={titleId}>
							<div className='backlog-section-header'>
								{epic && (
									<button
										className='backlog-epic-toggle'
										aria-expanded={expanded}
										aria-controls={childrenId}
										aria-label={`${expanded ? "Collapse" : "Expand"} ${epic.id}`}
										onClick={() => toggleEpic(epic.id)}
									>
										<span className='ticket-chevron' aria-hidden='true' />
									</button>
								)}
								<h3 id={titleId}>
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
								{(!epic || !epic.archivedAt) && (
									<button
										className='backlog-epic-create'
										disabled={busy}
										onClick={epic ? () => createInEpic(epic.id) : createUnassigned}
									>
										<span aria-hidden='true'>+</span> Create ticket
									</button>
								)}
							</div>
							<TicketTable
								id={childrenId}
								labelId={titleId}
								hidden={!expanded}
								tickets={rows}
								busy={busy}
								open={open}
								emptyMessage={epic ? "No visible tickets in this epic." : undefined}
							/>
						</section>
					);
				})}
				{!loading && !error && !tickets.length && (
					<p className='kanban-empty'>
						No visible tickets. Change filters or create a ticket to get started.
					</p>
				)}
			</div>
		</div>
	);
};

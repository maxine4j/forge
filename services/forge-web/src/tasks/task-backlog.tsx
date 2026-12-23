import type { EpicSummary, Ticket } from "@forge/contracts/tickets";
import type { ReactNode } from "react";

import { MultiSelect } from "../dropdown.tsx";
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
	<MultiSelect
		label='Filters'
		size='toolbar'
		className='backlog-filters'
		trigger={
			<>
				<InterfaceIcon name='filters' />
				Filters
			</>
		}
		options={[
			{ value: "showDone", label: "Show done" },
			{ value: "showArchived", label: "Show archived" },
		]}
		value={Object.keys(filters).filter((key) => filters[key as keyof BacklogFilters])}
		onChange={(key, checked) => changeFilter(key as keyof BacklogFilters, checked)}
	/>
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
	footer,
}: TaskViewProps & {
	epics: EpicSummary[];
	collapsed: string[];
	toggleEpic: (id: string) => void;
	openEpic: (id: string) => void;
	createInEpic: (id: string) => void;
	createUnassigned: () => void;
	footer?: ReactNode;
}) => {
	const grouped = new Map<string | undefined, Ticket[]>();
	for (const ticket of tickets) {
		const key = ticket.epicId ?? undefined;
		const bucket = grouped.get(key);
		if (bucket) bucket.push(ticket);
		else grouped.set(key, [ticket]);
	}
	const collapsedIds = new Set(collapsed);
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
					const rows = grouped.get(epic?.id) ?? [];
					const expanded = !epic || !collapsedIds.has(epic.id);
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
				{footer}
			</div>
		</div>
	);
};

import type { Ticket } from "@forge/contracts/tickets";
import { useId, useMemo, useState } from "react";

import { DropdownSurface } from "../dropdown.tsx";
import { ticketLabels } from "./ticket-labels.ts";

const MAX_CANDIDATES = 50;

const selectable = (ticket: Ticket, projectId: string | null, excludeId?: string) =>
	projectId !== null
	&& ticket.projectId === projectId
	&& ticket.id !== excludeId
	&& ticket.status !== "done"
	&& !ticket.archivedAt;

export const dependencyRowLabel = (ticket: Ticket | undefined, id: string) =>
	ticket ? `${ticket.id} · ${ticket.title} · ${ticketLabels[ticket.status]}` : `${id} · Unavailable`;

const useDependencyLookup = (tickets: Ticket[]) =>
	useMemo(() => new Map(tickets.map((ticket) => [ticket.id, ticket])), [tickets]);

export const TicketDependenciesField = ({
	tickets,
	value,
	change,
	projectId,
	excludeId,
	disabled,
}: {
	tickets: Ticket[];
	value: string[];
	change: (value: string[]) => void;
	projectId: string | null;
	excludeId?: string;
	disabled?: boolean;
}) => {
	const [query, setQuery] = useState("");
	const byId = useDependencyLookup(tickets);
	const needle = query.trim().toLowerCase();
	const matches = useMemo(
		() =>
			tickets.filter(
				(ticket) =>
					selectable(ticket, projectId, excludeId)
					&& (!needle
						|| ticket.id.toLowerCase().includes(needle)
						|| ticket.title.toLowerCase().includes(needle)),
			),
		[tickets, projectId, excludeId, needle],
	);
	const visible = matches.slice(0, MAX_CANDIDATES);
	const unavailable = value.filter((id) => {
		const ticket = byId.get(id);
		return !ticket || !selectable(ticket, projectId, excludeId);
	});
	const toggle = (id: string, checked: boolean) =>
		change(checked ? [...value, id] : value.filter((item) => item !== id));
	return (
		<fieldset className='ticket-detail-section ticket-dependencies-field'>
			<legend>Dependencies</legend>
			<DropdownSurface
				label='Dependencies'
				popupLabel='Select dependencies'
				className='ticket-dependencies-trigger'
				disabled={disabled || !projectId}
				dismissWhenDisabled={false}
				onOpen={() => setQuery("")}
				trigger={
					<span
						className='ticket-dependency-values'
						title={value.map((id) => dependencyRowLabel(byId.get(id), id)).join("\n")}
					>
						{value.length ? (
							value.map((id) => <span key={id}>{id}</span>)
						) : (
							<span className='ticket-dependency-placeholder'>Select dependencies</span>
						)}
					</span>
				}
			>
				{() => (
					<>
						<input
							className='ticket-dependency-search'
							type='search'
							aria-label='Search dependencies'
							value={query}
							placeholder='Search by ticket ID or title'
							onChange={(event) => setQuery(event.target.value)}
						/>
						<div className='ticket-dependency-candidates' role='group' aria-label='Matching tickets'>
							{visible.map((ticket) => (
								<label key={ticket.id} className='dropdown-option ticket-dependency-option'>
									<input
										type='checkbox'
										checked={value.includes(ticket.id)}
										disabled={disabled}
										onChange={(event) => toggle(ticket.id, event.target.checked)}
									/>
									<span className='dropdown-label'>{dependencyRowLabel(ticket, ticket.id)}</span>
								</label>
							))}
							{visible.length === 0 && <p role='status'>No matching tickets.</p>}
							{matches.length > visible.length && (
								<p role='status'>
									Showing {visible.length} of {matches.length} matching tickets. Refine the search to
									find more.
								</p>
							)}
						</div>
						{unavailable.length > 0 && (
							<div role='group' aria-label='Existing dependencies unavailable for selection'>
								{unavailable.map((id) => (
									<button
										key={id}
										type='button'
										className='ticket-picker-clear'
										disabled={disabled}
										onClick={() => toggle(id, false)}
									>
										Remove {dependencyRowLabel(byId.get(id), id)}
									</button>
								))}
							</div>
						)}
					</>
				)}
			</DropdownSurface>
		</fieldset>
	);
};

export const TicketDependencyList = ({ tickets, ids }: { tickets: Ticket[]; ids: string[] }) => {
	const byId = useDependencyLookup(tickets);
	const fieldId = useId();
	return (
		<fieldset className='ticket-detail-section ticket-dependencies-field'>
			<legend id={`${fieldId}-legend`}>Dependencies</legend>
			<div className='ticket-dependency-selected' role='group' aria-labelledby={`${fieldId}-legend`}>
				{ids.length === 0 && <p role='status'>No dependencies.</p>}
				{ids.map((id) => {
					const ticket = byId.get(id);
					return (
						<div key={id} className='ticket-dependency-selection'>
							<span>{dependencyRowLabel(ticket, id)}</span>
							{ticket?.archivedAt && <span className='ticket-dependency-archived'>Archived</span>}
						</div>
					);
				})}
			</div>
		</fieldset>
	);
};

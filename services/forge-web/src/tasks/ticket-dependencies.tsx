import type { Ticket } from "@forge/contracts/tickets";
import { useId, useMemo, useState } from "react";

import { ticketLabels } from "./ticket-labels.ts";

const MAX_CANDIDATES = 50;

/** Newly selectable dependencies exclude the current ticket and archived unfinished tickets. */
const selectable = (ticket: Ticket, excludeId?: string) =>
	ticket.id !== excludeId && (!ticket.archivedAt || ticket.status === "done");

export const dependencyRowLabel = (ticket: Ticket | undefined, id: string) =>
	ticket ? `${ticket.id} · ${ticket.title} · ${ticketLabels[ticket.status]}` : `${id} · Unavailable`;

export const useDependencyLookup = (tickets: Ticket[]) =>
	useMemo(() => new Map(tickets.map((ticket) => [ticket.id, ticket])), [tickets]);

export const TicketDependenciesField = ({
	tickets,
	value,
	change,
	excludeId,
	disabled,
}: {
	tickets: Ticket[];
	value: string[];
	change: (value: string[]) => void;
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
					selectable(ticket, excludeId)
					&& (!needle
						|| ticket.id.toLowerCase().includes(needle)
						|| ticket.title.toLowerCase().includes(needle)),
			),
		[tickets, excludeId, needle],
	);
	const visible = matches.slice(0, MAX_CANDIDATES);
	const toggle = (id: string, checked: boolean) =>
		change(checked ? [...value.filter((item) => item !== id), id] : value.filter((item) => item !== id));
	return (
		<fieldset className='ticket-detail-section ticket-dependencies-field'>
			<legend>Dependencies</legend>
			<label className='ticket-dependency-search'>
				Search dependencies
				<input
					type='search'
					value={query}
					disabled={disabled}
					placeholder='Search by ticket ID or title'
					onChange={(event) => setQuery(event.target.value)}
				/>
			</label>
			<div className='ticket-dependency-candidates' role='group' aria-label='Matching tickets'>
				{visible.map((ticket) => (
					<label key={ticket.id} className='ticket-dependency-option'>
						<input
							type='checkbox'
							checked={value.includes(ticket.id)}
							disabled={disabled}
							onChange={(event) => toggle(ticket.id, event.target.checked)}
						/>
						<span>{dependencyRowLabel(ticket, ticket.id)}</span>
					</label>
				))}
				{visible.length === 0 && <p role='status'>No matching tickets.</p>}
				{matches.length > visible.length && (
					<p role='status'>
						Showing {visible.length} of {matches.length} matching tickets. Refine the search to find more.
					</p>
				)}
			</div>
			<div className='ticket-dependency-selected' role='group' aria-label='Selected dependencies'>
				{value.length === 0 && <p role='status'>No dependencies selected.</p>}
				{value.map((id) => (
					<div key={id} className='ticket-dependency-selection'>
						<span>{dependencyRowLabel(byId.get(id), id)}</span>
						<button
							type='button'
							aria-label={`Remove ${id} dependency`}
							disabled={disabled}
							onClick={() => toggle(id, false)}
						>
							Remove
						</button>
					</div>
				))}
			</div>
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

import { ticketHistorySchema, type TicketHistoryEvent, type TicketHistory } from "@forge/contracts/tickets";
import { useEffect, useRef, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { useToast } from "../toasts/toasts.tsx";

const labels: Record<TicketHistoryEvent["type"], string> = {
	status: "Status",
	planning: "Planning",
	"plan-created": "Plan created",
	"plan-adjusted": "Plan adjusted",
	"awaiting-approval": "Awaiting plan approval",
	"plan-approved": "Plan approved",
	implementing: "Implementing",
	implemented: "Implemented",
	"merge-queued": "Queued to merge",
	rebasing: "Rebasing",
	merged: "Merged",
	retry: "Retry queued",
	"action-required": "Action required in Chat",
	resumed: "Work resumed",
	failure: "Failed",
	canceled: "Canceled",
	cleanup: "Cleanup",
	recovery: "Reconcile execution in Chat",
};
const statuses = { backlog: "Backlog", todo: "Ready for development", "in-progress": "In progress", done: "Done" };
const outcomes = {
	completed: "Completed",
	working: "Actively working",
	failed: "Failed",
	"action-required": "Action required",
	queued: "Queued",
	canceled: "Canceled",
};

const HistoryNode = ({ event }: { event: TicketHistoryEvent }) => (
	<div className={`history-entry history-${event.outcome}`}>
		<span className='history-node' aria-label={outcomes[event.outcome]}>
			<svg viewBox='0 0 24 24' aria-hidden='true'>
				{event.outcome === "completed" ? (
					<path d='m5 12 4 4L19 6' />
				) : event.outcome === "working" ? (
					<path className='history-spinner' d='M12 3a9 9 0 1 1-9 9' />
				) : event.outcome === "failed" ? (
					<path d='M12 5v9m0 3v1' />
				) : event.outcome === "action-required" ? (
					<circle cx='12' cy='12' r='5' fill='currentColor' />
				) : event.outcome === "queued" ? (
					<>
						<circle cx='12' cy='12' r='9' />
						<path d='M12 6v6l4 2' />
					</>
				) : (
					<path d='M6 6h12v12H6z' />
				)}
			</svg>
		</span>
		<div>
			{event.type === "status" ? (
				<h3>{statuses[event.status]}</h3>
			) : (
				<strong>
					{labels[event.type]}
					{event.revision ? ` · Revision ${event.revision}` : ""}
				</strong>
			)}
			<span className='history-state'>{outcomes[event.outcome]}</span>
			<time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time>
			{event.reason && <p>{event.reason}</p>}
		</div>
	</div>
);

export const TicketHistoryTimeline = ({
	api,
	ticketId,
	selected,
}: {
	api: IWorkspaceApi;
	ticketId: string;
	selected: boolean;
}) => {
	const [data, setData] = useState<TicketHistory>();
	const [events, setEvents] = useState<TicketHistoryEvent[]>([]);
	const [error, setError] = useState(false);
	const { notify } = useToast();
	const [retry, setRetry] = useState(0);
	const [loadingMore, setLoadingMore] = useState(false);
	const cursor = useRef(0);
	const busy = useRef(false);
	const [page, setPage] = useState(0);
	useEffect(() => {
		if (!selected) return;
		let active = true;
		let timer: ReturnType<typeof setTimeout>;
		const load = async () => {
			if (busy.current) {
				timer = setTimeout(() => void load(), 1000);
				return;
			}
			busy.current = true;
			try {
				const result = await api.read(
					`tickets/${ticketId}/history?after=${cursor.current}`,
					ticketHistorySchema,
				);
				if (!active) return;
				setData(result);
				setError(false);
				setEvents((old) => {
					const rows = new Map(old.map((event) => [event.id, event]));
					for (const { id, outcome } of result.outcomeUpdates) {
						const event = rows.get(id);
						if (event && event.outcome !== outcome) rows.set(id, { ...event, outcome });
					}
					for (const event of result.events) rows.set(event.id, event);
					return [...rows.values()];
				});
				// Stop at page boundaries until the reader explicitly loads more.
				if (!result.nextCursor) cursor.current = result.events.at(-1)?.id ?? cursor.current;
			} catch {
				if (active) {
					setError(true);
					notify("History is unavailable.");
				}
			} finally {
				busy.current = false;
				if (active) {
					setLoadingMore(false);
					timer = setTimeout(() => void load(), 1000);
				}
			}
		};
		void load();
		return () => {
			active = false;
			clearTimeout(timer);
		};
	}, [api, ticketId, selected, retry, page, notify]);
	return (
		<div className='ticket-history'>
			{!data && !error && <p role='status'>Loading history…</p>}
			{error && (
				<div>
					<button onClick={() => setRetry((value) => value + 1)}>Retry</button>
				</div>
			)}
			{data && (
				<>
					<p className='history-recorded'>
						History recorded from {new Date(data.recordedFrom).toLocaleString()}
						{data.bootstrapped ? ". Earlier transitions are unknown." : "."}
					</p>
					{events.length === 0 && <p>No history recorded.</p>}
					<ol className='history-timeline' aria-label='Ticket history'>
						{events.map((event) => (
							<li
								key={event.id}
								className={event.type === "status" ? "history-visit" : "history-milestone"}
							>
								<HistoryNode event={event} />
							</li>
						))}
					</ol>
					{data.nextCursor && (
						<button
							disabled={loadingMore}
							onClick={() => {
								cursor.current = data.nextCursor!;
								setLoadingMore(true);
								setPage((value) => value + 1);
							}}
						>
							Load more history
						</button>
					)}
				</>
			)}
		</div>
	);
};

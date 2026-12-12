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
	"plan-approved": "Plan accepted",
	implementing: "Implementing",
	implemented: "Implemented",
	"merge-queued": "Queued to merge",
	rebasing: "Rebasing",
	merged: "Merged",
	retry: "Retry queued",
	"action-required": "Action required in Chat",
	resumed: "Work resumed",
	failure: "Failed",
	canceled: "Stopped",
	cleanup: "Cleanup",
	recovery: "Reconcile execution in Chat",
	"ticket-created": "Ticket created",
	"workflow-selected": "Workflow selected",
	"agent-assigned": "Agent assigned",
	"description-updated": "Description updated",
	"title-updated": "Title updated",
	"model-provider-assigned": "Model provider assigned",
	"worktree-created": "Worktree created",
	"worktree-cleaned-up": "Worktree cleaned up",
	"revising-plan": "Revising plan",
	"implementing-subtask": "Implementing subtask",
	"handed-off": "Handed off",
};
const statuses = { backlog: "Backlog", todo: "Ready for development", "in-progress": "In progress", done: "Done" };
const outcomes = {
	completed: "Completed",
	working: "Actively working",
	failed: "Failed",
	"action-required": "Action required",
	queued: "Queued",
	canceled: "Stopped",
};
type Outcome = TicketHistoryEvent["outcome"];
/** Working, failed, queued and action-required phases open; completed and stopped phases start collapsed. */
const opensByDefault = (outcome: Outcome): boolean =>
	["working", "failed", "queued", "action-required"].includes(outcome);

const OutcomeNode = ({ outcome }: { outcome: Outcome }) => (
	<span className='history-node' aria-label={outcomes[outcome]}>
		<svg viewBox='0 0 24 24' aria-hidden='true'>
			{outcome === "completed" ? (
				<path d='m5 12 4 4L19 6' />
			) : outcome === "working" ? (
				<path className='history-spinner' d='M12 3a9 9 0 1 1-9 9' />
			) : outcome === "failed" ? (
				<path d='M12 5v9m0 3v1' />
			) : outcome === "action-required" ? (
				<circle cx='12' cy='12' r='5' fill='currentColor' />
			) : outcome === "queued" ? (
				<>
					<circle cx='12' cy='12' r='9' />
					<path d='M12 6v6l4 2' />
				</>
			) : (
				<path d='M6 6h12v12H6z' />
			)}
		</svg>
	</span>
);

const HistoryNode = ({ event }: { event: TicketHistoryEvent }) => (
	<div className={`history-entry history-${event.outcome}`}>
		<OutcomeNode outcome={event.outcome} />
		<div>
			<strong>
				{labels[event.type]}
				{event.subtaskNumber ? ` · Subtask ${event.subtaskNumber}` : ""}
				{event.revision ? ` · Revision ${event.revision}` : ""}
			</strong>
			<span className='history-state'>{outcomes[event.outcome]}</span>
			<time dateTime={event.at}>{new Date(event.at).toLocaleString()}</time>
			{event.reason && <p>{event.reason}</p>}
		</div>
	</div>
);

interface PhaseGroup {
	key: string;
	label: string;
	outcome: Outcome;
	events: TicketHistoryEvent[];
}

/** Merges cursor polling into the merged log, applying outcome updates in place before append-only rows. */
const mergeEvents = (old: TicketHistoryEvent[], result: TicketHistory): TicketHistoryEvent[] => {
	const rows = new Map(old.map((event) => [event.id, event]));
	for (const { id, outcome } of result.outcomeUpdates) {
		const event = rows.get(id);
		if (event && event.outcome !== outcome) rows.set(id, { ...event, outcome });
	}
	for (const event of result.events) rows.set(event.id, event);
	return [...rows.values()];
};

/** Groups the merged log into top-level phases keyed by the projected phaseId, falling back to contiguous visit runs for older responses. */
const projectGroups = (events: TicketHistoryEvent[], phaseOutcomes?: Record<string, Outcome>): PhaseGroup[] => {
	const groups: PhaseGroup[] = [];
	const index = new Map<string, PhaseGroup>();
	let run = 0;
	let visit: number | undefined;
	for (const event of events) {
		let key: string;
		if (event.phaseId !== undefined) key = `phase:${event.phaseId}`;
		else {
			if (event.visitId !== visit) {
				run++;
				visit = event.visitId;
			}
			key = `visit:${run}`;
		}
		let group = index.get(key);
		if (!group) {
			group = { key, label: "", outcome: "completed", events: [] };
			index.set(key, group);
			groups.push(group);
		}
		group.events.push(event);
	}
	for (const group of groups) {
		const first = group.events[0]!;
		group.label = statuses[first.status];
		const recorded = first.phaseId !== undefined ? phaseOutcomes?.[String(first.phaseId)] : undefined;
		group.outcome = recorded ?? group.events.at(-1)!.outcome;
	}
	return groups;
};

/** Records each phase outcome and flags the groups that newly became working or failed. */
const reopenActive = (groups: PhaseGroup[], seen: Map<string, Outcome>): Record<string, boolean> | undefined => {
	let reopened: Record<string, boolean> | undefined;
	for (const group of groups) {
		const previous = seen.get(group.key);
		seen.set(group.key, group.outcome);
		if (previous !== group.outcome && (group.outcome === "working" || group.outcome === "failed"))
			(reopened ??= {})[group.key] = true;
	}
	return reopened;
};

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
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const cursor = useRef(0);
	const busy = useRef(false);
	const [page, setPage] = useState(0);
	const groups = projectGroups(events, data?.phaseOutcomes);
	const merged = useRef<TicketHistoryEvent[]>([]);
	const seen = useRef(new Map<string, Outcome>());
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
				merged.current = mergeEvents(merged.current, result);
				setEvents(merged.current);
				// A phase that newly becomes working or failed opens automatically; reader choices survive ordinary polls.
				const reopened = reopenActive(projectGroups(merged.current, result.phaseOutcomes), seen.current);
				if (reopened) setExpanded((old) => ({ ...old, ...reopened }));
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
					{events.length === 0 && <p>No history recorded.</p>}
					<ol className='history-timeline' aria-label='Ticket history'>
						{groups.map((group) => {
							const open = expanded[group.key] ?? opensByDefault(group.outcome);
							const children = group.events.filter((event) => event.type !== "status");
							return (
								<li key={group.key} className={`history-phase history-${group.outcome}`}>
									<button
										type='button'
										className='history-phase-toggle'
										aria-expanded={open}
										onClick={() => setExpanded((old) => ({ ...old, [group.key]: !open }))}
									>
										<OutcomeNode outcome={group.outcome} />
										<strong>{group.label}</strong>
										<span className='history-state'>{outcomes[group.outcome]}</span>
										<svg className='history-chevron' viewBox='0 0 24 24' aria-hidden='true'>
											<path d='m6 9 6 6 6-6' />
										</svg>
									</button>
									{open && (
										<ol className='history-events'>
											{children.length === 0 && (
												<li className='history-empty'>No recorded activity.</li>
											)}
											{children.map((event) => (
												<li key={event.id}>
													<HistoryNode event={event} />
												</li>
											))}
										</ol>
									)}
								</li>
							);
						})}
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

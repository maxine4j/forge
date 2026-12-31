import type { Project } from "@forge/contracts";
import {
	ticketStatuses,
	ticketMoveTargets,
	type Ticket,
	type TicketStatus,
	type MoveTicket,
} from "@forge/contracts/tickets";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";

import { EpicIcon } from "./epic-icon.tsx";
import { ticketLabels as labels } from "./ticket-details.tsx";
import { TicketIndicator } from "./ticket-indicator.tsx";
import { compareTicketPriority, ticketPriorityLabels } from "./ticket-labels.ts";
import { TicketPriorityIcon } from "./ticket-priority.tsx";
import { useRecentDoneTickets } from "./use-recent-done-tickets.ts";
type Drop = MoveTicket;
type Drag = { ticket: Ticket; x: number; y: number; drop?: Drop };
export type TaskViewProps = {
	tickets: Ticket[];
	busy: boolean;
	loading: boolean;
	error: string;
	open: (ticket: Ticket) => void;
};

const TicketCardKey = ({ ticket }: { ticket: Ticket }) => {
	const { epicId, id, status } = ticket;
	const available = useRef<HTMLSpanElement>(null);
	const full = useRef<HTMLSpanElement>(null);
	const [compact, setCompact] = useState(false);
	useLayoutEffect(() => {
		const container = available.current;
		const row = full.current;
		if (!container || !row) return;
		const measure = () => setCompact(row.getBoundingClientRect().width > container.getBoundingClientRect().width);
		const observer = new ResizeObserver(measure);
		observer.observe(container);
		observer.observe(row);
		measure();
		return () => observer.disconnect();
	}, [epicId, id]);

	const keys = (epic: string | null | undefined, task: string) => (
		<>
			{epic && (
				<>
					<EpicIcon />
					<span className='ticket-key-label-text'>{epic}</span>
					<span>/</span>
				</>
			)}
			<span className={`ticket-type ${status === "done" ? "ticket-complete" : ""}`}>✓</span>
			<span className='ticket-key-label-text'>{task}</span>
		</>
	);

	return (
		<span ref={available} className='ticket-key' aria-hidden='true' title={epicId ? `${epicId} / ${id}` : id}>
			<span ref={full} className={`ticket-key-row${compact ? " is-measuring" : ""}`}>
				{keys(epicId, id)}
			</span>
			{compact && (
				<span className='ticket-key-row ticket-key-compact'>
					{keys(epicId?.replace(/^EPIC-/, "E-"), id.replace(/^TASK-/, "T-"))}
				</span>
			)}
		</span>
	);
};

export const TaskBoard = ({
	tickets,
	busy,
	loading,
	open,
	move,
	onDragChange,
	reportError,
	selectedId,
	projects,
}: TaskViewProps & {
	move: (id: string, input: MoveTicket) => Promise<void>;
	onDragChange: (dragging: boolean) => void;
	reportError: (error: string) => void;
	selectedId: string | null;
	projects?: Project[];
}) => {
	const globalBoard = projects !== undefined;
	const projectNames = useMemo(() => new Map(projects?.map(({ id, name }) => [id, name])), [projects]);
	const projectName = (ticket: Ticket) => {
		if (!globalBoard) return undefined;
		return ticket.projectId ? (projectNames.get(ticket.projectId) ?? "Unknown project") : "No project";
	};
	const [drag, setDrag] = useState<Drag>();
	const dragging = useRef<Drag | undefined>(undefined);
	const board = useRef<HTMLDivElement>(null);
	const doneTickets = useRecentDoneTickets(tickets);
	useEffect(() => {
		const container = board.current;
		if (!container || !selectedId) return;
		const reveal = () => {
			if (!window.matchMedia("(min-width: 1024px)").matches || !container.closest(".ticket-docked-layout"))
				return;
			const card = [...container.querySelectorAll<HTMLElement>("[data-ticket-id]")].find(
				(element) => element.dataset["ticketId"] === selectedId,
			);
			const column = card?.closest<HTMLElement>(".kanban-column");
			if (!column) return;
			const bounds = container.getBoundingClientRect();
			const rect = column.getBoundingClientRect();
			const delta =
				rect.left < bounds.left
					? rect.left - bounds.left
					: rect.right > bounds.right - 12
						? rect.right - bounds.right + 12
						: 0;
			if (delta) container.scrollBy(delta, 0);
		};
		const observer = new ResizeObserver(reveal);
		observer.observe(container);
		reveal();
		return () => observer.disconnect();
	}, [selectedId]);
	const locate = useCallback(
		(x: number, y: number, ticket: Ticket): Drop | undefined => {
			const element = document.elementFromPoint(x, y);
			const column = element?.closest<HTMLElement>("[data-drop-status]");
			if (!column || !board.current?.contains(column)) return;
			const status = column.dataset["dropStatus"] as TicketStatus;
			if (ticket.status !== status && !ticketMoveTargets(ticket).includes(status)) return;
			const cards = [...column.querySelectorAll<HTMLElement>("[data-ticket-id]")].filter(
				(card) =>
					card.dataset["ticketId"] !== ticket.id
					&& (!globalBoard || status !== "todo" || card.dataset["priority"] === ticket.priority),
			);
			const before = cards.find(
				(card) => y < card.getBoundingClientRect().top + card.getBoundingClientRect().height / 2,
			);
			return {
				status,
				...(before && { beforeId: before.dataset["ticketId"]! }),
				...(globalBoard && { scope: "global" }),
			};
		},
		[globalBoard],
	);
	const cancelDrag = useCallback(() => {
		dragging.current = undefined;
		setDrag(undefined);
	}, []);
	useEffect(() => {
		if (!drag?.ticket.id) return;
		onDragChange(true);
		let frame: number;
		const scroll = () => {
			const current = dragging.current;
			const container = board.current;
			if (!current || !container) return;
			const bounds = container.getBoundingClientRect();
			const speed = (point: number, start: number, end: number) =>
				point < start + 40 ? -10 : point > end - 40 ? 10 : 0;
			if (
				current.y >= bounds.top
				&& current.y <= bounds.bottom
				&& current.x >= bounds.left
				&& current.x <= bounds.right
			) {
				container.scrollBy(speed(current.x, bounds.left, bounds.right), 0);
				const column = document
					.elementFromPoint(current.x, current.y)
					?.closest<HTMLElement>("[data-drop-status]");
				if (column) {
					const rect = column.getBoundingClientRect();
					column.scrollBy(0, speed(current.y, rect.top + 45, rect.bottom));
				}
			}
			const drop = locate(current.x, current.y, current.ticket);
			if (drop?.status !== current.drop?.status || drop?.beforeId !== current.drop?.beforeId) {
				dragging.current = { ...current, drop };
				setDrag(dragging.current);
			}
			frame = requestAnimationFrame(scroll);
		};
		frame = requestAnimationFrame(scroll);
		const escape = (event: KeyboardEvent) => {
			if (event.key === "Escape") cancelDrag();
		};
		window.addEventListener("keydown", escape);
		return () => {
			cancelAnimationFrame(frame);
			window.removeEventListener("keydown", escape);
			onDragChange(false);
		};
	}, [drag?.ticket.id, locate, cancelDrag, onDragChange]);
	const startDrag = (event: PointerEvent<HTMLButtonElement>, ticket: Ticket) => {
		if (busy || loading || event.button !== 0) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		dragging.current = { ticket, x: event.clientX, y: event.clientY };
		setDrag(dragging.current);
	};
	const pointerMove = (event: PointerEvent<HTMLButtonElement>) => {
		const current = dragging.current;
		if (!current) return;
		dragging.current = {
			...current,
			x: event.clientX,
			y: event.clientY,
			drop: locate(event.clientX, event.clientY, current.ticket),
		};
		setDrag(dragging.current);
	};
	const finishDrag = (event: PointerEvent<HTMLButtonElement>) => {
		const current = dragging.current;
		const drop = current && locate(event.clientX, event.clientY, current.ticket);
		cancelDrag();
		if (current && drop)
			void move(current.ticket.id, drop).catch((failure: unknown) => {
				reportError(failure instanceof Error ? failure.message : "Cannot move ticket. Retry.");
			});
	};
	return (
		<div className={`task-board ${drag ? "is-dragging" : ""}`}>
			<div ref={board} className='kanban-columns' aria-label='Ticket board' aria-busy={busy || loading}>
				{ticketStatuses.map((status) => {
					const values =
						status === "done" ? doneTickets : tickets.filter((ticket) => ticket.status === status);
					if (globalBoard && status === "todo") values.sort(compareTicketPriority);
					const drop = drag?.drop?.status === status ? drag.drop : undefined;
					// The end of a Ready priority group can be above cards of lower priority.
					const placeholderBefore =
						drop?.beforeId
						?? (drop && globalBoard && status === "todo" && drag
							? values.find((ticket) => compareTicketPriority(ticket, drag.ticket) > 0)?.id
							: undefined);
					return (
						<section
							key={status}
							className={`kanban-column ${drag?.drop?.status === status ? "is-drop-target" : ""}`}
							data-drop-status={status}
							aria-label={labels[status]}
						>
							<div className='kanban-column-heading'>
								<h3>{labels[status]}</h3>
								<span className='kanban-count'>{values.length}</span>
							</div>
							<div className='kanban-cards'>
								{values.map((ticket) => (
									<Fragment key={ticket.id}>
										{placeholderBefore === ticket.id && (
											<div className='ticket-drop-placeholder' aria-hidden='true' />
										)}
										<article
											className={`ticket-card ${selectedId === ticket.id ? "is-selected" : ""} ${ticket.needsAttention ? "needs-attention" : ""} ${drag?.ticket.id === ticket.id ? "is-drag-source" : ""}`}
											data-ticket-id={ticket.id}
											data-priority={ticket.priority}
										>
											<button
												className='ticket-open'
												aria-label={`${ticket.id} ${ticket.title}`}
												aria-description={[
													projectName(ticket),
													ticket.epicId,
													ticketPriorityLabels[ticket.priority],
												]
													.filter(Boolean)
													.join(" · ")}
												disabled={busy || !!drag}
												onClick={() => open(ticket)}
											>
												<span className='ticket-title'>{ticket.title}</span>
												<span className='ticket-priority'>
													<span title={ticketPriorityLabels[ticket.priority]}>
														<TicketPriorityIcon priority={ticket.priority} />
													</span>
													{globalBoard && (
														<span className='ticket-card-project'>
															{projectName(ticket)}
														</span>
													)}
												</span>
												<TicketCardKey ticket={ticket} />
												<TicketIndicator ticket={ticket} />
											</button>
											{status !== "done" && (
												<button
													className='ticket-drag-handle'
													aria-label={`Drag ${ticket.id}`}
													title='Drag to move ticket'
													disabled={busy}
													onPointerDown={(event) => startDrag(event, ticket)}
													onPointerMove={pointerMove}
													onPointerUp={finishDrag}
													onPointerCancel={cancelDrag}
													onLostPointerCapture={cancelDrag}
												>
													⠿
												</button>
											)}
										</article>
									</Fragment>
								))}
								{drop && !placeholderBefore && (
									<div className='ticket-drop-placeholder' aria-hidden='true' />
								)}
								{!values.length && (
									<p className='kanban-empty'>{drag ? "Drop ticket here" : "No tickets"}</p>
								)}
							</div>
						</section>
					);
				})}
			</div>
			{drag && (
				<>
					<style>{`.ticket-drag-preview { left: ${Math.round(drag.x + 14)}px; top: ${Math.round(drag.y + 14)}px; }`}</style>
					<div className='ticket-drag-preview' aria-hidden='true'>
						<span className='ticket-title'>{drag.ticket.title}</span>
						{globalBoard && <span className='ticket-card-project'>{projectName(drag.ticket)}</span>}
						<TicketCardKey ticket={drag.ticket} />
					</div>
				</>
			)}
		</div>
	);
};

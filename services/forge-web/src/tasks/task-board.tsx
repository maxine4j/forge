import {
	ticketStatuses,
	ticketMoveTargets,
	type Ticket,
	type TicketStatus,
	type MoveTicket,
} from "@forge/contracts/tickets";
import { Fragment, useCallback, useEffect, useRef, useState, type PointerEvent } from "react";

import { EpicIcon } from "./epic-icon.tsx";
import { ticketLabels as labels } from "./ticket-details.tsx";
import { TicketIndicator } from "./ticket-indicator.tsx";
import { ticketPriorityLabels } from "./ticket-labels.ts";
type Drop = { status: TicketStatus; beforeId?: string };
type Drag = { ticket: Ticket; x: number; y: number; drop?: Drop };
const doneWindow = 604_800_000;
const completionTime = (ticket: Ticket) => Date.parse(ticket.completedAt ?? "");
const doneColumn = (tickets: Ticket[], now: number) =>
	tickets
		.filter((ticket) => ticket.status === "done")
		.map((ticket) => ({ ticket, completedAt: completionTime(ticket) }))
		.filter(({ completedAt }) => now - doneWindow < completedAt && completedAt <= now)
		.sort((a, b) => b.completedAt - a.completedAt)
		.map(({ ticket }) => ticket);
export type TaskViewProps = {
	tickets: Ticket[];
	busy: boolean;
	loading: boolean;
	error: string;
	open: (ticket: Ticket) => void;
};

const TicketCardKey = ({ ticket }: { ticket: Ticket }) => (
	<span className='ticket-key'>
		{ticket.epicId && (
			<>
				<EpicIcon />
				{ticket.epicId}
				<span aria-hidden='true'>/</span>
			</>
		)}
		<span className={`ticket-type ${ticket.status === "done" ? "ticket-complete" : ""}`} aria-hidden='true'>
			✓
		</span>
		{ticket.id}
	</span>
);

export const TaskBoard = ({
	tickets,
	busy,
	loading,
	open,
	move,
	onDragChange,
	reportError,
	selectedId,
}: TaskViewProps & {
	move: (id: string, input: MoveTicket) => Promise<void>;
	onDragChange: (dragging: boolean) => void;
	reportError: (error: string) => void;
	selectedId: string | null;
}) => {
	const [drag, setDrag] = useState<Drag>();
	const dragging = useRef<Drag | undefined>(undefined);
	const board = useRef<HTMLDivElement>(null);
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		let next = Number.POSITIVE_INFINITY;
		for (const ticket of tickets) {
			if (ticket.status !== "done") continue;
			const completedAt = completionTime(ticket);
			const boundary = completedAt > now ? completedAt : completedAt + doneWindow;
			if (boundary > now) next = Math.min(next, boundary);
		}
		if (!Number.isFinite(next)) return;
		const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(1, next - Date.now()), 2_147_483_647));
		return () => clearTimeout(timer);
	}, [now, tickets]);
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
	const locate = useCallback((x: number, y: number, id: string): Drop | undefined => {
		const element = document.elementFromPoint(x, y);
		const column = element?.closest<HTMLElement>("[data-drop-status]");
		if (!column || !board.current?.contains(column)) return;
		const status = column.dataset["dropStatus"] as TicketStatus;
		const source = dragging.current?.ticket.status;
		if (source !== status && !(dragging.current && ticketMoveTargets(dragging.current.ticket).includes(status)))
			return;
		const cards = [...column.querySelectorAll<HTMLElement>("[data-ticket-id]")].filter(
			(card) => card.dataset["ticketId"] !== id,
		);
		const before = cards.find(
			(card) => y < card.getBoundingClientRect().top + card.getBoundingClientRect().height / 2,
		);
		return { status, ...(before ? { beforeId: before.dataset["ticketId"]! } : {}) };
	}, []);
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
			const drop = locate(current.x, current.y, current.ticket.id);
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
			drop: locate(event.clientX, event.clientY, current.ticket.id),
		};
		setDrag(dragging.current);
	};
	const finishDrag = (event: PointerEvent<HTMLButtonElement>) => {
		const current = dragging.current;
		const drop = current && locate(event.clientX, event.clientY, current.ticket.id);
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
						status === "done"
							? doneColumn(tickets, now)
							: tickets.filter((ticket) => ticket.status === status);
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
										{drag?.drop?.status === status && drag.drop.beforeId === ticket.id && (
											<div className='ticket-drop-placeholder' aria-hidden='true' />
										)}
										<article
											className={`ticket-card ${selectedId === ticket.id ? "is-selected" : ""} ${ticket.needsAttention ? "needs-attention" : ""} ${drag?.ticket.id === ticket.id ? "is-drag-source" : ""}`}
											data-ticket-id={ticket.id}
										>
											<button
												className='ticket-open'
												aria-label={`${ticket.id} ${ticket.title}`}
												aria-description={ticket.epicId ?? undefined}
												disabled={busy || !!drag}
												onClick={() => open(ticket)}
											>
												<span className='ticket-title'>{ticket.title}</span>
												<span className='ticket-priority'>
													{ticketPriorityLabels[ticket.priority]}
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
								{drag?.drop?.status === status && !drag.drop.beforeId && (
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
						<TicketCardKey ticket={drag.ticket} />
					</div>
				</>
			)}
		</div>
	);
};

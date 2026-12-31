import { agentViewSchema } from "@forge/contracts/agents";
import {
	ticketWorkflowSchema,
	ticketNotificationsSchema,
	type TicketNotification,
	type Ticket,
} from "@forge/contracts/tickets";
import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";

import { PlanMarkdown } from "../agents/agent-activity.tsx";
import { PlanReviewControls } from "../agents/plan-review-controls.tsx";
import { RequestCard } from "../agents/request-card.tsx";
import type { IWorkspaceApi } from "../api/workspace-api.ts";
import sleepingNotifications from "../assets/notifications-sleeping.svg";
import { PanelSkeleton } from "../loading-skeleton.tsx";
import { InterfaceIcon } from "../navigation/interface-icon.tsx";
import { projectPath } from "../navigation/routes.ts";
import { PushControls } from "../push/push-controls.tsx";
import { SectionHeader } from "../section-header.tsx";
import { EpicIcon } from "./epic-icon.tsx";
import { quotaWaitDetails, TicketIndicator } from "./ticket-indicator.tsx";
import { ticketLabels } from "./ticket-labels.ts";

const relativeTime = new Intl.RelativeTimeFormat("en");
/** Standalone chat cards share the project, chat and title context; ticket cards carry the workflow. */
type ChatNotification = Extract<TicketNotification, { chatId: string }>;
const isChatNotification = (item: TicketNotification): item is ChatNotification =>
	item.kind === "chat-request" || item.kind === "chat-completed";
const formatNotificationAge = (date: Date) => {
	const minutes = Math.floor((Date.now() - date.getTime()) / 60_000);
	if (minutes < 1) return "Just now";
	if (minutes < 60) return relativeTime.format(-minutes, "minute");
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return relativeTime.format(-hours, "hour");
	return relativeTime.format(-Math.floor(hours / 24), "day");
};

const NotificationCard = ({
	item,
	api,
	drafts,
	refresh,
	open,
	openEpic,
}: {
	item: TicketNotification;
	api: IWorkspaceApi;
	drafts: Map<string, string>;
	refresh: () => void;
	open: (ticket: Ticket) => void;
	openEpic: (id: string) => void;
}) => {
	const [busy, setBusy] = useState(false);
	const locked = useRef(false);
	const [error, setError] = useState("");
	const draftKey = `notification-feedback:${item.id}`;
	const [feedback, setFeedback] = useState(() => drafts.get(draftKey) ?? "");
	const date = new Date(item.at);
	const plan = item.kind === "plan" ? item.workflow.plan : undefined;
	const chatCard = isChatNotification(item);
	const canRetry =
		item.kind === "recovery"
		&& !item.action
		&& item.ticket.status === "in-progress"
		&& item.workflow.state === "failed"
		&& Boolean(item.workflow.phase === "planning" ? item.workflow.plannerId : item.workflow.implementerId);
	const request = "request" in item ? item.request : undefined;
	/** A quota wait never offers Retry; the owner either reassigns to the candidate or opens the Chat. */
	const quota = item.kind === "quota";
	const quotaReassignment = quota ? item.quotaReassignment : undefined;
	const requestAgentId =
		item.kind === "chat-request" ? item.chatId : item.kind === "chat-completed" ? undefined : item.agentId;
	const archive = async () => {
		if (locked.current) return;
		locked.current = true;
		setBusy(true);
		setError("");
		try {
			await api.read(`tickets/notifications/${item.id}/archive`, { parse: () => undefined }, "POST");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not archive notification. Retry.");
		} finally {
			refresh();
			locked.current = false;
			setBusy(false);
		}
	};
	const act = async (path: string, body: unknown, agent = false) => {
		if (locked.current) return;
		locked.current = true;
		setBusy(true);
		setError("");
		try {
			const current = await api.read("tickets/notifications", ticketNotificationsSchema);
			if (!current.some((value) => value.id === item.id)) return;
			if (agent) await api.read(path, agentViewSchema, "POST", body);
			else await api.read(path, ticketWorkflowSchema, "POST", body);
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not submit. Retry.");
		} finally {
			refresh();
			locked.current = false;
			setBusy(false);
		}
	};
	return (
		<article className='notification-card' data-notification={item.id} tabIndex={-1}>
			<div className='notification-header'>
				<button
					type='button'
					className='notification-archive task-agent-archive'
					aria-label='Archive notification'
					title='Archive notification'
					disabled={busy}
					onClick={() => void archive()}
				>
					<svg
						width='16'
						height='16'
						viewBox='0 0 24 24'
						fill='none'
						stroke='currentColor'
						strokeWidth='2'
						strokeLinecap='round'
						strokeLinejoin='round'
						aria-hidden='true'
					>
						<rect x='3' y='3' width='18' height='5' rx='1' />
						<path d='M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8m-9 4h4' />
					</svg>
				</button>
				{chatCard ? (
					<div className='notification-chat-heading'>
						<h3>
							<Link
								className='notification-chat-link'
								to={`${projectPath(item.projectId, "chats")}?chat=${item.chatId}`}
							>
								{item.title}
							</Link>
						</h3>
						<div className='notification-chat-context'>
							{item.kind === "chat-completed" && <span>{item.projectName}</span>}
							<time dateTime={item.at} title={date.toLocaleString()}>
								{formatNotificationAge(date)}
							</time>
						</div>
					</div>
				) : (
					<>
						<div className='ticket-details-heading'>
							<nav className='ticket-details-key-row' aria-label='Ticket breadcrumb'>
								{item.epic && (
									<>
										<a
											className='ticket-epic-link'
											href={`/notifications?epic=${item.epic.id}`}
											aria-label={`${item.epic.id} ${item.epic.title}`}
											title={item.epic.title}
											onClick={(event) => {
												event.preventDefault();
												openEpic(item.epic!.id);
											}}
										>
											<EpicIcon /> <span>{item.epic.id}</span>
										</a>
										<span className='ticket-breadcrumb-divider' aria-hidden='true'>
											/
										</span>
									</>
								)}
								<a
									className='notification-ticket-link'
									href={`/notifications?ticket=${item.ticket.id}&tab=chat`}
									onClick={(event) => {
										event.preventDefault();
										open(item.ticket);
									}}
								>
									<span
										className={`ticket-type ${item.ticket.status === "done" ? "ticket-complete" : ""}`}
										aria-hidden='true'
									>
										✓
									</span>
									{item.ticket.id}
								</a>
								<span className={`ticket-status-pill ticket-status-${item.ticket.status}`}>
									{ticketLabels[item.ticket.status]}
								</span>
							</nav>
							<time dateTime={item.at} title={date.toLocaleString()}>
								{formatNotificationAge(date)}
							</time>
						</div>
						<div className='notification-title'>
							<h3>{item.ticket.title}</h3>
							<TicketIndicator ticket={item.ticket} />
						</div>
					</>
				)}
			</div>
			{item.kind === "chat-completed" && (
				<div className='notification-excerpt agent-markdown'>
					<PlanMarkdown text={item.excerpt} linkTickets tables />
				</div>
			)}
			{request && requestAgentId && (
				<RequestCard
					request={request}
					drafts={drafts}
					draftScope={item.kind === "chat-request" ? `notification:${item.id}` : undefined}
					busy={busy}
					reply={(input) => void act(`agents/${requestAgentId}/replies`, input, true)}
				/>
			)}
			{!chatCard && plan && (
				<>
					<div className='notification-plan'>
						<PlanMarkdown text={plan.text} />
					</div>
					<form
						className='notification-feedback'
						onSubmit={(event) => {
							event.preventDefault();
							void act(`tickets/${item.ticket.id}/messages`, {
								text: feedback,
								revision: plan.revision,
							});
						}}
					>
						<label>
							Plan feedback
							<textarea
								required
								maxLength={8000}
								disabled={busy}
								value={feedback}
								onChange={(event) => {
									setFeedback(event.target.value);
									drafts.set(draftKey, event.target.value);
								}}
							/>
						</label>
						<div className='agent-actions notification-actions'>
							<button type='submit' disabled={busy || !feedback.trim()}>
								Submit feedback
							</button>
							<PlanReviewControls
								busy={busy}
								approve={() =>
									void act(`tickets/${item.ticket.id}/approve`, { revision: plan.revision })
								}
							/>
						</div>
					</form>
				</>
			)}
			{quota && <p>{quotaWaitDetails(item.workflow.quotaWait?.windows)}</p>}
			{!chatCard && !quota && item.message && <p>{item.message}</p>}
			{quota && (
				<div className='agent-actions notification-actions'>
					{quotaReassignment ? (
						<button
							type='button'
							disabled={busy}
							onClick={() =>
								void act(`tickets/${item.ticket.id}/reassign-quota`, {
									agentId: quotaReassignment.agentId,
									...(item.workflow.quotaWait?.threadId && {
										expectedThreadId: item.workflow.quotaWait.threadId,
									}),
									...(item.workflow.quotaWait?.turnId && {
										expectedTurnId: item.workflow.quotaWait.turnId,
									}),
								})
							}
						>
							Reassign to {quotaReassignment.name}
						</button>
					) : (
						<button type='button' onClick={() => open(item.ticket)}>
							View ticket
						</button>
					)}
				</div>
			)}
			{!chatCard && item.action && (
				<div className='agent-actions notification-actions'>
					<button disabled={busy} onClick={() => void act(`tickets/${item.ticket.id}/${item.action}`, {})}>
						{item.action === "merge"
							? "Queue merge"
							: item.workflow.state === "setup-failed"
								? "Retry setup"
								: item.workflow.state === "uncertain"
									? "Reconcile execution"
									: "Retry cleanup"}
					</button>
				</div>
			)}
			{canRetry && (
				<div className='agent-actions notification-actions'>
					<button
						type='button'
						disabled={busy}
						onClick={() =>
							void act(`tickets/${item.ticket.id}/messages`, { text: "Continue with your current task" })
						}
					>
						Retry
					</button>
				</div>
			)}
			{error && <p role='alert'>{error}</p>}
		</article>
	);
};

export const TaskNotifications = ({
	items,
	loading,
	error,
	refresh,
	...props
}: {
	items: TicketNotification[];
	loading: boolean;
	error: string;
	refresh: () => void;
	api: IWorkspaceApi;
	drafts: Map<string, string>;
	open: (ticket: Ticket) => void;
	openEpic: (id: string) => void;
}) => {
	const root = useRef<HTMLDivElement>(null);
	const settings = useRef<HTMLDialogElement>(null);
	const empty = useRef<HTMLHeadingElement>(null);
	const focused = useRef<{ id: string; index: number } | undefined>(undefined);
	useLayoutEffect(() => {
		const previous = focused.current;
		if (!previous || items.some((item) => item.id === previous.id)) return;
		const cards = root.current?.querySelectorAll<HTMLElement>("[data-notification]");
		(cards?.[Math.min(previous.index, cards.length - 1)] ?? empty.current)?.focus();
		focused.current = undefined;
	}, [items]);
	return (
		<div
			ref={root}
			onBlurCapture={(event) => {
				if (event.relatedTarget && !root.current?.contains(event.relatedTarget as Node))
					focused.current = undefined;
			}}
			className='task-notifications'
			onFocusCapture={(event) => {
				const card = (event.target as HTMLElement).closest<HTMLElement>("[data-notification]");
				if (card)
					focused.current = {
						id: card.dataset["notification"]!,
						index: items.findIndex((item) => item.id === card.dataset["notification"]),
					};
			}}
		>
			<SectionHeader
				className='task-notifications-heading'
				title='Notifications'
				heading='h1'
				banded
				actions={
					<button
						type='button'
						className='notification-settings-button'
						aria-label='Notification settings'
						aria-haspopup='dialog'
						onClick={() => {
							focused.current = undefined;
							settings.current?.showModal();
						}}
					>
						<InterfaceIcon name='settings' />
					</button>
				}
			/>
			<dialog
				ref={settings}
				className='ticket-dialog notification-settings'
				aria-labelledby='notification-settings-title'
			>
				<form method='dialog' className='ticket-dialog-heading'>
					<h2 id='notification-settings-title'>Notification settings</h2>
					<button type='submit' className='dialog-close-icon' aria-label='Close notification settings'>
						<span aria-hidden='true'>✕</span>
					</button>
				</form>
				<PushControls api={props.api} />
			</dialog>
			{loading && (
				<div className='task-notifications-loading'>
					<PanelSkeleton label='Loading notifications' count={2} />
				</div>
			)}
			{error && (
				<p role='alert'>
					{error} <button onClick={refresh}>Retry</button>
				</p>
			)}
			{!loading && !error && !items.length && (
				<div className='task-notifications-empty'>
					<img src={sleepingNotifications} alt='' width={240} height={176} />
					<h2 ref={empty} tabIndex={-1}>
						No pending notifications
					</h2>
				</div>
			)}
			{items.map((item) => (
				<NotificationCard key={item.id} item={item} refresh={refresh} {...props} />
			))}
		</div>
	);
};

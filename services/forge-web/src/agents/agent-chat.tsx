import {
	agentUpdatesSchema,
	agentViewSchema,
	type AgentItem,
	type AgentUpdates,
	type AgentPreviewFeedbackInput,
	type AgentView,
} from "@forge/contracts/agents";
import { ticketWorkflowSchema, type TicketWorkflow } from "@forge/contracts/tickets";
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { ResourcePoller } from "../api/resource-poller.ts";
import { ProjectChatCapacityError, WorkspaceApiError, type IWorkspaceApi } from "../api/workspace-api.ts";
import { useErrorState, useFailureToast } from "../toasts/toasts.tsx";
import {
	buildPreviewFeedbackPayload,
	PreviewFeedbackCarousel,
	type PreviewFeedbackDraft,
} from "../workspace/preview-feedback.tsx";
import { AgentActivity } from "./agent-activity.tsx";
import { AgentChanges } from "./agent-changes.tsx";
import { AgentComposer, ComposerSkeleton, ContextWindow, type ChatExecutionSelection } from "./agent-composer.tsx";
import { AgentPerformanceStat } from "./agent-performance.tsx";
import { RequestCard } from "./request-card.tsx";

export type ConversationScroll = {
	top: number;
	follow: boolean;
	unseen?: boolean;
	activity?: Map<string, string>;
};
/** Applies one incremental transcript update: drop removed/replaced ids, then insert upserts by final index. */
const withDelta = (items: AgentItem[], updates: Extract<AgentUpdates, { kind: "delta" }>): AgentItem[] => {
	const dropped = new Set(updates.removed);
	for (const upsert of updates.upserts) dropped.add(upsert.item.id);
	const merged = items.filter((item) => !dropped.has(item.id));
	for (const { item, index } of [...updates.upserts].sort((left, right) => left.index - right.index))
		merged.splice(Math.min(index, merged.length), 0, item);
	return merged;
};

const withSavedPlan = (items: AgentItem[], planText?: string): AgentItem[] => {
	if (!planText || items.some((item) => item.kind === "plan" && item.text.trim() === planText.trim())) return items;
	return [...items, { id: "saved-plan", role: "assistant", kind: "plan", text: planText }];
};

export const Conversation = ({
	id,
	api,
	selected,
	recoveryRevision = 0,
	messagePath,
	blocked = false,
	readOnly = false,
	transcriptOnly = false,
	drafts,
	workflowChanged,
	draftKey = id,
	suffix,
	steer = false,
	planText,
	planMarkdown,
	feedbackPending,
	planAction,
	snapshots,
	scrollStates,
	navigation,
	headingAction,
	notices,
	suppressFailureToast,
	agentName,
	projectChat,
}: {
	id: string;
	api: IWorkspaceApi;
	selected: boolean;
	recoveryRevision?: number;
	messagePath?: string;
	blocked?: boolean;
	readOnly?: boolean;
	transcriptOnly?: boolean;
	drafts?: Map<string, string>;
	workflowChanged?: (job: TicketWorkflow) => void;
	draftKey?: string;
	suffix?: ReactNode;
	steer?: boolean;
	planText?: string;
	planMarkdown?: string;
	feedbackPending?: (pending: boolean) => void;
	planAction?: ReactNode;
	snapshots?: Map<string, AgentView>;
	scrollStates?: Map<string, ConversationScroll>;
	navigation?: ReactNode;
	headingAction?: ReactNode;
	notices?: ReactNode;
	/** Managed ticket chats replace the generic failed-turn toast with a persistent quota notice. */
	suppressFailureToast?: boolean;
	agentName?: string;
	projectChat?: {
		name: string;
		selections: Map<string, ChatExecutionSelection>;
		capacityNotice: (error: ProjectChatCapacityError) => ReactNode;
		layout: (conversation: ReactNode, heading: ReactNode, preview?: AgentView["preview"]) => ReactNode;
		feedback?: {
			draft?: PreviewFeedbackDraft;
			clear: (sent: PreviewFeedbackDraft) => void;
		};
	};
}) => {
	const [view, setView] = useState<AgentView | undefined>(() => snapshots?.get(id));
	const [draft, setDraft] = useState(() => drafts?.get(draftKey) ?? "");
	const [execution, setExecution] = useState(() => projectChat?.selections.get(id));
	const [capacity, setCapacity] = useState<ProjectChatCapacityError>();
	const messages = useRef<HTMLDivElement>(null);
	const content = useRef<HTMLDivElement>(null);
	const scrollState = scrollStates?.get(id);
	const position = useRef<ConversationScroll>(scrollState ?? { top: 0, follow: true });
	const [following, setFollowing] = useState(scrollState?.follow ?? true);
	const [unseen, setUnseen] = useState(scrollState?.unseen ?? false);
	useLayoutEffect(() => {
		scrollStates?.set(id, position.current);
	}, [id, scrollStates]);
	useLayoutEffect(() => {
		if (!view) return;
		const previous = position.current.activity;
		if (previous && !position.current.follow && view.items.some((item) => previous.get(item.id) !== item.text)) {
			position.current.unseen = true;
			setUnseen(true);
		}
		position.current.activity = new Map(view.items.map((item) => [item.id, item.text]));
	}, [view]);
	const resumeFollowing = () => {
		position.current.follow = true;
		position.current.unseen = false;
		setFollowing(true);
		setUnseen(false);
		scroll();
	};
	const scroll = () => {
		const element = messages.current;
		if (element && element.clientHeight > 0)
			element.scrollTop = position.current.follow ? element.scrollHeight : position.current.top;
	};
	useLayoutEffect(() => {
		scroll();
	});
	useEffect(() => {
		const observer = new ResizeObserver(scroll);
		if (content.current) observer.observe(content.current);
		if (messages.current) observer.observe(messages.current);
		return () => observer.disconnect();
	}, []);
	const [, setError] = useErrorState();
	const [busy, setBusy] = useState(false);
	const [reconnecting, setReconnecting] = useState(false);
	const poller = useRef<ResourcePoller<AgentView> | undefined>(undefined);
	const resetCursor = useRef(() => {});
	const acting = useRef(false);
	const [loadingHistory, setLoadingHistory] = useState(true);
	const [historyError, setHistoryError] = useState<string>();
	const historyFailed = !!historyError;
	const historyNeeded = useRef(true);
	const retryHistory = useRef(false);
	const recoveryBlocked = useRef(false);
	const lastRecovery = useRef(recoveryRevision);
	const selection = useRef(selected);
	useEffect(() => {
		let events: EventSource | undefined;
		let refreshTimer: ReturnType<typeof setTimeout> | undefined;
		let reconnected = false;
		// The opaque transcript cursor lives only in this effect: switching chats restarts with a snapshot.
		let cursor: string | undefined;
		let lastItems: AgentItem[] = [];
		resetCursor.current = () => {
			cursor = undefined;
		};
		const resource = new ResourcePoller(
			async (signal) => {
				if (selection.current && historyNeeded.current) setLoadingHistory(true);
				const updates = await api.read(
					cursor === undefined
						? `agents/${id}/updates`
						: `agents/${id}/updates?cursor=${encodeURIComponent(cursor)}`,
					agentUpdatesSchema,
					"GET",
					undefined,
					signal,
				);
				let value: AgentView;
				if (updates.kind === "snapshot") {
					cursor = updates.cursor ?? undefined;
					value = updates.view;
				} else if (updates.base === cursor) {
					cursor = updates.cursor;
					value = { ...updates.metadata, items: withDelta(lastItems, updates) };
				} else {
					// A rejected patch keeps the last good view while a fresh snapshot is fetched.
					cursor = undefined;
					const fresh = await api.read(`agents/${id}/updates`, agentUpdatesSchema, "GET", undefined, signal);
					if (fresh.kind !== "snapshot") throw new Error("Snapshot expected after rejected patch");
					cursor = fresh.cursor ?? undefined;
					value = fresh.view;
				}
				lastItems = value.items;
				if (signal.aborted) return value;
				if (!selection.current || recoveryBlocked.current) return value;
				const status = value.thread.status;
				const retry = retryHistory.current;
				const recover = historyNeeded.current || retry || status === "uncertain";
				historyNeeded.current = false;
				retryHistory.current = false;
				if (!recover || (!retry && ["idle", "creating", "running", "waiting"].includes(status))) return value;
				setLoadingHistory(true);
				try {
					const recovered = await api.read(
						`agents/${id}/resume`,
						agentViewSchema,
						"POST",
						retry ? { retry: true } : {},
						signal,
					);
					if (recovered.thread.status === "uncertain") throw new Error("History recovery incomplete");
					if (!signal.aborted) {
						// A history response replaces the live transcript; the next read is a fresh snapshot.
						cursor = undefined;
						historyNeeded.current = false;
						setHistoryError(undefined);
						setError("");
					}
					lastItems = recovered.items;
					return recovered;
				} catch (cause) {
					recoveryBlocked.current = true;
					if (!signal.aborted) {
						const worktreeError = cause instanceof WorkspaceApiError && cause.code === "worktree-recovery";
						setHistoryError(worktreeError ? cause.message : "Conversation history is unavailable.");
						if (!worktreeError)
							setError(
								retry && cause instanceof Error
									? cause.message
									: "Could not load chat history. Retry loading history, or create a new chat if recovery keeps failing. This chat’s work is retained.",
							);
					}
					return value;
				}
			},
			(value) => {
				snapshots?.set(id, value);
				setView(value);
				setLoadingHistory(false);
				if (messagePath && !recoveryBlocked.current) setHistoryError(undefined);
			},
			(message) => {
				setLoadingHistory(false);
				setError(message);
			},
			{
				interval: () => (selection.current && events?.readyState !== EventSource.OPEN ? 5000 : false),
				retryInterval: 5000,
				notifyAfterReadFailures: messagePath ? 1 : 3,
			},
		);
		poller.current = resource;
		resource.refresh();
		let retry: ReturnType<typeof setTimeout> | undefined;
		let failures = 0;
		const connect = () => {
			const stream = new EventSource(`/api/agents/${id}/events`);
			events = stream;
			stream.onopen = () => {
				failures = 0;
				setReconnecting(false);
				// A reopened stream may have missed invalidations; rebase on a fresh snapshot.
				if (reconnected) {
					cursor = undefined;
					resource.refresh();
				}
				reconnected = false;
			};
			stream.onmessage = () => {
				if (!selection.current || refreshTimer !== undefined) return;
				refreshTimer = setTimeout(() => {
					refreshTimer = undefined;
					if (selection.current) resource.refresh();
				}, 250);
			};
			stream.onerror = () => {
				reconnected = true;
				if (failures === 0 && selection.current) resource.refresh();
				if (++failures === 3) setReconnecting(true);
				// EventSource retries while connecting. A terminal error needs a new stream.
				if (stream.readyState === EventSource.CLOSED) retry = setTimeout(connect, 3000);
			};
		};
		connect();
		return () => {
			resource.stop();
			clearTimeout(retry);
			clearTimeout(refreshTimer);
			events?.close();
			poller.current = undefined;
			resetCursor.current = () => {};
		};
	}, [api, id, snapshots, setError, messagePath]);
	useEffect(() => {
		if (!messagePath || blocked || !recoveryBlocked.current) return;
		recoveryBlocked.current = false;
		historyNeeded.current = true;
		poller.current?.refresh();
	}, [blocked, messagePath]);
	useEffect(() => {
		selection.current = selected;
		if (!selected) return;
		historyNeeded.current = true;
		recoveryBlocked.current = false;
		poller.current?.refresh();
	}, [selected]);
	useEffect(() => {
		if (lastRecovery.current === recoveryRevision) return;
		lastRecovery.current = recoveryRevision;
		historyNeeded.current = true;
		recoveryBlocked.current = false;
		setHistoryError(undefined);
		setError("");
		poller.current?.refresh();
	}, [recoveryRevision, setError]);
	const act = (suffix: string, body: object | (() => Promise<object>), sent = false, onSent?: () => void) => {
		if (acting.current || !poller.current || readOnly) return;
		acting.current = true;
		if (sent && messagePath) feedbackPending?.(true);
		setBusy(true);
		setError("");
		if (sent) setCapacity(undefined);
		void poller.current
			.mutate(async (signal) => {
				try {
					const payload = typeof body === "function" ? await body() : body;
					if (signal.aborted) return;
					let value: AgentView;
					if (suffix === "messages" && messagePath) {
						const job = await api.read(messagePath, ticketWorkflowSchema, "POST", {
							...payload,
							expectedThreadId: id,
						});
						workflowChanged?.(job);
						value = await api.read(`agents/${id}`, agentViewSchema);
					} else value = await api.read(`agents/${id}/${suffix}`, agentViewSchema, "POST", payload);
					// A full mutation response replaces the transcript view; the next poll restarts with a snapshot.
					resetCursor.current();
					if (sent) {
						setDraft("");
						if (drafts && drafts.get(draftKey) === draft) drafts.delete(draftKey);
						onSent?.();
					}
					return value;
				} catch (error) {
					if (projectChat && error instanceof ProjectChatCapacityError) {
						setCapacity(error);
						return;
					}
					throw error;
				} finally {
					// Refresh may reload history, but never replays messages or approval replies.
					poller.current?.refresh();
				}
			})
			.finally(() => {
				if (sent && messagePath) feedbackPending?.(false);
				acting.current = false;
				setBusy(false);
			});
	};
	const status = view?.thread.status;
	const ticketChat = Boolean(messagePath);
	const active = status === "running" || status === "waiting";
	const feedbackDraft = projectChat?.feedback?.draft;
	const attachmentReady = Boolean(feedbackDraft?.length);
	const sendable =
		(ticketChat || projectChat)
		&& status
		&& !blocked
		&& !readOnly
		&& !loadingHistory
		&& !historyFailed
		&& (!(steer || projectChat) || !view?.requests.length)
		&& (steer ? status === "running" : !["creating", "running", "waiting", "uncertain"].includes(status));
	const eligiblePlanAction =
		!readOnly && !busy && !blocked && !loadingHistory && !historyFailed && status === "completed" && planAction;
	const displayStatus = status === "uncertain" ? (historyFailed ? "unavailable" : "loading") : status;
	const failureNotice =
		view?.turnFailure === "provider-request"
			? "The model request failed. Check that Forge can reach the inference endpoint and that the selected model supports Codex requests."
			: view?.turnFailure === "context-window"
				? "This turn exceeded the model's context window. Try a shorter prompt or start a new chat."
				: "Codex could not complete this turn.";
	useFailureToast(
		selected && status === "failed" && !suppressFailureToast && !(ticketChat && readOnly)
			? failureNotice
			: undefined,
		view?.thread.turnId,
	);
	const heading = !ticketChat && (
		<div className='agent-chat-heading'>
			{navigation}
			<div>
				<span className={`agent-status agent-status-${displayStatus}`}>{displayStatus ?? "loading"}</span>
			</div>
			<div className='agent-actions'>
				{headingAction}
				{active && !readOnly && !projectChat && (
					<button disabled={busy || !view?.thread.turnId} onClick={() => act("interrupt", {})}>
						Interrupt
					</button>
				)}
			</div>
		</div>
	);
	const conversation = (
		<section className='agent-conversation' aria-label='Chat conversation'>
			{(!projectChat || !view?.preview) && heading}
			<div className='agent-history'>
				<div className='agent-chat-notices'>
					{reconnecting && <p role='status'>Reconnecting to live updates…</p>}
					{loadingHistory && <p role='status'>Loading history…</p>}
					{!ticketChat && view?.truncated && <p>Some history or output was omitted.</p>}
					{notices}
					{(historyFailed || (ticketChat && !view && !loadingHistory)) && (
						<>
							{ticketChat && (
								<p role='status'>{historyError ?? "Conversation history is unavailable."}</p>
							)}
							<button
								type='button'
								disabled={busy || loadingHistory}
								onClick={() => {
									recoveryBlocked.current = false;
									retryHistory.current = true;
									setLoadingHistory(true);
									setError("");
									poller.current?.refresh();
								}}
							>
								Retry loading history
							</button>
						</>
					)}
				</div>
				<div
					ref={messages}
					onScroll={() => {
						const element = messages.current;
						if (element && element.clientHeight > 0) {
							position.current.top = element.scrollTop;
							position.current.follow =
								element.scrollHeight - element.scrollTop - element.clientHeight < 80;
							setFollowing(position.current.follow);
							if (position.current.follow) {
								position.current.unseen = false;
								setUnseen(false);
							}
						}
					}}
					className='agent-messages'
					tabIndex={0}
					aria-label='Conversation history'
				>
					<div ref={content}>
						{view
							&& !messagePath
							&& !loadingHistory
							&& !historyFailed
							&& status !== "uncertain"
							&& !view.items.length && (
								<p className='agent-empty'>
									Start a conversation about this repository. Each chat works in its own managed
									worktree.
								</p>
							)}
						<AgentActivity
							items={withSavedPlan(view?.items ?? [], view && !loadingHistory ? planText : undefined)}
							planText={planText}
							planMarkdown={planMarkdown}
							planAction={eligiblePlanAction}
						/>
						{suffix}

						{!ticketChat && active && (
							<p
								className={`agent-notice ${status === "running" ? "agent-working-highlight" : ""}`}
								role='status'
							>
								{status === "waiting" ? "Waiting for your response" : "Codex is working…"}
							</p>
						)}
						{!readOnly
							&& view?.requests.map((request) => (
								<RequestCard
									key={request.id}
									request={request}
									drafts={drafts}
									busy={busy || readOnly}
									reply={(input) => act("replies", input)}
								/>
							))}
					</div>
				</div>
				{!following && (
					<button
						type='button'
						className={`agent-scroll-latest${unseen ? " agent-scroll-unseen" : ""}`}
						aria-label='Scroll to latest'
						onClick={resumeFollowing}
					>
						<svg
							width='20'
							height='20'
							viewBox='0 0 24 24'
							fill='none'
							stroke='currentColor'
							strokeWidth='1.8'
							strokeLinecap='round'
							strokeLinejoin='round'
							aria-hidden='true'
						>
							<path d='M12 4v16m-6-6 6 6 6-6' />
						</svg>
					</button>
				)}
				{view && !transcriptOnly && (
					<div className='agent-history-footer'>
						{selected && (
							<AgentChanges
								key={view.thread.workspaceId}
								api={api}
								workspaceId={view.thread.workspaceId}
								status={view.thread.status}
								turnId={view.thread.turnId}
							/>
						)}
						<AgentPerformanceStat
							key={view.thread.turnId ?? view.thread.status}
							view={view}
							agentName={agentName}
						/>
						{ticketChat && readOnly && view.contextWindow && (
							<ContextWindow
								{...view.contextWindow}
								compactionThresholdTokens={view.compactionThresholdTokens}
							/>
						)}
					</div>
				)}
			</div>
			{view && !transcriptOnly && feedbackDraft && (
				<PreviewFeedbackCarousel chatId={id} draft={feedbackDraft} disabled={busy || readOnly} />
			)}
			{ticketChat && !readOnly && loadingHistory && !view && !transcriptOnly && <ComposerSkeleton />}
			{view && !transcriptOnly && !(ticketChat && readOnly) && (
				<AgentComposer
					id={id}
					api={api}
					draft={draft}
					disabled={busy || readOnly}
					sendable={Boolean(sendable)}
					attachmentReady={attachmentReady}
					interrupt={
						(ticketChat || projectChat) && active && !readOnly
							? { action: () => act("interrupt", {}), disabled: !view.thread.turnId }
							: undefined
					}
					completions={!readOnly}
					contextWindow={messagePath || projectChat ? view.contextWindow : undefined}
					compactionThresholdTokens={view.compactionThresholdTokens}
					project={
						projectChat && {
							projectName: projectChat.name,
							boundProvider: {
								id: view.thread.providerId,
								name: view.thread.providerName ?? "Session provider",
							},
							selection: execution ?? { settings: view.thread },
							change: (value) => {
								projectChat.selections.set(id, value);
								setExecution(value);
							},
							notice: capacity && projectChat.capacityNotice(capacity),
						}
					}
					change={(value) => {
						setDraft(value);
						drafts?.set(draftKey, value);
					}}
					send={(settings) => {
						const body = (previewFeedback?: AgentPreviewFeedbackInput) => ({
							text: draft,
							...(projectChat ? settings : {}),
							...(previewFeedback ? { previewFeedback } : {}),
							...(steer && status === "running" ? { expectedTurnId: view.thread.turnId } : {}),
						});
						if (!feedbackDraft) {
							act("messages", body(), true);
							return;
						}
						act(
							"messages",
							async () => body(await buildPreviewFeedbackPayload(feedbackDraft)),
							true,
							() => projectChat?.feedback?.clear(feedbackDraft),
						);
					}}
				/>
			)}
		</section>
	);
	return projectChat
		? projectChat.layout(conversation, view?.preview ? heading : undefined, view?.preview)
		: conversation;
};

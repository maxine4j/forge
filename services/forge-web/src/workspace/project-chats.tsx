import type { Project } from "@forge/contracts";
import {
	agentViewSchema,
	projectChatSummariesSchema,
	type AgentView,
	type ProjectChatSummary,
} from "@forge/contracts/agents";
import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { Conversation, type ConversationScroll } from "../agents/agent-chat.tsx";
import { AgentComposer, type ChatExecutionSelection } from "../agents/agent-composer.tsx";
import { subscribeLiveUpdates } from "../api/live-updates.ts";
import { ResourcePoller } from "../api/resource-poller.ts";
import { ProjectChatCapacityError, ProjectChatRecoveryError, type IWorkspaceApi } from "../api/workspace-api.ts";
import { DropdownSurface } from "../dropdown.tsx";
import { NavigationRouter, navigationState, useModalNavigation } from "../navigation/controller.tsx";
import { ToastVisibility } from "../toasts/toasts.tsx";
import { ChatPreview } from "./chat-preview.tsx";
import { ProjectChatRow } from "./chat-row.tsx";
import { clearPreviewFeedbackDraft, usePreviewFeedbackDraft } from "./preview-feedback.tsx";

// Presence acknowledgements are empty 204 bodies; reports are best-effort and never surface errors.
const presenceAcknowledged = { parse: () => undefined };

export const ProjectChats = ({
	project,
	api,
	path,
	visible,
}: {
	project: Project;
	api: IWorkspaceApi;
	path: string;
	visible: boolean;
}) => {
	const location = useLocation();
	const navigate = useNavigate();
	const router = useContext(NavigationRouter);
	const modal = useModalNavigation();
	const search = new URLSearchParams(location.search);
	const chatId = search.get("chat");
	const isDraft = !chatId && search.has("draft");
	const [chats, setChats] = useState<ProjectChatSummary[]>();
	const [archivedChats, setArchivedChats] = useState<ProjectChatSummary[]>([]);
	const [showArchived, setShowArchived] = useState(false);
	const [listError, setListError] = useState("");
	const [draft, setDraft] = useState("");
	const [selection, setSelection] = useState<ChatExecutionSelection>({ settings: {} });
	const [error, setError] = useState<string>();
	const [capacity, setCapacity] = useState<ProjectChatCapacityError>();
	const [sending, setSending] = useState(false);
	const [archiving, setArchiving] = useState<string>();
	const creating = useRef(false);
	const [draftsByChat] = useState(() => new Map<string, Map<string, string>>());
	const [selections] = useState(() => new Map<string, ChatExecutionSelection>());
	const [snapshots] = useState(() => new Map<string, AgentView>());
	const [recoveryNotices] = useState(() => new Map<string, string>());
	const created = useRef(new Map<string, ProjectChatSummary>());
	const presence = useRef<{ viewId?: string; revision: number; queue: Promise<void> }>({
		revision: 0,
		queue: Promise.resolve(),
	});
	const [scrollStates] = useState(() => new Map<string, ConversationScroll>());
	const list = useRef<ResourcePoller<[ProjectChatSummary[], ProjectChatSummary[]]>>(undefined);
	const refreshList = useCallback(() => list.current?.refresh(), []);
	const resource = `projects/${project.id}/chats`;
	useEffect(() => {
		if (!visible) return;
		const poller = new ResourcePoller(
			(signal) =>
				Promise.all([
					api.read(resource, projectChatSummariesSchema, "GET", undefined, signal),
					api.read(`${resource}?archived=true`, projectChatSummariesSchema, "GET", undefined, signal),
				]),
			([values, archived]) => {
				const scoped = values.filter(({ projectId }) => projectId === project.id);
				setArchivedChats(archived.filter(({ projectId }) => projectId === project.id));
				for (const { id } of scoped) created.current.delete(id);
				setChats([...created.current.values(), ...scoped]);
				setListError("");
			},
			setListError,
			{ interval: false, retryInterval: 4000 },
		);
		list.current = poller;
		const unsubscribe = subscribeLiveUpdates("chats", () => poller.refresh());
		poller.refresh();
		return () => {
			unsubscribe();
			poller.stop();
			list.current = undefined;
		};
	}, [api, project.id, resource, visible]);
	// Report active viewing for the selected chat while this page can actually see it, releasing on
	// blur, hide, page exit, chat switch or unmount. Revisions stay monotonic per view so a delayed
	// heartbeat cannot undo a release.
	useEffect(() => {
		if (!visible || !chatId) return;
		const presenceState = presence.current;
		presenceState.viewId ??= crypto.randomUUID();
		const { viewId } = presenceState;
		let focused = document.hasFocus();
		let shown = document.visibilityState === "visible";
		const send = (active: boolean) => {
			const revision = presenceState.revision++;
			presenceState.queue = presenceState.queue
				.catch(() => undefined)
				.then(() =>
					api.read(`agents/${chatId}/view-presence`, presenceAcknowledged, "PUT", {
						viewId,
						revision,
						active,
					}),
				)
				.catch(() => undefined);
		};
		const renew = () => {
			if (focused && shown) send(true);
		};
		renew();
		const timer = window.setInterval(renew, 5000);
		const onBlur = () => {
			focused = false;
			send(false);
		};
		const onFocus = () => {
			focused = true;
			renew();
		};
		const onVisibility = () => {
			shown = document.visibilityState === "visible";
			if (shown) renew();
			else send(false);
		};
		const onPageHide = () => send(false);
		window.addEventListener("blur", onBlur);
		window.addEventListener("focus", onFocus);
		document.addEventListener("visibilitychange", onVisibility);
		window.addEventListener("pagehide", onPageHide);
		return () => {
			window.clearInterval(timer);
			window.removeEventListener("blur", onBlur);
			window.removeEventListener("focus", onFocus);
			document.removeEventListener("visibilitychange", onVisibility);
			window.removeEventListener("pagehide", onPageHide);
			send(false);
		};
	}, [api, chatId, visible]);
	const selected = [...(chats ?? []), ...archivedChats].find(({ id }) => id === chatId);
	// The selected chat's in-memory screenshot feedback draft, keyed by its originating chat.
	const feedbackDraft = usePreviewFeedbackDraft(selected?.id);
	const draftsForChat = (id: string) => {
		const existing = draftsByChat.get(id);
		if (existing) return existing;
		const drafts = new Map<string, string>();
		draftsByChat.set(id, drafts);
		return drafts;
	};
	const selectedDrafts = selected && draftsForChat(selected.id);
	const choose = (id?: string) => {
		const url = id ? `${path}?chat=${encodeURIComponent(id)}` : `${path}?draft=1`;
		if (url === location.pathname + location.search) return;
		void navigate(url);
	};
	const archive = async (id: string) => {
		setArchiving(id);
		setListError("");
		try {
			await api.read(
				`${resource}/${id}/archive`,
				{
					parse(value: unknown) {
						if (!value || typeof value !== "object" || !("archived" in value) || value.archived !== true)
							throw new Error("Invalid archive response.");
						return value;
					},
				},
				"POST",
			);
			created.current.delete(id);
			setChats((current) => current?.filter((chat) => chat.id !== id));
			if (chatId === id) void navigate(path, { replace: true });
			refreshList();
		} catch (failure) {
			setListError(failure instanceof Error ? failure.message : "Could not archive chat.");
		} finally {
			setArchiving(undefined);
		}
	};
	const actions = (id: string) => (
		<DropdownSurface
			label='Chat actions'
			className='chat-actions-trigger'
			showChevron={false}
			disabled={archiving === id}
			trigger={
				<svg width='18' height='18' viewBox='0 0 18 18' fill='currentColor' aria-hidden='true'>
					<circle cx='4' cy='9' r='1.3' />
					<circle cx='9' cy='9' r='1.3' />
					<circle cx='14' cy='9' r='1.3' />
				</svg>
			}
		>
			{(close) => (
				<button
					className='chat-archive-action'
					type='button'
					onClick={() => {
						close();
						void archive(id);
					}}
				>
					Archive chat
				</button>
			)}
		</DropdownSurface>
	);
	const capacityNotice = (failure: ProjectChatCapacityError) => {
		const ticket = failure.conflict.blockingTicket;
		const query = new URLSearchParams(location.search);
		if (ticket) query.set("ticket", ticket.id);
		const url = `${path}?${query}`;
		return (
			<p className='chat-capacity' role='alert'>
				{failure.message}
				{ticket && (
					<>
						{" "}
						View{" "}
						<Link
							to={url}
							onClick={(event) => {
								if (
									event.button !== 0
									|| event.metaKey
									|| event.ctrlKey
									|| event.shiftKey
									|| event.altKey
								)
									return;
								event.preventDefault();
								modal.open("ticket", url);
							}}
						>
							{ticket.key}
						</Link>
						.
					</>
				)}
			</p>
		);
	};
	const create = async (execution: ChatExecutionSelection) => {
		if (!execution.providerId || creating.current) return;
		creating.current = true;
		setSending(true);
		setError(undefined);
		setCapacity(undefined);
		let savedId: string | undefined;
		try {
			const value = await api.read(resource, agentViewSchema, "POST", {
				...execution.settings,
				providerId: execution.providerId,
				text: draft,
			});
			const { id, title, createdAt, status, providerId, providerName } = value.thread;
			savedId = id;
			snapshots.set(id, value);
			const attention = value.requests.length > 0;
			const summary = {
				id,
				projectId: project.id,
				title,
				createdAt,
				status,
				providerId,
				providerName,
				attention,
				working: !attention && ["creating", "running", "waiting", "uncertain"].includes(status),
			};
			created.current.set(id, summary);
			setChats((current) => [summary, ...(current ?? []).filter((entry) => entry.id !== id)]);
		} catch (failure) {
			if (failure instanceof ProjectChatCapacityError) setCapacity(failure);
			else if (failure instanceof ProjectChatRecoveryError) {
				savedId = failure.chatId;
				draftsForChat(savedId).set(savedId, draft);
				selections.set(savedId, execution);
				recoveryNotices.set(savedId, failure.message);
			} else setError(failure instanceof Error ? failure.message : "Could not send message.");
		} finally {
			creating.current = false;
			setSending(false);
		}
		if (savedId) {
			setDraft("");
			setSelection({ settings: {} });
			refreshList();
			const current = router?.state.location ?? location;
			if (
				current.pathname === path
				&& new URLSearchParams(current.search).has("draft")
				&& !navigationState(current).modal
			)
				void navigate(`${path}?chat=${encodeURIComponent(savedId)}`, { replace: true, state: current.state });
		}
	};
	const detail = Boolean(chatId || isDraft);
	return (
		<ToastVisibility value={visible}>
			<div className='project-chats' data-chat-detail={detail}>
				<aside className='project-chat-list' aria-label='Project chats'>
					<button type='button' aria-current={isDraft ? "page" : undefined} onClick={() => choose()}>
						<svg
							width='16'
							height='16'
							viewBox='0 0 24 24'
							fill='none'
							stroke='currentColor'
							strokeWidth='2'
							aria-hidden='true'
						>
							<path d='M12 5v14M5 12h14' />
						</svg>
						New chat
					</button>
					{listError && <p role='status'>{listError}</p>}
					<nav aria-label='Chat sessions'>
						{chats?.map((chat) => (
							<ProjectChatRow
								key={chat.id}
								chat={chat}
								selected={chat.id === chatId}
								actions={actions(chat.id)}
								select={() => choose(chat.id)}
							/>
						))}
					</nav>
					<button
						className='chat-archive-toggle'
						type='button'
						aria-expanded={showArchived}
						onClick={() => setShowArchived(!showArchived)}
					>
						{showArchived ? "Hide archived chats" : "Show archived chats"}
					</button>
					{showArchived && (
						<nav aria-label='Archived chats'>
							{archivedChats.map((chat) => (
								<ProjectChatRow
									key={chat.id}
									chat={chat}
									selected={chat.id === chatId}
									select={() => choose(chat.id)}
								/>
							))}
							{archivedChats.length === 0 && <p>No archived chats.</p>}
						</nav>
					)}
				</aside>
				<div className='project-chat-detail'>
					{visible && selected && (
						<Conversation
							key={selected.id}
							id={selected.id}
							api={api}
							selected
							navigation={
								<h2 className='project-chat-title' title={selected.title}>
									{selected.title}
								</h2>
							}
							headingAction={
								archivedChats.some(({ id }) => id === selected.id) ? undefined : actions(selected.id)
							}
							drafts={selectedDrafts}
							scrollStates={scrollStates}
							snapshots={snapshots}
							notices={
								selectedDrafts?.has(selected.id)
								&& recoveryNotices.has(selected.id) && (
									<p role='status'>{recoveryNotices.get(selected.id)}</p>
								)
							}
							projectChat={{
								name: project.name,
								selections,
								capacityNotice,
								feedback: {
									draft: feedbackDraft,
									clear: (sent) => clearPreviewFeedbackDraft(selected.id, sent),
								},
								layout: (conversation, heading, preview) => (
									<ChatPreview chatId={selected.id} preview={preview} heading={heading}>
										{conversation}
									</ChatPreview>
								),
							}}
						/>
					)}
					{listError && <p role='alert'>{listError}</p>}
					{visible && isDraft && (
						<section className='agent-conversation project-chat-draft' aria-label='New chat conversation'>
							{error && <p role='alert'>{error}</p>}
							<AgentComposer
								id='new-chat'
								api={api}
								draft={draft}
								change={setDraft}
								send={(settings, providerId) => void create({ settings, providerId })}
								disabled={sending}
								sendable
								completions={false}
								project={{
									projectName: project.name,
									selection,
									change: (value) => {
										if (value.providerId !== capacity?.conflict.providerId) setCapacity(undefined);
										setSelection(value);
									},
									notice: capacity && capacityNotice(capacity),
								}}
							/>
						</section>
					)}
					{chatId && !selected && (
						<p role='status'>
							{chats ? "Chat unavailable in this project." : listError || "Loading chats…"}
						</p>
					)}
					{!detail && <p className='chat-empty'>Choose a chat or start a new one.</p>}
				</div>
			</div>
		</ToastVisibility>
	);
};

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
import { ResourcePoller } from "../api/resource-poller.ts";
import { ProjectChatCapacityError, ProjectChatRecoveryError, type IWorkspaceApi } from "../api/workspace-api.ts";
import { NavigationRouter, navigationState, useModalNavigation } from "../navigation/controller.tsx";
import { ToastVisibility } from "../toasts/toasts.tsx";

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
	const [listError, setListError] = useState("");
	const [draft, setDraft] = useState("");
	const [selection, setSelection] = useState<ChatExecutionSelection>({ settings: {} });
	const [error, setError] = useState<string>();
	const [capacity, setCapacity] = useState<ProjectChatCapacityError>();
	const [sending, setSending] = useState(false);
	const creating = useRef(false);
	const [draftsByChat] = useState(() => new Map<string, Map<string, string>>());
	const [selections] = useState(() => new Map<string, ChatExecutionSelection>());
	const [snapshots] = useState(() => new Map<string, AgentView>());
	const [recoveryNotices] = useState(() => new Map<string, string>());
	const created = useRef(new Map<string, ProjectChatSummary>());
	const [scrollStates] = useState(() => new Map<string, ConversationScroll>());
	const list = useRef<ResourcePoller<ProjectChatSummary[]>>(undefined);
	const refreshList = useCallback(() => list.current?.refresh(), []);
	const resource = `projects/${project.id}/chats`;
	useEffect(() => {
		if (!visible) return;
		const poller = new ResourcePoller(
			(signal) => api.read(resource, projectChatSummariesSchema, "GET", undefined, signal),
			(values) => {
				const scoped = values.filter(({ projectId }) => projectId === project.id);
				for (const { id } of scoped) created.current.delete(id);
				setChats([...created.current.values(), ...scoped]);
				setListError("");
			},
			setListError,
			{ interval: 2000 },
		);
		list.current = poller;
		poller.refresh();
		return () => {
			poller.stop();
			list.current = undefined;
		};
	}, [api, project.id, resource, visible]);
	const selected = chats?.find(({ id }) => id === chatId);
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
		const ancestor = navigationState(location).chatList;
		const chatList =
			ancestor?.url === path
				? { ...ancestor, depth: ancestor.depth + 1 }
				: !chatId && !isDraft && !location.search
					? { url: path, depth: 1 }
					: undefined;
		void navigate(url, { state: { chatList } });
	};
	const back = () => {
		const ancestor = navigationState(location).chatList;
		if (ancestor?.url === path) void navigate(-ancestor.depth);
		else void navigate(path, { replace: true });
	};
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
	const mobileBack = (
		<button className='chat-list-back' type='button' onClick={back}>
			Back to chats
		</button>
	);
	return (
		<ToastVisibility value={visible}>
			<div className='project-chats' data-chat-detail={detail}>
				<aside className='project-chat-list' aria-label='Project chats'>
					<button type='button' aria-current={isDraft ? "page" : undefined} onClick={() => choose()}>
						New chat
					</button>
					{listError && <p role='status'>{listError}</p>}
					<nav aria-label='Chat sessions'>
						{chats?.map((chat) => (
							<button
								key={chat.id}
								type='button'
								aria-current={chat.id === chatId ? "page" : undefined}
								className={chat.attention ? "chat-attention" : undefined}
								onClick={() => choose(chat.id)}
							>
								<span>{chat.title}</span>
								{chat.attention ? (
									<span role='img' aria-label='Needs attention' className='chat-attention-dot' />
								) : (
									chat.working && <span role='img' aria-label='Working' className='chat-spinner' />
								)}
							</button>
						))}
					</nav>
				</aside>
				<div className='project-chat-detail'>
					{detail && mobileBack}
					{visible && selected && (
						<Conversation
							key={selected.id}
							id={selected.id}
							api={api}
							changed={refreshList}
							selected
							navigation={<h2 className='project-chat-title'>{selected.title}</h2>}
							drafts={selectedDrafts}
							scrollStates={scrollStates}
							snapshots={snapshots}
							notices={
								selectedDrafts?.has(selected.id)
								&& recoveryNotices.has(selected.id) && (
									<p role='status'>{recoveryNotices.get(selected.id)}</p>
								)
							}
							projectChat={{ name: project.name, selections, capacityNotice }}
						/>
					)}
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

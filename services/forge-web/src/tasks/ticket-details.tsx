import type { AgentView } from "@forge/contracts/agents";
import {
	updateTicketSchema,
	ticketSchema,
	renderTicketPlan,
	ticketReviewAreas,
	ticketReviewAreaLabels,
	ticketReviewMinimumScore,
} from "@forge/contracts/tickets";
import {
	ticketWorkflowSchema,
	ticketCheckpointSchema,
	ticketManualMergeSchema,
	type Ticket,
	type MoveTicket,
	type TicketPriority,
	type TicketWorkflow,
	type EpicSummary,
	type TicketExecutionSettings,
} from "@forge/contracts/tickets";
import { startTransition, useCallback, useEffect, useLayoutEffect, useRef, useState, useId } from "react";
import { useLocation } from "react-router";

import { Conversation } from "../agents/agent-chat.tsx";
import { ComposerSkeleton } from "../agents/agent-composer.tsx";
import { PlanReviewControls } from "../agents/plan-review-controls.tsx";
import { subscribeLiveUpdates } from "../api/live-updates.ts";
import { ResourcePoller } from "../api/resource-poller.ts";
import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownSurface } from "../dropdown.tsx";
import { LoadingSkeleton, PanelSkeleton, SkeletonBar } from "../loading-skeleton.tsx";
import { useDialogDismissal, useModalDraft, useModalNavigation } from "../navigation/controller.tsx";
import { useErrorState, useFailureToast, useToast } from "../toasts/toasts.tsx";
import { AgentAvatar } from "./agent-avatar.tsx";
import { EpicIcon } from "./epic-icon.tsx";
import { InlineTicketDescription, InlineTicketTitle } from "./inline-ticket-fields.tsx";
import { ProjectSelection } from "./project-selection.tsx";
import { TicketAgentSettings } from "./ticket-agent-settings.tsx";
import { TicketChatThreads, useTicketChatThreads } from "./ticket-chat-threads.tsx";
import { TicketCost } from "./ticket-cost.tsx";
import { dependencyRowLabel, TicketDependenciesField, TicketDependencyList } from "./ticket-dependencies.tsx";
import { TicketDiffPanel } from "./ticket-diff.tsx";
import { TicketHistoryTimeline } from "./ticket-history.tsx";
import { quotaWaitDetails, TicketActivityIcon, type TicketActivity } from "./ticket-indicator.tsx";
import { ticketLabels, ticketPriorityLabels } from "./ticket-labels.ts";
import { useTicketDialog, useDockedDismissal, type TicketPresentation } from "./ticket-presentation.tsx";
import { TicketPriorityIcon, TicketPrioritySelection } from "./ticket-priority.tsx";
import { TicketSubtasks } from "./ticket-subtasks.tsx";
import { TicketTextPreview } from "./ticket-text-preview.tsx";

export { ticketLabels } from "./ticket-labels.ts";

const tabLabels = { details: "Details", diff: "Diff", chat: "Chat", history: "History", cost: "Cost" };
const tabs = Object.keys(tabLabels) as TicketTab[];
type TicketTab = keyof typeof tabLabels;
type UpdateTicket = ReturnType<typeof updateTicketSchema.parse>;
const tabIcons: Record<TicketTab, string> = {
	diff: "M8 4v8m-4-4h8M14 16h6",
	history: "M12 3a9 9 0 1 1-9 9M12 7v5l4 2M3 3v6h6",
	details: "M6 3h8l4 4v14H6z M14 3v5h4 M9 12h6 M9 16h6",
	chat: "M4 5h16v11H9l-5 4z",
	cost: "M12 3v18 M16 7H9a2.5 2.5 0 0 0 0 5h6a2.5 2.5 0 0 1 0 5H8",
};
/** Older handoff-loop failures carry no captured limit, so the alert stays readable without one. */
const handoffLoopAlert = (limit?: number): string =>
	limit === undefined
		? "Progression stopped after reaching the configured handoff limit."
		: `Progression stopped after reaching the configured limit of ${limit} consecutive handoff${limit === 1 ? "" : "s"}.`;
export interface TicketReadingState {
	snapshots: Map<string, AgentView>;
	scroll: Map<string, { top: number; follow: boolean }>;
	tab?: TicketTab;
	descriptionDraft?: string;
}

const useTicketSection = (fieldId: string) => {
	const location = useLocation();
	const navigation = useModalNavigation();
	const explicitTab = new URLSearchParams(location.search).get("tab");
	const section = tabs.find((name) => name === explicitTab);
	const [rememberedThread, rememberThread] = useState<string>();
	const [pending, setPending] = useState<{
		key: string;
		modalId: string;
		depth: number;
		tab: TicketTab;
		displayedTab: TicketTab;
		thread?: string;
	}>();
	const showTab = useCallback(
		(tab: TicketTab, displayedTab: TicketTab, thread?: string) => {
			navigation.selectTicketTab(tab, displayedTab);
			document.getElementById(`${fieldId}-tab-${tab}`)?.focus();
			if (thread) {
				navigation.openTicketThread(thread);
				rememberThread(undefined);
			}
		},
		[navigation, fieldId],
	);
	useLayoutEffect(() => {
		const target = pending;
		if (!target || target.key === location.key) return;
		// Release the retained conversation together with the router's tab update.
		startTransition(() => {
			setPending(undefined);
			if (navigation.modal?.id === target.modalId && navigation.modal.depth === target.depth) {
				showTab(target.tab, section ?? target.displayedTab, target.thread);
			}
		});
	}, [location.key, navigation.modal, pending, section, showTab]);
	const setTab = (tab: TicketTab, displayedTab: TicketTab, thread?: string) => {
		const modal = navigation.modal;
		if (modal?.owner !== "ticket" || pending) return;
		if (modal.ticketThread) {
			if (tab === "chat") return;
			rememberThread(modal.ticketThread);
		} else if (tab === "chat" && (thread || displayedTab !== "chat")) {
			thread ??= rememberedThread;
		}
		// Return to the opening entry before leaving a thread. A new tab push
		// then clears the old thread and list from Forward history together.
		const steps = modal.ticketThread ? (modal.previousTicketTab ? 2 : 1) : Number(tab === modal.previousTicketTab);
		if (steps) {
			setPending({
				key: location.key,
				modalId: modal.id,
				depth: modal.depth - steps,
				tab,
				displayedTab,
				thread,
			});
			navigation.back(steps);
		} else startTransition(() => showTab(tab, displayedTab, thread));
	};
	let ticketModal = navigation.modal;
	while (ticketModal && ticketModal.owner !== "ticket") ticketModal = ticketModal.parent.state.modal;
	// Keep the conversation mounted during tab changes so in-flight actions and
	// transcript state survive the intermediate history traversal.
	const retainedThread = section !== "chat" || pending ? (pending?.thread ?? rememberedThread) : undefined;
	return { section, setTab, selectedThread: ticketModal?.ticketThread ?? retainedThread };
};

const ticketPanel = (fieldId: string, tab: TicketTab, name: TicketTab) => ({
	id: `${fieldId}-panel-${name}`,
	role: "tabpanel",
	"aria-labelledby": `${fieldId}-tab-${name}`,
	hidden: tab !== name,
	tabIndex: 0,
});

const TicketSections = ({
	fieldId,
	tab,
	setTab,
}: {
	fieldId: string;
	tab: TicketTab;
	setTab: (tab: TicketTab) => void;
}) => (
	<div className='ticket-sections-row'>
		<div role='tablist' aria-label='Ticket sections' className='section-tabs'>
			{tabs.map((name, index) => (
				<button
					key={name}
					type='button'
					role='tab'
					id={`${fieldId}-tab-${name}`}
					aria-controls={`${fieldId}-panel-${name}`}
					aria-selected={tab === name}
					tabIndex={tab === name ? 0 : -1}
					onClick={() => setTab(name)}
					onKeyDown={(event) => {
						const adjacent = {
							ArrowLeft: index - 1,
							ArrowRight: index + 1,
							Home: 0,
							End: tabs.length - 1,
						};
						const next = adjacent[event.key as keyof typeof adjacent];
						if (typeof next !== "number") return;
						event.preventDefault();
						setTab(tabs.at((next + tabs.length) % tabs.length)!);
					}}
				>
					<svg
						width='15'
						height='15'
						viewBox='0 0 24 24'
						fill='none'
						stroke='currentColor'
						strokeWidth='1.75'
						strokeLinecap='round'
						strokeLinejoin='round'
						aria-hidden='true'
					>
						<path d={tabIcons[name]} />
					</svg>
					{tabLabels[name]}
				</button>
			))}
		</div>
	</div>
);

const TicketChatLoading = () => (
	<div className='agent-conversation'>
		<div className='agent-history'>
			<div className='agent-chat-notices'>
				<p role='status'>Loading history…</p>
			</div>
		</div>
		<ComposerSkeleton />
	</div>
);

const TicketSectionLoading = ({ tab }: { tab: TicketTab }) => {
	if (tab === "chat") return <TicketChatLoading />;
	if (tab !== "details") return <PanelSkeleton label={`Loading ticket ${tab}`} layout='rows' count={3} />;
	return (
		<LoadingSkeleton label='Loading ticket'>
			<div className='ticket-description-placeholder skeleton-lines'>
				<SkeletonBar width='6rem' />
				<SkeletonBar width='90%' />
				<SkeletonBar width='62%' />
			</div>
		</LoadingSkeleton>
	);
};

export const TicketPending = ({
	presentation,
	ticketId,
	rememberedTab,
	error,
	close,
}: {
	presentation: TicketPresentation;
	ticketId: string;
	rememberedTab?: TicketTab;
	error?: string;
	close: () => void;
}) => {
	const dialog = useRef<HTMLDialogElement>(null);
	const fieldId = useId();
	const { section, setTab } = useTicketSection(fieldId);
	const tab = section ?? rememberedTab ?? "details";
	useTicketDialog(dialog, presentation);
	const dismissal = useDialogDismissal(false);
	useDockedDismissal(presentation, false);
	return (
		<dialog
			ref={dialog}
			className={`ticket-details ticket-dialog ticket-${presentation}`}
			aria-label='Ticket'
			{...dismissal}
			onKeyDown={presentation === "docked" ? undefined : dismissal.onKeyDown}
		>
			<div className='ticket-details-heading'>
				<div className='ticket-details-key-row'>
					{!error && (
						<>
							<span className='ticket-epic-placeholder' aria-hidden='true'>
								<EpicIcon />
								<SkeletonBar width='3.5rem' />
							</span>
							<span className='ticket-breadcrumb-divider' aria-hidden='true'>
								/
							</span>
						</>
					)}
					<h2>
						<span className='ticket-type' aria-hidden='true'>
							✓
						</span>
						<span className='ticket-key-label'>{ticketId}</span>
					</h2>
				</div>
				<div className='ticket-details-actions'>
					<DropdownSurface
						label='Ticket actions'
						disabled
						trigger='⋯'
						showChevron={false}
						className='ticket-actions-trigger'
					>
						{() => null}
					</DropdownSurface>
					<button type='button' aria-label='Close ticket' onClick={close}>
						✕
					</button>
				</div>
			</div>
			{error ? (
				<p role='status'>{error}</p>
			) : (
				<>
					<div className='ticket-title ticket-title-placeholder' aria-hidden='true'>
						<SkeletonBar width='min(75%, 22rem)' />
					</div>
					<TicketSections fieldId={fieldId} tab={tab} setTab={(target) => setTab(target, tab)} />
					{tabs.map((name) => (
						<div
							key={name}
							className={name === "chat" ? "ticket-chat" : "ticket-fields"}
							{...ticketPanel(fieldId, tab, name)}
						>
							{tab === name && <TicketSectionLoading tab={name} />}
						</div>
					))}
				</>
			)}
		</dialog>
	);
};

export const TicketDetails = ({
	presentation,
	ticket,
	api,
	busy,
	close,
	archive,
	save,
	move,
	refreshBoard,
	drafts,
	reading,
	epics,
	openEpic,
	setParent,
	setPriority,
	tickets,
}: {
	presentation: TicketPresentation;
	ticket: Ticket;
	api: IWorkspaceApi;
	busy: boolean;
	close: () => void;
	archive: () => Promise<void>;
	save: (input: UpdateTicket) => Promise<void>;
	move: (id: string, input: MoveTicket) => Promise<void>;
	setParent: (epicId: string | null) => Promise<void>;
	setPriority: (priority: TicketPriority) => Promise<void>;
	refreshBoard: () => void;
	drafts: Map<string, string>;
	reading: Map<string, TicketReadingState>;
	epics: EpicSummary[];
	openEpic: (id: string) => void;
	tickets: Ticket[];
}) => {
	const { notify } = useToast();
	const navigation = useModalNavigation();
	const location = useLocation();
	const archived = !!ticket.archivedAt;
	const dialog = useRef<HTMLDialogElement>(null);
	const [state] = useState<TicketReadingState>(() => {
		const saved: TicketReadingState = reading.get(ticket.id) ?? {
			snapshots: new Map<string, AgentView>(),
			scroll: new Map(),
		};
		reading.set(ticket.id, saved);
		return saved;
	});
	const snapshots = state.snapshots;
	const archiveDialog = useRef<HTMLDialogElement>(null);
	const returnDialog = useRef<HTMLDialogElement>(null);
	const returning = useRef(false);
	const [returnPending, setReturnPending] = useState(false);
	const fieldId = useId();
	const { section, setTab, selectedThread } = useTicketSection(fieldId);
	const poller = useRef<ResourcePoller<TicketWorkflow> | undefined>(undefined);
	const [job, setJob] = useState<TicketWorkflow>();
	const chatPanel = useRef<HTMLDivElement>(null);
	const backToThreads = useRef<HTMLButtonElement>(null);
	const focusThread = useRef<string>(undefined);
	const lastThread = useRef<string>(undefined);
	const [workflowUnavailable, setWorkflowUnavailable] = useState(false);
	const [feedbackPending, setFeedbackPending] = useState(false);
	const [utility, setUtility] = useState<{ pending?: string; success?: string; error?: string }>({});
	const [acting, setActing] = useState(false);
	const [recoveryRevision, setRecoveryRevision] = useState(0);
	const dismissal = useDialogDismissal(busy || acting || returnPending);
	const archiveDismissal = useDialogDismissal(busy);
	const returnDismissal = useDialogDismissal(returnPending || busy);
	const actionPending = useRef(false);
	const [titleDraft, setTitleDraft] = useState<string>();
	const [titleError, setTitleError] = useErrorState();
	const editTitle = useRef<HTMLButtonElement>(null);
	const titleInput = useRef<HTMLInputElement>(null);
	const restoreTitleFocus = useRef(false);
	const [descriptionDraft, setDescriptionDraft] = useState(state.descriptionDraft);
	const release = useModalDraft(
		(titleDraft !== undefined && titleDraft !== ticket.title)
			|| (descriptionDraft !== undefined && descriptionDraft !== ticket.description),
		busy || acting || returnPending,
		() => {
			setTitleDraft(undefined);
			setDescriptionDraft(undefined);
			Object.assign(state, { descriptionDraft: undefined });
		},
		"ticket",
	);
	useEffect(() => {
		if (navigation.modal?.owner === "archive") archiveDialog.current?.showModal();
		else archiveDialog.current?.close();
		if (navigation.modal?.owner === "return") returnDialog.current?.showModal();
		else returnDialog.current?.close();
	}, [navigation.modal?.owner]);
	const [pendingProject, setPendingProject] = useState<string>();
	const [, setScopeError] = useErrorState();
	const [, setParentError] = useErrorState();
	const editDescription = useRef<HTMLDivElement>(null);
	const descriptionInput = useRef<HTMLTextAreaElement>(null);
	const restoreDescriptionFocus = useRef(false);
	const resetting = ticket.resetting || job?.state === "resetting";
	const editable = !archived && !resetting && ticket.status === "backlog";
	const [pendingPriority, setPendingPriority] = useState<TicketPriority>();
	const [, setPriorityError] = useErrorState();
	const priorityEditable = !archived && !resetting && ticket.status !== "done";
	const changePriority = (value: TicketPriority) => {
		if (value === ticket.priority || !priorityEditable || busy) return;
		setPriorityError("");
		setPendingPriority(value);
		void setPriority(value)
			.catch((err: unknown) =>
				setPriorityError(err instanceof Error ? err.message : "Cannot save priority. Retry."),
			)
			.finally(() => setPendingPriority(undefined));
	};
	const parentId = ticket.epicId ?? null;
	const epic = epics.find(({ id }) => id === parentId);
	const saveScope = async (changes: Partial<UpdateTicket>) => {
		if (!editable || busy) return false;
		setScopeError("");
		try {
			await save(
				updateTicketSchema.parse({
					title: ticket.title,
					description: ticket.description,
					projectId: ticket.projectId,
					...changes,
				}),
			);
			return true;
		} catch (err) {
			setScopeError(err instanceof Error ? err.message : "Cannot save ticket. Retry.");
			return false;
		}
	};
	const chooseEpic = (id: string | null) => {
		if (id === parentId) return;
		setParentError("");
		void setParent(id).catch((err: unknown) =>
			setParentError(err instanceof Error ? err.message : "Cannot save epic. Retry."),
		);
	};
	const dependencies = ticket.dependencyIds ?? [];
	const unfinishedDependencies =
		ticket.status === "todo"
			? dependencies.filter((id) => {
					const dependency = tickets.find((value) => value.id === id);
					return !dependency || dependency.status !== "done";
				})
			: [];
	const changeProject = async (id: string) => {
		setPendingProject(id);
		await saveScope({ projectId: id, ...(epic && epic.projectId !== id ? { epicId: null } : {}) });
		setPendingProject(undefined);
	};
	const editingDescription = editable && descriptionDraft !== undefined;
	useEffect(() => {
		if (editingDescription) descriptionInput.current?.focus();
	}, [editingDescription]);
	useEffect(() => {
		if (!editingDescription && !busy && restoreDescriptionFocus.current) {
			restoreDescriptionFocus.current = false;
			editDescription.current?.focus();
		}
	}, [editingDescription, busy]);
	const finishDescriptionEdit = () => {
		restoreDescriptionFocus.current = true;
		setDescriptionDraft(undefined);
		setScopeError("");
	};
	const saveDescription = async () => {
		if (!editingDescription || busy) return;
		if (descriptionDraft === ticket.description || (await saveScope({ description: descriptionDraft }))) {
			finishDescriptionEdit();
		}
	};
	Object.assign(state, { descriptionDraft, ...(section ? { tab: section } : {}) });
	const editingTitle = editable && titleDraft !== undefined;
	useEffect(() => {
		if (editingTitle) titleInput.current?.focus();
		else if (!busy && restoreTitleFocus.current) {
			restoreTitleFocus.current = false;
			editTitle.current?.focus();
		}
	}, [editingTitle, busy]);
	const finishTitleEdit = () => {
		restoreTitleFocus.current = true;
		setTitleError("");
		setTitleDraft(undefined);
	};
	const saveTitle = async () => {
		if (!editingTitle || busy) return;
		const input = updateTicketSchema.safeParse({
			title: titleDraft,
			description: ticket.description,
			projectId: ticket.projectId,
		});
		if (!input.success) {
			setTitleError("Enter a title up to 120 characters.");
			titleInput.current?.focus();
			return;
		}
		if (input.data.title === ticket.title) {
			finishTitleEdit();
			return;
		}
		setTitleError("");
		try {
			await save(input.data);
			finishTitleEdit();
		} catch (err) {
			setTitleError(err instanceof Error ? err.message : "Cannot save title. Retry.");
		}
	};
	const settingsKey = JSON.stringify(ticket.executionSettings);
	const [observedSettings, setObservedSettings] = useState(settingsKey);
	const [savedSettings, setSavedSettings] = useState<TicketExecutionSettings>();
	const [pendingSettings, setPendingSettings] = useState<TicketExecutionSettings>();
	if (observedSettings !== settingsKey) {
		setObservedSettings(settingsKey);
		setSavedSettings(undefined);
	}
	const settings = pendingSettings ?? savedSettings ?? ticket.executionSettings ?? {};
	const [, setError] = useErrorState();
	const [, setMoveError] = useErrorState();
	const [savingSettings, setSavingSettings] = useState(false);
	const [, setSettingsError] = useErrorState();
	const settingsLocked = archived || savingSettings || !!resetting;
	const settingsDisabled = settingsLocked || ticket.status !== "backlog";
	const saveSettings = (value: TicketExecutionSettings) => {
		const next = { ...settings, ...value };
		if (value.workflowPreset) delete next.skipPlanning;
		setSettingsError("");
		setSavingSettings(true);
		setPendingSettings(next);
		void api
			.read(`tickets/${ticket.id}/settings`, ticketSchema, "PATCH", next)
			.then((updated) => {
				setSavedSettings(updated.executionSettings ?? {});
				refreshBoard();
			})
			.catch((err: unknown) =>
				setSettingsError(err instanceof Error ? err.message : "Cannot save execution settings."),
			)
			.finally(() => {
				setPendingSettings(undefined);
				setSavingSettings(false);
			});
	};
	const changeSettings = (value: TicketExecutionSettings) => {
		if (settingsDisabled) return;
		saveSettings(value);
	};
	// An in-progress ticket may hand implementation to another Agent while no turn is running.
	const changeImplementer = (value: TicketExecutionSettings) => {
		if (settingsLocked || ticket.status !== "in-progress") return;
		saveSettings(value);
	};
	const [, setArchiveError] = useErrorState();
	const [refresh] = useState(() => () => poller.current?.refresh());
	useEffect(refresh, [refresh, ticket.status, ticket.canReturnToBacklog]);
	useTicketDialog(dialog, presentation);
	useDockedDismissal(presentation, busy || acting || returnPending);
	useEffect(() => {
		const resource = new ResourcePoller(
			(signal) => api.read(`tickets/${ticket.id}/workflow`, ticketWorkflowSchema, "GET", undefined, signal),
			(value) => {
				setJob(value);
				setWorkflowUnavailable(false);
				setError("");
			},
			(message) => {
				setWorkflowUnavailable(true);
				setError(message);
			},
			{ interval: false, retryInterval: 4000, notifyAfterReadFailures: 3 },
		);
		poller.current = resource;
		const unsubscribe = subscribeLiveUpdates("workflow", () => resource.refresh());
		resource.refresh();
		return () => {
			unsubscribe();
			resource.stop();
			poller.current = undefined;
		};
	}, [api, ticket.id, setError]);
	const currentId =
		job?.phase === "planning" ? job.plannerId : job?.phase === "code-review" ? job.reviewerId : job?.implementerId;
	const plan = job?.plan;
	const selectedPlan = !!selectedThread && selectedThread === (plan?.sourceThreadId ?? job?.plannerId);
	const currentSelection =
		!!selectedThread
		&& selectedThread === currentId
		&& !archived
		&& ticket.status === "in-progress"
		&& !workflowUnavailable;
	const actionable =
		currentSelection && job?.phase !== "code-review" && !["resetting", "merge-queued"].includes(job!.state);
	const review = job?.review;
	const reviewEnabled = settings.reviewEnabled === true;
	const reviewStatuses: Partial<Record<TicketWorkflow["state"], string>> = {
		queued: "Review queued",
		dispatching: "Starting review…",
		running: "Review in progress",
		failed: "Review needs attention",
		uncertain: "Review needs reconciliation",
	};
	const reviewStatus = job?.phase === "code-review" ? reviewStatuses[job.state] : undefined;
	const planMarkdown = plan?.structured ? renderTicketPlan(plan.structured) : plan?.text;
	const reviewPlan =
		ticket.status === "in-progress"
		&& job?.phase === "planning"
		&& (job.state === "idle" || job.state === "failed")
		&& !job.approvedRevision
		&& !feedbackPending
			? plan
			: undefined;
	const tab =
		section
		?? state.tab
		?? (currentId || job?.plannerId || job?.previousImplementerIds?.length || job?.state === "queued"
			? "chat"
			: "details");
	const { threads, unavailable: threadsUnavailable } = useTicketChatThreads(
		api,
		ticket.id,
		tab === "chat" && !selectedThread,
	);
	useLayoutEffect(() => {
		const previousThread = lastThread.current;
		lastThread.current = selectedThread;
		if (tab !== "chat") return;
		if (selectedThread && selectedThread !== previousThread) backToThreads.current?.focus();
		if (!selectedThread) {
			focusThread.current = previousThread ?? focusThread.current;
			if (!focusThread.current) return;
			const row = chatPanel.current?.querySelector<HTMLButtonElement>(
				`[data-thread-id="${CSS.escape(focusThread.current)}"]`,
			);
			if (row) {
				row.focus();
				focusThread.current = undefined;
			}
		}
	}, [selectedThread, tab, threads]);
	useEffect(() => {
		if (section || !job || navigation.modal?.owner !== "ticket") return;
		const next = new URLSearchParams(location.search);
		next.set("tab", tab);
		navigation.select(`${location.pathname}?${next}${location.hash}`, true, location.key);
	}, [section, job, tab, location.pathname, location.search, location.hash, location.key, navigation]);
	const panel = (name: TicketTab) => ticketPanel(fieldId, tab, name);
	const steering = !!job && ["implementation", "rebase"].includes(job.phase) && job.state === "running";
	useFailureToast(job?.resetError);
	useFailureToast(
		job?.state === "setup-failed"
			? job.providerSelectionError
				? "Select an available agent in Agent Settings, then retry setup."
				: "Agent setup failed."
			: undefined,
	);
	const blocked =
		!job
		|| job.phase === "code-review"
		|| (!steering && !["idle", "failed"].includes(job.state))
		|| ticket.status !== "in-progress";
	const implementation = job?.approvedRevision ? (
		<div className='ticket-implementation-divider' role='separator' aria-label='Plan approved · Implementation'>
			Plan approved · Implementation
			{["queued", "dispatching", "setup-failed"].includes(job.state) && (
				<p role='status'>Implementation: {job.state}</p>
			)}
		</div>
	) : undefined;
	const canReturn = !archived && !!ticket.canReturnToBacklog && !resetting;
	const returnToBacklog = async () => {
		if (!canReturn || busy || returning.current) return;
		returning.current = true;
		setReturnPending(true);
		setMoveError("");
		try {
			await move(ticket.id, { status: "backlog" });
			release(true);
			await navigation.completeConfirmation();
		} catch (err) {
			setMoveError(err instanceof Error ? err.message : "Cannot move ticket.");
		} finally {
			returning.current = false;
			setReturnPending(false);
			refresh();
		}
	};
	const canQueueMerge =
		ticket.status === "in-progress"
		&& !job?.contextFailure
		&& !job?.completionFailure
		&& job?.resultSha
		&& ((job.phase === "review" && job.state === "idle") || (job.state === "failed" && job.mergeRetryEligible));
	const mutate = (operation: () => Promise<TicketWorkflow | void>) => {
		if (archived || actionPending.current || !poller.current) return;
		actionPending.current = true;
		setActing(true);
		setError("");
		void poller.current
			.mutate(async () => {
				const updated = await operation();
				refreshBoard();
				return updated;
			})
			.finally(() => {
				actionPending.current = false;
				setActing(false);
			});
	};
	const act = (path: string, body: unknown, onSuccess?: () => void) =>
		mutate(async () => {
			const updated = await api.read(`tickets/${ticket.id}/${path}`, ticketWorkflowSchema, "POST", body);
			onSuccess?.();
			return updated;
		});
	const utilsUnavailable = archived || ticket.status !== "in-progress" || !!resetting || !job?.workspaceId;
	const utilsBusy = busy || acting || returnPending || savingSettings || feedbackPending;
	const utilsDisabled = !!utilsUnavailable || utilsBusy || !!job?.cleanupPending;
	const returnAvailable = canReturn && !busy && !acting && !returnPending;
	const archiveAvailable = !archived && !busy && !acting && !resetting;
	const runUtility = (action: "commit-checkpoint" | "merge-into-main") => {
		if (utilsDisabled || actionPending.current || !poller.current) return;
		const checkpoint = action === "commit-checkpoint";
		if (
			!window.confirm(
				checkpoint
					? "Commit a checkpoint of all changes, including non-ignored untracked files?"
					: reviewEnabled
						? "Bypass pre-merge review, merge committed work into local main, and mark this ticket Done?"
						: "Merge committed work into local main and mark this ticket Done?",
			)
		)
			return;
		setUtility({ pending: checkpoint ? "Committing checkpoint…" : "Merging branch…" });
		mutate(async () => {
			const path = `tickets/${ticket.id}/${action}`;
			try {
				if (checkpoint) {
					const result = await api.read(path, ticketCheckpointSchema, "POST", {});
					setUtility({
						success: `${result.outcome === "committed" ? "Checkpoint committed" : "Checkpoint unchanged"} · ${result.sha}`,
					});
					return;
				}
				const result = await api.read(path, ticketManualMergeSchema, "POST", {});
				setUtility({ success: `Merged into main · ${result.sha}` });
				return result.workflow;
			} catch (err) {
				setUtility({ error: err instanceof Error ? err.message : "Request failed. Try again." });
				throw err;
			}
		});
	};
	const approvePlan = !archived && reviewPlan && (
		<PlanReviewControls busy={acting} approve={() => act("approve", { revision: reviewPlan.revision })} />
	);
	const headerActivity: Partial<Record<TicketWorkflow["state"], TicketActivity>> = {
		running: "working",
		dispatching: "working",
		queued: "queued",
		failed: "failed",
		"setup-failed": "failed",
		"quota-wait": "pending",
	};
	const activity = job && headerActivity[job.state];
	const chatAlerts = (
		<>
			{job?.executionError && <p role='alert'>{job.executionError}</p>}
			{job?.state === "quota-wait" && <p role='alert'>{quotaWaitDetails(job.quotaWait?.windows)}</p>}
			{job?.completionFailure && (
				<p role='alert'>
					{
						{
							incomplete: "The implementer reported that the assignment is incomplete.",
							"invalid-report": "The implementer did not provide a valid completion report.",
							"handoff-loop": handoffLoopAlert(job.handoffFailureLimit),
						}[job.completionFailure]
					}{" "}
					Review the conversation and send guidance to continue.
				</p>
			)}
			{job?.contextFailure && (
				<p role='alert'>
					{
						{
							telemetry: "Context telemetry was unavailable.",
							headroom: "There was not enough context remaining to request another report.",
							checkpoint:
								"The worktree checkpoint could not be verified under the earlier handoff rules.",
							report: "The completion or handoff report was missing or invalid.",
							"no-progress": "An earlier handoff was blocked by a checkpoint requirement.",
						}[job.contextFailure]
					}{" "}
					Review the worktree and send retry guidance in Chat to continue.
				</p>
			)}
		</>
	);
	return (
		<dialog
			ref={dialog}
			className={`ticket-details ticket-dialog ticket-${presentation}`}
			aria-labelledby='ticket-details-title'
			{...dismissal}
			onKeyDown={presentation === "docked" ? undefined : dismissal.onKeyDown}
		>
			<div className='ticket-details-heading'>
				<div>
					<div className='ticket-details-key-row'>
						{parentId && (
							<>
								<button
									type='button'
									className='ticket-epic-link'
									title={epic ? `${epic.id} · ${epic.title}` : parentId}
									disabled={busy}
									onClick={() => openEpic(parentId)}
								>
									<EpicIcon />
									<span>{parentId}</span>
								</button>
							</>
						)}
						<Dropdown
							aria-label={parentId ? "Change epic" : "Add epic"}
							className={
								parentId ? "ticket-epic-trigger ticket-epic-trigger-icon" : "ticket-epic-trigger"
							}
							emptyLabel='No epics available.'
							disabled={busy}
							value={parentId ?? ""}
							onChange={(id) => chooseEpic(id || null)}
							trigger={parentId ? "" : "+ Add"}
							options={[
								...epics
									.filter(
										(epic) =>
											(epic.projectId === ticket.projectId && !epic.archivedAt)
											|| epic.id === parentId,
									)
									.map(({ id, title }) => ({
										value: id,
										label: `${id} · ${title}`,
										matchingLabel: `${id}\n${title}`,
										icon: <EpicIcon />,
									})),
								...(parentId
									? [{ value: "", label: "Remove epic", matchingLabel: "Remove epic" }]
									: []),
							]}
						/>
						<span className='ticket-breadcrumb-divider' aria-hidden='true'>
							/
						</span>
						<h2 id='ticket-details-title'>
							<span
								className={`ticket-type ${ticket.status === "done" ? "ticket-complete" : ""}`}
								aria-hidden='true'
							>
								✓
							</span>
							<span className='ticket-key-label'>{ticket.id}</span>
						</h2>
						<span
							role='group'
							aria-label='Status'
							className={`ticket-status-pill ticket-status-${ticket.status}`}
						>
							{ticketLabels[ticket.status]}
						</span>
					</div>
				</div>
				<span className='ticket-details-status' role='status'>
					{resetting ? (
						job?.resetStage === "cleanup" ? (
							"Removing abandoned work…"
						) : (
							"Stopping ticket agents…"
						)
					) : reviewPlan ? (
						"Plan ready for review"
					) : reviewStatus ? (
						reviewStatus
					) : job?.mergeCheck ? (
						`Required merge check ${job.mergeCheck.state}`
					) : job?.state === "merge-queued" ? (
						"Queued to merge"
					) : activity ? (
						<TicketActivityIcon activity={activity} />
					) : (
						(job?.state ?? "Loading")
					)}
				</span>
				{ticket.assignee && (
					<AgentAvatar
						colour={ticket.assignee.avatarColour}
						symbol={ticket.assignee.avatarSymbol}
						name={ticket.assignee.name}
					/>
				)}
				<div className='ticket-details-actions'>
					<DropdownSurface
						label='Ticket actions'
						disabled={utilsDisabled && !returnAvailable && !archiveAvailable}
						trigger='⋯'
						showChevron={false}
						className='ticket-actions-trigger'
					>
						{(closeActions) => (
							<>
								{!utilsDisabled && (
									<>
										<button
											className='dropdown-option'
											type='button'
											onClick={() => {
												closeActions(true);
												runUtility("commit-checkpoint");
											}}
										>
											Commit checkpoint
										</button>
										<button
											className='dropdown-option'
											type='button'
											onClick={() => {
												closeActions(true);
												runUtility("merge-into-main");
											}}
										>
											Merge branch into main
										</button>
									</>
								)}
								{returnAvailable && (
									<button
										className='dropdown-option'
										type='button'
										onClick={() => {
											closeActions(true);
											setMoveError("");
											navigation.open("return");
										}}
									>
										Return to backlog
									</button>
								)}
								{archiveAvailable && (
									<button
										className='dropdown-option'
										type='button'
										onClick={() => {
											closeActions(true);
											setArchiveError("");
											navigation.open("archive");
										}}
									>
										Archive ticket
									</button>
								)}
							</>
						)}
					</DropdownSurface>
					<button type='button' aria-label='Close ticket' disabled={busy} onClick={close}>
						✕
					</button>
				</div>
			</div>
			<InlineTicketTitle
				value={ticket.title}
				draft={titleDraft}
				editable={editable}
				busy={busy}
				trigger={editTitle}
				input={titleInput}
				change={setTitleDraft}
				save={() => void saveTitle()}
				discard={finishTitleEdit}
				invalid={!!titleError}
			/>
			{archived && <small>Archived · Read only</small>}
			{job?.mergeCheck?.reason && <p role='alert'>{job.mergeCheck.reason}</p>}

			<dialog
				ref={archiveDialog}
				className='ticket-dialog ticket-archive-dialog'
				aria-labelledby={`${fieldId}-archive-title`}
				aria-describedby={`${fieldId}-archive-description`}
				{...archiveDismissal}
			>
				<h2 id={`${fieldId}-archive-title`}>Archive {ticket.id}?</h2>
				<p id={`${fieldId}-archive-description`}>
					This removes the ticket from the task board and keeps its details and history.
				</p>

				<div className='ticket-dialog-actions'>
					<button type='button' disabled={busy} onClick={navigation.dismiss}>
						Cancel
					</button>
					<button
						type='button'
						className='primary'
						disabled={busy}
						onClick={() => {
							setArchiveError("");
							void archive()
								.then(async () => {
									release();
									await navigation.completeConfirmation("ticket");
								})
								.catch((err: unknown) =>
									setArchiveError(err instanceof Error ? err.message : "Cannot archive ticket."),
								);
						}}
					>
						{busy ? "Archiving…" : "Archive"}
					</button>
				</div>
			</dialog>
			<dialog
				ref={returnDialog}
				className='ticket-dialog ticket-archive-dialog'
				aria-labelledby={`${fieldId}-return-title`}
				aria-describedby={`${fieldId}-return-description`}
				{...returnDismissal}
			>
				<h2 id={`${fieldId}-return-title`}>Return {ticket.id} to backlog?</h2>
				<p id={`${fieldId}-return-description`}>
					This stops ticket execution and removes its execution worktree and unmerged branch. Scope, settings
					and the latest saved plan are preserved.
				</p>

				<div className='ticket-dialog-actions'>
					<button type='button' disabled={returnPending} onClick={navigation.dismiss}>
						Cancel
					</button>
					<button
						type='button'
						className='primary'
						disabled={!canReturn || busy || returnPending}
						onClick={() => void returnToBacklog()}
					>
						{returnPending ? "Returning…" : "Return to backlog"}
					</button>
				</div>
			</dialog>
			<TicketSections fieldId={fieldId} tab={tab} setTab={(target) => setTab(target, tab)} />
			{job?.resetError && (
				<div className='ticket-recovery'>
					<button type='button' disabled={acting} onClick={() => act("reconcile", {})}>
						Retry cleanup
					</button>
				</div>
			)}

			{job?.state === "uncertain" && (
				<div className='ticket-recovery'>
					<button
						type='button'
						disabled={archived || acting}
						onClick={() => act("reconcile", {}, () => setRecoveryRevision((revision) => revision + 1))}
					>
						Reconcile execution
					</button>
				</div>
			)}
			{job?.state === "setup-failed" && (
				<div className='ticket-recovery'>
					<button type='button' disabled={archived || acting} onClick={() => act("reconcile", {})}>
						Retry setup
					</button>
				</div>
			)}
			{canQueueMerge && (
				<button type='button' disabled={archived || acting} onClick={() => act("merge", {})}>
					{reviewEnabled && job.state === "failed" ? "Retry merge" : "Queue merge"}
				</button>
			)}
			<div className='ticket-fields' {...panel("details")}>
				{job?.executionError && <p role='alert'>{job.executionError}</p>}
				<InlineTicketDescription
					markdown
					value={ticket.description}
					draft={descriptionDraft}
					editable={editable}
					busy={busy}
					trigger={editDescription}
					input={descriptionInput}
					change={setDescriptionDraft}
					save={() => void saveDescription()}
					discard={finishDescriptionEdit}
				/>
				{review && (
					<fieldset className='ticket-detail-section'>
						<legend>Review</legend>
						<p>
							<strong>{review.outcome === "approve" ? "Approved" : "Changes requested"}</strong>
							{review.superseded && " · Superseded"}
						</p>
						<p>
							Commit <code title={review.candidateSha}>{review.candidateSha.slice(0, 12)}</code>
						</p>
						{ticketReviewAreas.map((key) => (
							<div key={key} style={{ overflowWrap: "anywhere" }}>
								<h3>
									{ticketReviewAreaLabels[key]} · {review.reviewAreas[key].score}/100
									{review.findings
										&& review.reviewAreas[key].score < ticketReviewMinimumScore
										&& ` · Below minimum of ${ticketReviewMinimumScore}`}
								</h3>
								<p>{review.reviewAreas[key].summary}</p>
							</div>
						))}
						{!!review.findings?.length && (
							<ul aria-label='Review findings'>
								{review.findings.map(({ area, severity, disposition, summary }, index) => (
									<li key={index} style={{ overflowWrap: "anywhere" }}>
										<strong>
											{ticketReviewAreaLabels[area]} · {severity} ·{" "}
											{disposition === "blocking" ? "Blocking" : "Advisory"}
										</strong>
										<p>{summary}</p>
									</li>
								))}
							</ul>
						)}
					</fieldset>
				)}
				{plan && (
					<div className='ticket-plan-box'>
						<fieldset className='ticket-detail-section ticket-plan-section'>
							<legend>Plan</legend>
							<button
								type='button'
								className='ticket-plan-copy'
								onClick={async () => {
									try {
										await navigator.clipboard.writeText(planMarkdown!);
										notify("Plan copied.", "success");
									} catch {
										notify("Could not copy plan.");
									}
								}}
							>
								Copy plan
							</button>
							{!archived && ticket.status === "backlog" && (
								<div>
									<button
										type='button'
										disabled={acting || busy || !!resetting}
										onClick={() => act("clear-plan", {})}
									>
										Clear plan
									</button>
								</div>
							)}
							<div className='ticket-plan-markdown'>
								<TicketTextPreview text={planMarkdown!} />
							</div>
							{approvePlan && (
								<div className='ticket-plan-actions'>
									<button
										type='button'
										onClick={() => {
											if (!job?.plannerId) return;
											setTab("chat", tab, job.plannerId);
										}}
										disabled={!job?.plannerId}
									>
										Request changes
									</button>
									{approvePlan}
								</div>
							)}
						</fieldset>
					</div>
				)}
				{job && <TicketSubtasks workflow={job} />}
				<fieldset className='ticket-detail-section ticket-metadata-fields'>
					<legend>Fields</legend>
					{priorityEditable ? (
						<TicketPrioritySelection
							value={pendingPriority ?? ticket.priority}
							disabled={busy || acting}
							change={changePriority}
						/>
					) : (
						<div className='ticket-priority-readonly'>
							<span>Priority</span>
							<div>
								<TicketPriorityIcon priority={ticket.priority} />
								<span>{ticketPriorityLabels[ticket.priority]}</span>
							</div>
						</div>
					)}
					{editable && ticket.projectId ? (
						<TicketDependenciesField
							tickets={tickets}
							projectId={ticket.projectId}
							value={dependencies}
							change={(dependencyIds) => void saveScope({ dependencyIds })}
							excludeId={ticket.id}
							disabled={busy || acting}
						/>
					) : (
						<>
							<TicketDependencyList tickets={tickets} ids={dependencies} />
							{unfinishedDependencies.length > 0 && (
								<p role='status' className='ticket-dependency-waiting'>
									Waiting for prerequisites:{" "}
									{unfinishedDependencies
										.map((id) =>
											dependencyRowLabel(
												tickets.find((value) => value.id === id),
												id,
											),
										)
										.join(", ")}
								</p>
							)}
						</>
					)}
					<ProjectSelection
						api={api}
						value={pendingProject ?? ticket.projectId}
						change={(id) => void changeProject(id)}
						disabled={!editable || busy || !!pendingProject}
					/>
				</fieldset>
				<TicketAgentSettings
					api={api}
					settings={settings}
					job={job}
					change={changeSettings}
					implementerChange={ticket.status === "in-progress" ? changeImplementer : undefined}
					disabled={settingsLocked}
					statusLocked={ticket.status !== "backlog"}
				/>
				{ticket.status !== "backlog" && (
					<p>
						Scope is fixed after execution starts, except the Implementer, which can change while the ticket
						is In progress and no agent turn is running. Discuss other changes in chat.
					</p>
				)}
			</div>
			<div ref={chatPanel} className='ticket-chat' {...panel("chat")}>
				{selectedThread ? (
					<>
						<div className='ticket-thread-navigation'>
							<button type='button' ref={backToThreads} onClick={() => navigation.back()}>
								Back to threads
							</button>
						</div>
						<Conversation
							key={selectedThread}
							snapshots={snapshots}
							scrollStates={state.scroll}
							id={selectedThread}
							api={api}
							notices={currentSelection ? chatAlerts : undefined}
							suppressFailureToast={job?.state === "quota-wait"}
							agentName={ticket.assignee?.name}
							selected={tab === "chat"}
							recoveryRevision={selectedThread === currentId ? recoveryRevision : 0}
							messagePath={`tickets/${ticket.id}/messages`}
							blocked={blocked || savingSettings}
							steer={actionable && steering}
							readOnly={!actionable}
							draftKey={`ticket:${ticket.id}`}
							drafts={drafts}
							planText={selectedPlan ? plan?.text : undefined}
							planMarkdown={selectedPlan ? planMarkdown : undefined}
							feedbackPending={actionable && job?.phase === "planning" ? setFeedbackPending : undefined}
							planAction={
								actionable
								&& job?.phase === "planning"
								&& approvePlan && <div className='ticket-chat-plan-actions'>{approvePlan}</div>
							}
							suffix={selectedPlan ? implementation : undefined}
							workflowChanged={(value) => {
								setJob(value);
								refreshBoard();
							}}
						/>
					</>
				) : (
					<>
						{chatAlerts}
						{threadsUnavailable && <p role='status'>Could not load ticket threads. Retrying…</p>}
						{threads?.length ? (
							<TicketChatThreads threads={threads} openThread={(id) => setTab("chat", tab, id)} />
						) : !threads ? (
							tab === "chat" && !threadsUnavailable && <p role='status'>Loading threads…</p>
						) : (
							<p>
								{ticket.status === "backlog"
									? plan
										? "Move this ticket to Ready for development to implement the saved plan."
										: "Move this ticket to Ready for development to queue execution."
									: "Waiting for a ticket agent to start."}
							</p>
						)}
					</>
				)}
			</div>
			<div className='ticket-diff' {...panel("diff")}>
				{tab === "diff" && <TicketDiffPanel key={ticket.id} api={api} ticketId={ticket.id} />}
			</div>
			<div className='ticket-history-panel' {...panel("history")}>
				<TicketHistoryTimeline key={ticket.id} api={api} ticketId={ticket.id} selected={tab === "history"} />
			</div>
			<div className='ticket-cost' {...panel("cost")}>
				{tab === "cost" && <TicketCost api={api} ticketId={ticket.id} />}
			</div>
			<div className='ticket-utils'>
				{(utility.pending || utility.success) && <p role='status'>{utility.pending ?? utility.success}</p>}
				{utility.error && <p role='alert'>{utility.error}</p>}
			</div>
		</dialog>
	);
};

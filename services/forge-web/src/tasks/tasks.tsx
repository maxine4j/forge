import type { Project } from "@forge/contracts";
import {
	createTicketSchema,
	ticketSchema,
	epicDetailSchema,
	archivedTicketPageSchema,
	archivedEpicPageSchema,
	type EpicSummary,
	type CreateTicket,
	type TicketPriority,
	type TicketExecutionSettings,
	type Ticket,
} from "@forge/contracts/tickets";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { useLocation, useSearchParams, useNavigate } from "react-router";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import {
	directModalParent,
	nextModal,
	useModalDialog,
	useModalDraft,
	useModalNavigation,
	useDialogDismissal,
} from "../navigation/controller.tsx";
import { useErrorState, useFailureToast } from "../toasts/toasts.tsx";
import { ToolbarButton } from "../toolbar-button.tsx";
import { ActiveTasks } from "./active-tasks.tsx";
import { backlogFiltersKey, readBacklogFilters, type BacklogFilters } from "./backlog-filters.ts";
import { BoardSettingsDialog, BoardToolbarControls, useBoardSettings } from "./board-settings-dialog.tsx";
import { BoardWeeklyLimit } from "./board-weekly-limit.tsx";
import { EpicDetails, EpicSelection } from "./epic-details.tsx";
import { ProjectSelection } from "./project-selection.tsx";
import { BacklogFilterControl, TaskBacklog } from "./task-backlog.tsx";
import { TaskBoard } from "./task-board.tsx";
import { TaskNotifications } from "./task-notifications.tsx";
import { TicketAgentSettings } from "./ticket-agent-settings.tsx";
import { useTickets } from "./ticket-controller.tsx";
import { TicketDependenciesField } from "./ticket-dependencies.tsx";
import { TicketPrioritySelection } from "./ticket-priority.tsx";

/** Merge archive rows into the visible collection by ID, replacing prior copies. */
const mergeById = <Item extends { id: string }>(current: Item[], incoming: Item[]): Item[] => {
	const merged = new Map(current.map((item) => [item.id, item]));
	for (const item of incoming) merged.set(item.id, item);
	return [...merged.values()];
};
const byEpicNumber = (a: { id: string }, b: { id: string }) => Number(a.id.slice(5)) - Number(b.id.slice(5));
const TicketEditor = ({
	api,
	visible,
	busy,
	close,
	save,
	epics,
	initialEpic,
	projectId,
	tickets,
}: {
	api: IWorkspaceApi;
	visible: boolean;
	busy: boolean;
	close: () => void;
	save: (input: CreateTicket) => Promise<void>;
	epics: EpicSummary[];
	initialEpic: string | null;
	projectId: string | null;
	tickets: Ticket[];
}) => {
	const dialog = useRef<HTMLDialogElement>(null);
	const titleInput = useRef<HTMLInputElement>(null);
	const [title, setTitle] = useState("");
	const [description, setDescription] = useState("");
	const [priority, setPriority] = useState<TicketPriority>("P3");
	const [selectedProject, setSelectedProject] = useState<string | null>(projectId);
	const choosingProject = projectId === null;
	const epicAvailable = (id: string | null) =>
		id !== null && epics.some((epic) => epic.id === id && epic.projectId === selectedProject && !epic.archivedAt);
	const initialSelection = epicAvailable(initialEpic) ? initialEpic : null;
	const [epicId, setEpicId] = useState<string | null>(initialSelection);
	const [dependencyIds, setDependencyIds] = useState<string[]>([]);
	const [settings, setSettings] = useState<TicketExecutionSettings>({});
	const hasSettings = Object.values(settings).some((value) => value !== undefined);
	useEffect(() => {
		setEpicId((current) => (epicAvailable(current) ? current : null));
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [epics, selectedProject, initialEpic]);
	const [, setError] = useErrorState();
	const release = useModalDraft(
		!!(
			title
			|| description
			|| selectedProject !== projectId
			|| epicId !== initialSelection
			|| dependencyIds.length
			|| priority !== "P3"
			|| hasSettings
		),
		busy,
	);
	const dismissal = useDialogDismissal(busy);
	useModalDialog(dialog, visible);
	useEffect(() => {
		if (visible) titleInput.current?.focus();
	}, [visible]);
	const submit = async (event: FormEvent) => {
		event.preventDefault();
		if (choosingProject && !selectedProject) {
			setError("Select a project before creating a ticket.");
			return;
		}
		const input = createTicketSchema.safeParse({
			title,
			description,
			projectId: selectedProject,
			epicId,
			...(dependencyIds.length ? { dependencyIds } : {}),
			priority,
			...(hasSettings ? { executionSettings: settings } : {}),
		});
		if (!input.success) {
			setError("Enter a title up to 120 characters and a description up to 4000 characters.");
			return;
		}
		setError("");
		try {
			await save(input.data);
			release();
			close();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "Cannot save ticket. Retry.");
		}
	};
	return (
		<dialog ref={dialog} className='ticket-dialog' aria-labelledby='ticket-dialog-title' {...dismissal}>
			<div className='ticket-dialog-heading'>
				<h2 id='ticket-dialog-title'>Create ticket</h2>
			</div>
			<form className='ticket-create-fields' onSubmit={(event) => void submit(event)}>
				<label>
					Title
					<input
						ref={titleInput}
						autoFocus
						required
						maxLength={120}
						value={title}
						disabled={busy}
						onChange={(event) => setTitle(event.target.value)}
					/>
				</label>
				<label>
					Description
					<textarea
						rows={7}
						maxLength={4000}
						value={description}
						disabled={busy}
						onChange={(event) => setDescription(event.target.value)}
					/>
				</label>
				<fieldset className='ticket-detail-section ticket-metadata-fields'>
					<legend>Fields</legend>
					{choosingProject && (
						<ProjectSelection
							api={api}
							value={selectedProject}
							change={(id) => {
								setSelectedProject(id);
								setEpicId(null);
								setDependencyIds([]);
							}}
							required
						/>
					)}
					<TicketPrioritySelection value={priority} disabled={busy} change={setPriority} />
					<TicketDependenciesField
						tickets={tickets}
						projectId={selectedProject}
						value={dependencyIds}
						change={setDependencyIds}
						disabled={busy}
					/>
					<EpicSelection
						epics={epics.filter((epic) => epic.projectId === selectedProject && !epic.archivedAt)}
						value={epicId}
						change={setEpicId}
						disabled={busy || !selectedProject}
					/>
				</fieldset>
				<TicketAgentSettings
					api={api}
					settings={{ permissions: "full-access", ...settings }}
					change={(value) => setSettings((current) => ({ ...current, ...value }))}
					disabled={busy}
				/>

				<div className='ticket-dialog-actions'>
					<button type='button' disabled={busy} onClick={close}>
						Cancel
					</button>
					<button className='primary' disabled={busy} type='submit'>
						{busy ? "Saving…" : "Create"}
					</button>
				</div>
			</form>
		</dialog>
	);
};

export const Tasks = ({
	api,
	view,
	project,
	projects,
}: { api: IWorkspaceApi } & (
	| { view: "notifications" | "active"; project?: never; projects?: never }
	| { view: "board" | "backlog"; project: Project; projects?: never }
	| { view: "board"; project?: never; projects: Project[] }
)) => {
	const projectId = project?.id;
	const location = useLocation();
	const [search] = useSearchParams();
	const navigation = useModalNavigation();
	const navigate = useNavigate();
	const initializing = useRef(false);
	const linkedId = search.get("ticket");
	const epicLink = search.get("epic");
	const creatingEpic = navigation.modal?.owner === "create-epic";
	const creating = navigation.modal?.owner === "create-ticket";
	const initialEpic = navigation.modal?.selection ?? null;
	useEffect(() => {
		if (linkedId || !epicLink || navigation.modal || initializing.current) return;
		initializing.current = true;
		const base = directModalParent(location);
		if (!base) {
			initializing.current = false;
			return;
		}
		void (async () => {
			await navigate(base.pathname + base.search + base.hash, { replace: true, state: null });
			await navigate(location.pathname + location.search + location.hash, {
				state: nextModal(base, "epic"),
			});
			initializing.current = false;
		})();
	}, [linkedId, epicLink, navigation.modal, location, navigate, search]);
	const [filters, setFilters] = useState(readBacklogFilters);
	const changeFilter = (key: keyof BacklogFilters, checked: boolean) => {
		const next = { ...filters, [key]: checked };
		setFilters(next);
		try {
			localStorage.setItem(backlogFiltersKey, JSON.stringify(next));
		} catch {
			/* Keep controls usable when storage is unavailable. */
		}
	};
	const [collapsed, setCollapsed] = useState<string[]>(() => {
		try {
			const value: unknown = JSON.parse(localStorage.getItem("forge.epics.collapsed.v1") ?? "[]");
			return Array.isArray(value)
				? value.filter((id): id is string => typeof id === "string" && /^EPIC-[1-9]\d*$/u.test(id))
				: [];
		} catch {
			return [];
		}
	});
	const toggleEpic = (id: string) => {
		setCollapsed((current) => {
			const next = current.includes(id) ? current.filter((value) => value !== id) : [...current, id];
			try {
				localStorage.setItem("forge.epics.collapsed.v1", JSON.stringify(next));
			} catch {
				/* Storage can be unavailable. */
			}
			return next;
		});
	};
	const closeEpic = () => {
		navigation.dismiss();
	};
	const openEpic = (id: string) => {
		rememberFocus();
		const next = new URLSearchParams(search);
		next.delete("ticket");
		next.delete("tab");
		next.set("epic", id);
		navigation.open("epic", `${location.pathname}?${next}`);
	};
	const {
		tickets,
		setTickets,
		epics: allEpics,
		setEpics,
		loading,
		setLoading,
		busy,
		error,
		setError,
		notice,
		setNotice,
		drafts,
		notifications,
		notificationError,
		notificationsLoaded,
		load,
		mutate,
		move,
		epicDetail,
		archiveTick,
		bumpArchiveTick,
	} = useTickets();
	const showSettings = navigation.modal?.owner === "board-settings";
	const board = useBoardSettings(api, view === "board" || view === "active");
	const epics = projectId ? allEpics.filter((epic) => epic.projectId === projectId) : allEpics;
	const closeTicket = () => navigation.dismiss();
	const modalEpic =
		epics.find((epic) => epic.id === epicLink) ?? (epicDetail?.id === epicLink ? epicDetail.epic : undefined);
	useFailureToast(
		epicLink && !creatingEpic && !loading && !error && !modalEpic ? "Epic unavailable." : undefined,
		epicLink ?? undefined,
	);

	// Archived collections load only for the visible project Backlog with Show archived on.
	const archiveVisible = view === "backlog" && !!projectId && filters.showArchived;
	const [archivedTickets, setArchivedTickets] = useState<Ticket[]>([]);
	const [archivedEpics, setArchivedEpics] = useState<EpicSummary[]>([]);
	const [archivedParentEpics, setArchivedParentEpics] = useState<EpicSummary[]>([]);
	const [ticketArchivedCursor, setTicketArchivedCursor] = useState<number | null>(null);
	const [epicArchivedCursor, setEpicArchivedCursor] = useState<number | null>(null);
	const [archivedErrors, setArchivedErrors] = useState<{ tickets?: string; epics?: string }>({});
	const [archivedBusy, setArchivedBusy] = useState(false);
	const archiveController = useRef<AbortController | undefined>(undefined);
	const archiveEpoch = useRef(0);
	const archiveBusyLock = useRef(false);
	const ticketArchivedAfter = useRef<number | null>(null);
	const epicArchivedAfter = useRef<number | null>(null);
	const loadedTicketPages = useRef(0);
	const loadedEpicPages = useRef(0);
	const archiveQuery = useCallback(
		(after: number | null) => {
			const query = new URLSearchParams({ projectId: projectId ?? "" });
			if (after !== null) query.set("after", String(after));
			return query.toString();
		},
		[projectId],
	);
	/** Fetch up to `pages` keyset pages for one stream from its current cursor, merging by ID. */
	const fetchArchivedPages = useCallback(
		async (kind: "tickets" | "epics", pages: number, epoch: number, signal: AbortSignal): Promise<boolean> => {
			let after = kind === "tickets" ? ticketArchivedAfter.current : epicArchivedAfter.current;
			let ok = true;
			for (let page = 0; page < pages; page++) {
				try {
					if (kind === "tickets") {
						const result = await api.read(
							`tickets/archived?${archiveQuery(after)}`,
							archivedTicketPageSchema,
							"GET",
							undefined,
							signal,
						);
						if (archiveEpoch.current !== epoch || signal.aborted) return false;
						setArchivedTickets((current) => mergeById(current, result.items));
						setArchivedParentEpics((current) => mergeById(current, result.parentEpics));
						after = result.nextCursor;
						ticketArchivedAfter.current = after;
						setTicketArchivedCursor(after);
						loadedTicketPages.current = page + 1;
					} else {
						const result = await api.read(
							`epics/archived?${archiveQuery(after)}`,
							archivedEpicPageSchema,
							"GET",
							undefined,
							signal,
						);
						if (archiveEpoch.current !== epoch || signal.aborted) return false;
						setArchivedEpics((current) => mergeById(current, result.items));
						after = result.nextCursor;
						epicArchivedAfter.current = after;
						setEpicArchivedCursor(after);
						loadedEpicPages.current = page + 1;
					}
				} catch {
					ok = false;
					break;
				}
			}
			if (archiveEpoch.current === epoch && !signal.aborted)
				setArchivedErrors((current) => {
					if (ok && !current[kind]) return current;
					const next = { ...current };
					if (ok) delete next[kind];
					else next[kind] = `Cannot load archived ${kind === "tickets" ? "tickets" : "epics"}.`;
					return next;
				});
			return ok;
		},
		[api, archiveQuery],
	);
	const resetArchived = () => {
		setArchivedTickets([]);
		setArchivedEpics([]);
		setArchivedParentEpics([]);
		setTicketArchivedCursor(null);
		setEpicArchivedCursor(null);
		setArchivedErrors({});
		ticketArchivedAfter.current = null;
		epicArchivedAfter.current = null;
		loadedTicketPages.current = 0;
		loadedEpicPages.current = 0;
	};
	useEffect(() => {
		archiveController.current?.abort();
		archiveEpoch.current += 1;
		const epoch = archiveEpoch.current;
		// oxlint-disable-next-line react/set-state-in-effect
		resetArchived();
		if (!archiveVisible) {
			setArchivedBusy(false);
			return undefined;
		}
		const controller = new AbortController();
		archiveController.current = controller;
		archiveBusyLock.current = true;
		setArchivedBusy(true);
		void (async () => {
			const [ticketsOk, epicsOk] = await Promise.all([
				fetchArchivedPages("tickets", 1, epoch, controller.signal),
				fetchArchivedPages("epics", 1, epoch, controller.signal),
			]);
			if (archiveEpoch.current !== epoch || controller.signal.aborted) return;
			setArchivedBusy(false);
			archiveBusyLock.current = false;
			void ticketsOk;
			void epicsOk;
		})();
		return () => controller.abort();
	}, [archiveVisible, projectId, fetchArchivedPages]);
	// Archive actions revalidate only the pages that are already loaded.
	const archiveTickSeen = useRef(archiveTick);
	useEffect(() => {
		if (archiveTick === archiveTickSeen.current) return;
		archiveTickSeen.current = archiveTick;
		if (!archiveVisible) return;
		const epoch = archiveEpoch.current;
		const controller = archiveController.current;
		if (!controller || controller.signal.aborted) return;
		archiveBusyLock.current = true;
		setArchivedBusy(true);
		void (async () => {
			await Promise.all([
				fetchArchivedPages("tickets", loadedTicketPages.current, epoch, controller.signal),
				fetchArchivedPages("epics", loadedEpicPages.current, epoch, controller.signal),
			]);
			if (archiveEpoch.current !== epoch || controller.signal.aborted) return;
			setArchivedBusy(false);
			archiveBusyLock.current = false;
		})();
	}, [archiveTick, archiveVisible, fetchArchivedPages]);
	const loadMoreArchived = () => {
		if (archiveBusyLock.current) return;
		const controller = archiveController.current;
		if (!controller || controller.signal.aborted) return;
		const epoch = archiveEpoch.current;
		archiveBusyLock.current = true;
		setArchivedBusy(true);
		void (async () => {
			await Promise.all([
				ticketArchivedAfter.current !== null || archivedErrors.tickets
					? fetchArchivedPages("tickets", 1, epoch, controller.signal)
					: Promise.resolve(true),
				epicArchivedAfter.current !== null || archivedErrors.epics
					? fetchArchivedPages("epics", 1, epoch, controller.signal)
					: Promise.resolve(true),
			]);
			if (archiveEpoch.current !== epoch || controller.signal.aborted) return;
			setArchivedBusy(false);
			archiveBusyLock.current = false;
		})();
	};
	const archivedFooter =
		archiveVisible
		&& (ticketArchivedCursor !== null
			|| epicArchivedCursor !== null
			|| archivedErrors.tickets
			|| archivedErrors.epics) ? (
			<div className='backlog-archive-footer' role='status'>
				{(archivedErrors.tickets || archivedErrors.epics) && (
					<p role='alert'>{archivedErrors.tickets ?? archivedErrors.epics}</p>
				)}
				{(ticketArchivedCursor !== null || epicArchivedCursor !== null) && (
					<ToolbarButton type='button' disabled={archivedBusy} onClick={loadMoreArchived}>
						{archivedBusy ? "Loading…" : "Load more archived"}
					</ToolbarButton>
				)}
			</div>
		) : undefined;

	const projectTickets = tickets.filter((ticket) => ticket.projectId === projectId);
	const backlogEpics = mergeById(epics, [...archivedEpics, ...archivedParentEpics])
		.sort(byEpicNumber)
		.filter((epic) => !epic.archivedAt || filters.showArchived);
	const backlogTickets =
		view === "backlog"
			? [
					...projectTickets.filter((ticket) =>
						ticket.archivedAt ? filters.showArchived : filters.showDone || ticket.status !== "done",
					),
					...(filters.showArchived
						? archivedTickets.filter((ticket) => !projectTickets.some((value) => value.id === ticket.id))
						: []),
				]
			: [];
	const [dragging, setDragging] = useState(false);
	const actionsBusy = busy || loading || (view === "board" && dragging);
	const opener = useRef<HTMLElement | null>(null);
	const wasOpen = useRef(false);
	const focusTab =
		view === "notifications"
			? "global-notifications"
			: view === "active"
				? "home-tab-overview"
				: view === "backlog"
					? "tab-Backlog"
					: project
						? "tab-Board"
						: "home-tab-board";
	useEffect(() => {
		if (linkedId || creating || epicLink || creatingEpic) {
			wasOpen.current = true;
			return;
		}
		if (!wasOpen.current || busy) return;
		wasOpen.current = false;
		const target = opener.current;
		if (target?.isConnected && !target.matches(":disabled")) target.focus();
		else document.getElementById(focusTab)?.focus();
	}, [linkedId, creating, epicLink, creatingEpic, busy, focusTab]);
	const rememberFocus = () => {
		opener.current = document.activeElement as HTMLElement;
	};
	const open = (ticket: Ticket) => {
		if (!linkedId) rememberFocus();
		const next = new URLSearchParams(search);
		next.set("ticket", ticket.id);
		next.delete("epic");
		next.delete("tab");
		if (view === "notifications") next.set("tab", "chat");
		navigation.open("ticket", `${location.pathname}?${next}${location.hash}`);
	};
	const create = () => {
		rememberFocus();
		navigation.open("create-ticket");
	};
	const createInEpic = (id: string) => {
		rememberFocus();
		const next = new URLSearchParams(search);
		next.delete("epic");
		next.delete("ticket");
		next.delete("tab");
		navigation.open("create-ticket", `${location.pathname}?${next}`, { selection: id });
	};
	const refresh = () => {
		setLoading(true);
		setError("");
		load();
	};
	return (
		<div className='tasks'>
			{view !== "notifications" && (
				<div className={`tasks-toolbar tasks-toolbar-${view}`}>
					{(view === "board" || view === "active") && <BoardWeeklyLimit api={api} />}
					<div
						className='task-board-actions'
						role='group'
						aria-label={view === "backlog" ? "Backlog actions" : "Board actions"}
					>
						{(view === "board" || view === "active") && (
							<BoardToolbarControls board={board} disabled={view === "board" && dragging} />
						)}
						{view === "backlog" && <BacklogFilterControl filters={filters} changeFilter={changeFilter} />}
						<ToolbarButton
							type='button'
							disabled={actionsBusy}
							onClick={() => {
								rememberFocus();
								navigation.open("create-epic");
							}}
						>
							Create epic
						</ToolbarButton>
						<ToolbarButton
							type='button'
							className='primary'
							aria-label='Create ticket'
							title='Create ticket'
							disabled={actionsBusy}
							onClick={create}
						>
							Create ticket
						</ToolbarButton>
					</div>
				</div>
			)}
			{view === "backlog" && notice && <p role='status'>{notice}</p>}
			<div id={`tasks-panel-${view}`} className='tasks-panel' tabIndex={0}>
				{view === "notifications" ? (
					<TaskNotifications
						items={notifications}
						api={api}
						drafts={drafts}
						loading={!notificationsLoaded && !notificationError}
						error={notificationError || error}
						refresh={load}
						open={open}
						openEpic={openEpic}
					/>
				) : view === "board" ? (
					<TaskBoard
						selectedId={linkedId}
						tickets={(projects ? tickets : projectTickets).filter((ticket) => !ticket.archivedAt)}
						projects={projects}
						busy={busy}
						loading={loading}
						error={error || board.error}
						open={open}
						move={move}
						onDragChange={setDragging}
						reportError={setError}
					/>
				) : view === "backlog" ? (
					<TaskBacklog
						epics={backlogEpics}
						collapsed={collapsed}
						toggleEpic={toggleEpic}
						openEpic={openEpic}
						createInEpic={createInEpic}
						createUnassigned={create}
						tickets={backlogTickets}
						busy={busy}
						loading={loading}
						error={error}
						open={open}
						footer={archivedFooter}
					/>
				) : (
					<ActiveTasks tickets={tickets} busy={busy} loading={loading} error={error} open={open} />
				)}
			</div>
			{showSettings && (
				<BoardSettingsDialog api={api} board={board} projectId={projectId} close={navigation.dismiss} />
			)}
			{creating && (
				<TicketEditor
					api={api}
					epics={epics}
					initialEpic={initialEpic}
					projectId={projectId ?? epics.find((epic) => epic.id === initialEpic)?.projectId ?? null}
					tickets={tickets}
					key='new'
					visible
					busy={busy}
					close={closeTicket}
					save={(input) =>
						mutate(async () => {
							const updated = await api.read("tickets", ticketSchema, "POST", input);
							setTickets((current) => [...current, updated]);
							setNotice(`${updated.id} saved.`);
						})
					}
				/>
			)}
			{(creatingEpic || epicLink)
				&& navigation.modal
				&& !creating
				&& !linkedId
				&& (() => {
					const epic = modalEpic;
					if (!creatingEpic && !epic)
						return (
							<p>
								{loading ? "Loading epic…" : ""}
								<button onClick={refresh}>Retry</button>
								<button onClick={closeEpic}>Close epic</button>
							</p>
						);
					return (
						<EpicDetails
							key={epic?.id ?? "new-epic"}
							api={api}
							initialProject={projectId ?? null}
							epic={epic}
							tickets={
								epicDetail?.epic && epicDetail.epic.id === epic?.id
									? epicDetail.epic.children
									: tickets.filter(
											(ticket) =>
												ticket.epicId === epic?.id
												&& (!ticket.archivedAt || !!epic?.archivedAt),
										)
							}
							busy={busy}
							error={error}
							close={closeEpic}
							refresh={refresh}
							open={open}
							create={view === "active" ? undefined : () => epic && createInEpic(epic.id)}
							archive={
								epic && !epic.archivedAt
									? () =>
											mutate(async () => {
												await api.read(`epics/${epic.id}/archive`, epicDetailSchema, "POST");
												setNotice(`${epic.id} archived.`);
												bumpArchiveTick();
											})
									: undefined
							}
							save={(input) =>
								mutate(async () => {
									const saved = await api.read(
										epic ? `epics/${epic.id}` : "epics",
										epicDetailSchema,
										epic ? "PATCH" : "POST",
										input,
									);
									setEpics((current) =>
										current.some((value) => value.id === saved.id)
											? current.map((value) => (value.id === saved.id ? saved : value))
											: [...current, saved],
									);
									if (!epic) {
										const next = new URLSearchParams(search);
										next.set("epic", saved.id);
										navigation.replace("epic", `${location.pathname}?${next}`);
									}
								})
							}
						/>
					);
				})()}
		</div>
	);
};

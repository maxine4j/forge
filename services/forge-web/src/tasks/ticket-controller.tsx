import {
	ticketSchema,
	ticketsSchema,
	epicsSchema,
	epicDetailSchema,
	ticketNotificationsSchema,
	type TicketNotification,
	type EpicSummary,
	type EpicDetail,
	type MoveTicket,
	type Ticket,
	type TicketPriority,
} from "@forge/contracts/tickets";
import { createContext, useContext, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate } from "react-router";

import { liveFallbackInterval, subscribeLiveUpdates } from "../api/live-updates.ts";
import { ResourcePoller } from "../api/resource-poller.ts";
import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { directModalParent, nextModal, useModalNavigation } from "../navigation/controller.tsx";
import { isTicketWorkspace, projectPath, resolveRoute } from "../navigation/routes.ts";
import type { ProjectRouteIndex } from "../navigation/types.ts";
import { useErrorState, useFailureToast, ToastVisibility } from "../toasts/toasts.tsx";
import { TicketDetails, TicketPending, type TicketReadingState } from "./ticket-details.tsx";
import { ticketLabels as labels } from "./ticket-labels.ts";
import { useTicketPresentation } from "./ticket-presentation.tsx";

const useController = (api: IWorkspaceApi) => {
	const location = useLocation();
	const linkedId = new URLSearchParams(location.search).get("ticket");
	const epicParam = new URLSearchParams(location.search).get("epic");
	const [epics, setEpics] = useState<EpicSummary[]>([]);
	const [linked, setLinked] = useState<{ id: string; ticket?: Ticket; error?: string }>();
	const [tickets, setTickets] = useState<Ticket[]>([]);
	const [linkedTick, setLinkedTick] = useState(0);
	const linkedIdRef = useRef<string | null>(null);
	useEffect(() => {
		linkedIdRef.current = linkedId;
	}, [linkedId]);
	useEffect(() => {
		if (!linkedId) return;
		let current = true;
		void api.read(`tickets/${encodeURIComponent(linkedId)}`, ticketSchema).then(
			(ticket) => {
				if (current) setLinked({ id: linkedId, ticket });
			},
			() => {
				if (current) setLinked({ id: linkedId, error: "Ticket unavailable." });
			},
		);
		return () => {
			current = false;
		};
	}, [api, linkedId, linkedTick]);
	// Keyed epic detail keeps an archived or deep-linked epic readable outside the active collection.
	const [epicDetail, setEpicDetail] = useState<{ id: string; epic?: EpicDetail; error?: string } | undefined>();
	const [epicTick, setEpicTick] = useState(0);
	const epicParamRef = useRef<string | null>(null);
	useEffect(() => {
		epicParamRef.current = epicParam;
	}, [epicParam]);
	useEffect(() => {
		if (!epicParam) return;
		let current = true;
		void api.read(`epics/${encodeURIComponent(epicParam)}`, epicDetailSchema).then(
			(epic) => {
				if (current) setEpicDetail({ id: epic.id, epic });
			},
			() => {
				if (current) setEpicDetail({ id: epicParam, error: "Epic unavailable." });
			},
		);
		return () => {
			current = false;
		};
	}, [api, epicParam, epicTick]);
	const reloadEpic = useCallback(() => setEpicTick((value) => value + 1), []);
	const [loading, setLoading] = useState(true);
	const [busy, setBusy] = useState(false);
	useFailureToast(linked?.id === linkedId ? linked.error : undefined, linkedId ?? undefined);
	const [error, setError] = useErrorState();
	const [notice, setNotice] = useState("");
	const selectedTicket = linkedId && linked?.id === linkedId ? linked.ticket : undefined;
	const active = useRef(true);
	const locked = useRef(false);
	const [drafts] = useState(() => new Map<string, string>());
	const [reading] = useState(() => new Map<string, TicketReadingState>());
	const [notifications, setNotifications] = useState<TicketNotification[]>([]);
	const [notificationError, setNotificationError] = useState("");
	const [notificationsLoaded, setNotificationsLoaded] = useState(false);
	const identities = useRef<Set<string> | undefined>(undefined);
	const [pulse, setPulse] = useState(0);
	const [archiveTick, setArchiveTick] = useState(0);
	useEffect(() => {
		if (!pulse) return;
		const timer = setTimeout(() => setPulse(0), 2000);
		return () => clearTimeout(timer);
	}, [pulse]);
	type Collection = {
		tickets: Ticket[];
		epics: EpicSummary[];
		notifications?: TicketNotification[];
		notificationError?: string;
	};
	const poller = useRef<ResourcePoller<Collection> | undefined>(undefined);
	const readCollection = useCallback(
		async (signal: AbortSignal): Promise<Collection> => {
			const [tickets, epics, feed] = await Promise.all([
				api.read("tickets", ticketsSchema, "GET", undefined, signal),
				api.read("epics", epicsSchema, "GET", undefined, signal),
				api.read("tickets/notifications", ticketNotificationsSchema, "GET", undefined, signal).then(
					(notifications) => ({ notifications }),
					(cause: unknown) => ({
						notificationError: cause instanceof Error ? cause.message : "Cannot load notifications.",
					}),
				),
			]);
			return { tickets, epics, ...feed };
		},
		[api],
	);
	const load = () => poller.current?.refresh();
	useEffect(() => {
		active.current = true;
		const polling = new ResourcePoller(
			readCollection,
			({ tickets: values, epics, notifications, notificationError }) => {
				setNotificationError(notificationError ?? "");
				if (notifications) {
					const next = new Set(notifications.map((item) => item.id));
					if (identities.current && notifications.some((item) => !identities.current!.has(item.id)))
						setPulse((value) => value + 1);
					identities.current = next;
					setNotifications(notifications);
					setNotificationsLoaded(true);
				}
				setEpics(epics);
				setTickets(values);
				setLinked((current) => {
					const ticket = values.find((value) => value.id === current?.id);
					return ticket ? { id: ticket.id, ticket } : current;
				});
				// A selected ticket that leaves the active snapshot is re-read by ID so an
				// archive action leaves the open ticket current and read-only.
				if (linkedIdRef.current && !values.some((value) => value.id === linkedIdRef.current))
					setLinkedTick((tick) => tick + 1);
				if (epicParamRef.current) setEpicTick((tick) => tick + 1);
				setError("");
				setLoading(false);
			},
			(message) => {
				setError(message);
				setLoading(false);
			},
			{ interval: false, retryInterval: liveFallbackInterval, notifyAfterReadFailures: 3 },
		);
		poller.current = polling;
		const unsubscribe = subscribeLiveUpdates("board", () => polling.refresh());
		polling.refresh();
		return () => {
			unsubscribe();
			polling.stop();
			poller.current = undefined;
			active.current = false;
		};
	}, [api, readCollection, setError]);
	const mutate = async (operation: () => Promise<void>) => {
		if (locked.current) throw new Error("A ticket change is still saving.");
		locked.current = true;
		setBusy(true);
		setError("");
		setNotice("");
		try {
			let failure: unknown;
			await poller.current?.mutate(async (signal) => {
				try {
					await operation();
					return await readCollection(signal);
				} catch (error) {
					failure = error;
					return await readCollection(signal);
				}
			});
			if (failure) throw failure;
		} finally {
			locked.current = false;
			if (active.current) setBusy(false);
		}
	};
	const move = async (id: string, input: MoveTicket) =>
		mutate(async () => {
			const updated = await api.read(`tickets/${id}/move`, ticketSchema, "POST", input);
			if (!active.current) return;
			setTickets((current) => {
				const values = current.filter((ticket) => ticket.id !== id);
				const index = values.findIndex((ticket) => ticket.id === input.beforeId);
				values.splice(index < 0 ? values.length : index, 0, updated);
				return values;
			});
			setNotice(`${id} moved to ${labels[updated.status]}.`);
		});
	const setParent = async (id: string, epicId: string | null) =>
		mutate(async () => {
			await api.read(`tickets/${encodeURIComponent(id)}/parent`, ticketSchema, "PATCH", { epicId });
			if (!active.current) return;
			setNotice(epicId ? `${id} belongs to ${epicId} now.` : `${id} no longer belongs to an epic.`);
		});
	const setPriority = async (id: string, priority: TicketPriority) =>
		mutate(async () => {
			await api.read(`tickets/${encodeURIComponent(id)}/priority`, ticketSchema, "PATCH", { priority });
			if (!active.current) return;
			setTickets((current) => current.map((ticket) => (ticket.id === id ? { ...ticket, priority } : ticket)));
		});

	return {
		api,
		linkedId,
		linked,
		selectedTicket,
		tickets,
		setTickets,
		epics,
		setEpics,
		loading,
		setLoading,
		busy,
		error,
		setError,
		notice,
		setNotice,
		drafts,
		reading,
		notifications,
		notificationError,
		notificationsLoaded,
		pulse,
		setPulse,
		epicDetail,
		reloadEpic,
		archiveTick,
		bumpArchiveTick: () => setArchiveTick((value) => value + 1),
		load,
		mutate,
		move,
		setParent,
		setPriority,
	};
};
const TicketContext = createContext<ReturnType<typeof useController> | null>(null);
export const TicketProvider = ({ api, children }: { api: IWorkspaceApi; children: ReactNode }) => {
	const location = useLocation();
	const route = resolveRoute(location.pathname);
	const visible =
		isTicketWorkspace(route)
		|| route.page === "legacy-backlog"
		|| new URLSearchParams(location.search).has("ticket");
	return (
		<ToastVisibility value={visible}>
			<TicketStateProvider api={api}>{children}</TicketStateProvider>
		</ToastVisibility>
	);
};
const TicketStateProvider = ({ api, children }: { api: IWorkspaceApi; children: ReactNode }) => {
	const controller = useController(api);
	return (
		<TicketContext value={controller}>
			<ToastVisibility value={true}>{children}</ToastVisibility>
		</TicketContext>
	);
};
export const useTickets = () => {
	const controller = useContext(TicketContext);
	if (!controller) throw new Error("TicketProvider is required");
	return controller;
};
export const TicketHost = ({ projectRoutes }: { projectRoutes: ProjectRouteIndex }) => {
	const {
		api,
		linkedId,
		linked,
		selectedTicket,
		tickets,
		epics,
		busy,
		drafts,
		reading,
		load,
		mutate,
		move,
		setNotice,
		setParent,
		setPriority,
		bumpArchiveTick,
	} = useTickets();
	const location = useLocation();
	const navigate = useNavigate();
	const navigation = useModalNavigation();
	const initializing = useRef(false);
	const presentation = useTicketPresentation();
	const legacy = resolveRoute(location.pathname).page === "legacy-backlog";
	useEffect(() => {
		if (legacy || !linkedId || navigation.modal || initializing.current) return;
		const base = directModalParent(location);
		if (!base) return;
		initializing.current = true;
		void (async () => {
			await navigate(base.pathname + base.search + base.hash, { replace: true, state: null });
			await navigate(location.pathname + location.search + location.hash, { state: nextModal(base, "ticket") });
			initializing.current = false;
		})();
	}, [legacy, linkedId, navigation.modal, location, navigate]);
	const close = () => navigation.dismissOwner("ticket");
	const openEpic = (id: string) => {
		const next = new URLSearchParams(location.search);
		next.delete("ticket");
		next.delete("chat");
		next.delete("draft");
		next.delete("tab");
		next.delete("view");
		next.set("epic", id);
		const projectId = epics.find((epic) => epic.id === id)?.projectId ?? selectedTicket?.projectId;
		const path =
			location.pathname === "/notifications" || !projectId
				? "/notifications"
				: projectPath(projectRoutes.get(projectId)?.slug ?? projectId, "backlog");
		navigation.open("epic", `${path}?${next}${location.hash}`);
	};
	if (legacy || !linkedId || !navigation.modal) return null;
	return selectedTicket ? (
		<TicketDetails
			key={selectedTicket.id}
			presentation={presentation}
			ticket={tickets.find((ticket) => ticket.id === linkedId) ?? selectedTicket}
			api={api}
			epics={epics}
			tickets={tickets}
			busy={busy}
			drafts={drafts}
			reading={reading}
			close={close}
			openEpic={openEpic}
			refreshBoard={load}
			move={move}
			setParent={(epicId) => setParent(linkedId, epicId)}
			setPriority={(priority) => setPriority(linkedId, priority)}
			archive={() =>
				mutate(async () => {
					await api.read(`tickets/${linkedId}/archive`, ticketSchema, "POST");
					setNotice(`${linkedId} archived.`);
					bumpArchiveTick();
				})
			}
			save={(input) =>
				mutate(async () => {
					await api.read(`tickets/${linkedId}`, ticketSchema, "PATCH", input);
				})
			}
		/>
	) : (
		<TicketPending
			presentation={presentation}
			ticketId={linkedId}
			rememberedTab={reading.get(linkedId)?.tab}
			error={linked?.id === linkedId ? linked.error : undefined}
			close={close}
		/>
	);
};

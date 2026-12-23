import {
	createTicketSchema,
	moveTicketSchema,
	resolveTicketWorkflowPreset,
	ticketIdSchema,
	ticketPrioritySchema,
	updateTicketParentSchema,
	epicIdSchema,
	archivedTicketPageSchema,
	type ArchivedTicketPage,
	type CreateTicket,
	type MoveTicket,
	type UpdateTicketParent,
	type TicketPriority,
	type Ticket,
} from "@forge/contracts/tickets";

import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import { emptyEpicChildCounts, summarizeEpic } from "../epics/epic-counts.ts";
import type { IEpicStore } from "../epics/epic-store.ts";
import type { IProjectStore } from "../projects/project-store.ts";
import { TicketError } from "./errors.ts";
import type { ITicketStore } from "./ticket-store.ts";
import type { ITicketWorkflowService } from "./ticket-workflow-service.ts";

export interface ITicketService {
	/** Existing owner access applies. Invalid input, missing tickets and invalid destinations throw TicketError. */
	list(actor: Actor, includeArchived?: boolean): Promise<Ticket[]>;
	/** Batch-fetch enriched tickets by key for feed context; missing keys are skipped. */
	listByIds(actor: Actor, ids: string[]): Promise<Ticket[]>;
	/** Enriched tickets of one epic, filtered by epicId in SQL before decoding. */
	listByEpic(actor: Actor, epicId: string, includeArchived?: boolean): Promise<Ticket[]>;
	/** Owner-only keyset page of a project's archived tickets, at most 100 per request. */
	listArchived(actor: Actor, projectId: string, after?: number): Promise<ArchivedTicketPage>;
	create(actor: Actor, input: CreateTicket): Promise<Ticket>;
	get(actor: Actor, id: string): Promise<Ticket>;
	update(actor: Actor, id: string, input: CreateTicket): Promise<Ticket>;
	updateInProject(
		actor: Actor,
		id: string,
		projectId: string,
		input: Pick<CreateTicket, "title" | "description" | "epicId">,
	): Promise<Ticket>;
	/**
	 * Dedicated priority mutation for non-archived Backlog, Ready, and In progress tickets. Identity
	 * and optional project scope are checked inside workflow serialization; wakes scheduling after commit.
	 */
	setPriority(actor: Actor, id: string, priority: TicketPriority, projectId?: string): Promise<Ticket>;
	/** Hides the ticket from the board and returns its retained data. */
	archive(actor: Actor, id: string): Promise<Ticket>;
	/** Adds, moves, or removes a ticket's parent epic in any state, including archived tickets. */
	setParent(actor: Actor, id: string, input: UpdateTicketParent): Promise<Ticket>;
	/**
	 * Cascade archive for an epic: preflight current unarchived children, then stamp the epic
	 * and its children in one store transaction. Idempotent; conflicts leave everything unchanged.
	 */
	archiveEpic(actor: Actor, epicId: string, archivedAt: string): Promise<void>;
	/** Workflow guards apply to every move; done is scheduler-owned. */
	move(actor: Actor, id: string, input: MoveTicket): Promise<Ticket>;
}
export class TicketService implements ITicketService {
	private tail: Promise<unknown> = Promise.resolve();
	constructor(
		private readonly store: ITicketStore,
		private readonly projects: IProjectStore,
		private readonly access: IAccessService,
		private readonly now: () => Date,
		private readonly workflow: ITicketWorkflowService,
		private readonly epics: Pick<IEpicStore, "get" | "archive" | "listByIds" | "childCounts">,
		private readonly wake: () => void = () => {},
	) {}
	async list(actor: Actor, includeArchived = false): Promise<Ticket[]> {
		this.access.assertOwner(actor);
		return this.enrich(actor, await this.store.list(includeArchived));
	}
	async listByIds(actor: Actor, ids: string[]): Promise<Ticket[]> {
		this.access.assertOwner(actor);
		return this.enrich(actor, await this.store.listByIds(ids));
	}
	async listByEpic(actor: Actor, epicId: string, includeArchived = false): Promise<Ticket[]> {
		this.access.assertOwner(actor);
		if (!epicIdSchema.safeParse(epicId).success) throw new TicketError("invalid-request");
		return this.enrich(actor, await this.store.listByEpic(epicId, includeArchived));
	}
	async listArchived(actor: Actor, projectId: string, after?: number) {
		this.access.assertOwner(actor);
		const page = await this.store.archivedPage(projectId, after);
		const [items, parentEpics] = await Promise.all([
			this.enrich(actor, page.items),
			this.parentSummaries(page.items.flatMap((ticket) => (ticket.epicId ? [ticket.epicId] : []))),
		]);
		return archivedTicketPageSchema.parse({ items, nextCursor: page.nextCursor ?? null, parentEpics });
	}
	private async parentSummaries(epicIds: string[]) {
		const unique = [...new Set(epicIds)];
		if (!unique.length) return [];
		const [epics, counts] = await Promise.all([this.epics.listByIds(unique), this.epics.childCounts()]);
		return epics.map((epic) => summarizeEpic(epic, counts.get(epic.id) ?? emptyEpicChildCounts()));
	}
	private async enrich(actor: Actor, tickets: Ticket[]): Promise<Ticket[]> {
		if (!tickets.length) return [];
		const [summary, capabilities] = await Promise.all([
			this.workflow.boardSummary(actor),
			this.workflow.boardCapabilities(actor, tickets),
		]);
		return tickets.map((ticket) => {
			const board: Pick<Ticket, "agentStatus" | "needsAttention" | "subtaskProgress"> =
				ticket.archivedAt || ticket.status === "done" || ticket.status === "backlog"
					? {}
					: (summary.get(ticket.id) ?? (ticket.status === "todo" ? { agentStatus: "queued" as const } : {}));
			const { subtaskProgress, ...flags } = board;
			const showProgress =
				!ticket.archivedAt
				&& ticket.status === "in-progress"
				&& resolveTicketWorkflowPreset(ticket.executionSettings) === "planner-subtasks"
				&& subtaskProgress?.titles.length;
			return {
				...ticket,
				...capabilities.get(ticket.id),
				...flags,
				...(showProgress ? { subtaskProgress } : {}),
			};
		});
	}
	async create(actor: Actor, input: CreateTicket): Promise<Ticket> {
		this.access.assertOwner(actor);
		const parsed = createTicketSchema.safeParse(input);
		if (!parsed.success) throw new TicketError("invalid-request");
		return this.serialize(async () => {
			await this.requireProject(parsed.data.projectId);
			await this.requireEpic(parsed.data.epicId, parsed.data.projectId);
			await this.validateDependencies(undefined, parsed.data.dependencyIds, undefined);
			const requestedSettings = parsed.data.executionSettings;
			const executionSettings = {
				...requestedSettings,
				permissions: requestedSettings?.permissions ?? "full-access",
			};
			if (requestedSettings) await this.workflow.validateSettings(actor, executionSettings);
			return this.store.insert({ ...parsed.data, executionSettings }, this.now().toISOString());
		});
	}
	async get(actor: Actor, id: string): Promise<Ticket> {
		this.access.assertOwner(actor);
		if (!ticketIdSchema.safeParse(id).success) throw new TicketError("invalid-request");
		const ticket = await this.store.get(id);
		if (!ticket) throw new TicketError("ticket-not-found");
		return { ...ticket, ...(await this.workflow.capabilities(actor, ticket)) };
	}
	async update(actor: Actor, id: string, input: CreateTicket): Promise<Ticket> {
		return this.updateTicket(actor, id, input);
	}
	async updateInProject(
		actor: Actor,
		id: string,
		projectId: string,
		input: Pick<CreateTicket, "title" | "description" | "epicId">,
	): Promise<Ticket> {
		return this.updateTicket(actor, id, { ...input, projectId }, projectId);
	}
	private async updateTicket(actor: Actor, id: string, input: CreateTicket, projectScope?: string): Promise<Ticket> {
		this.access.assertOwner(actor);
		const parsed = createTicketSchema.safeParse(input);
		if (!parsed.success || parsed.data.executionSettings !== undefined) throw new TicketError("invalid-request");
		return this.serialize(async () => {
			if (!ticketIdSchema.safeParse(id).success) throw new TicketError("invalid-request");
			const ticket = await this.store.get(id);
			if (!ticket || (projectScope !== undefined && ticket.projectId !== projectScope))
				throw new TicketError("ticket-not-found");
			if (ticket.archivedAt || ticket.status !== "backlog") throw new TicketError("ticket-conflict");
			await this.requireProject(parsed.data.projectId);
			const epicId = parsed.data.epicId === undefined ? ticket.epicId : parsed.data.epicId;
			if (
				(projectScope !== undefined && parsed.data.epicId !== undefined)
				|| epicId !== ticket.epicId
				|| parsed.data.projectId !== ticket.projectId
			)
				await this.requireEpic(epicId, parsed.data.projectId);
			await this.validateDependencies(id, parsed.data.dependencyIds, ticket.dependencyIds);
			await this.workflow.update(actor, id, parsed.data);
			return this.get(actor, id);
		});
	}
	async setPriority(actor: Actor, id: string, priority: TicketPriority, projectId?: string): Promise<Ticket> {
		this.access.assertOwner(actor);
		if (!ticketIdSchema.safeParse(id).success) throw new TicketError("invalid-request");
		const parsed = ticketPrioritySchema.safeParse(priority);
		if (!parsed.success) throw new TicketError("invalid-request");
		await this.workflow.setPriority(actor, id, parsed.data, projectId);
		return this.get(actor, id);
	}
	async archive(actor: Actor, id: string): Promise<Ticket> {
		this.access.assertOwner(actor);
		return this.serialize(async () => {
			const ticket = await this.get(actor, id);
			if (ticket.archivedAt) return ticket;
			await this.workflow.archive(actor, ticket, this.now().toISOString());
			return this.get(actor, id);
		});
	}
	async setParent(actor: Actor, id: string, input: UpdateTicketParent): Promise<Ticket> {
		this.access.assertOwner(actor);
		const parsed = updateTicketParentSchema.safeParse(input);
		if (!parsed.success) throw new TicketError("invalid-request");
		return this.serialize(async () => {
			if (!ticketIdSchema.safeParse(id).success) throw new TicketError("invalid-request");
			const ticket = await this.store.get(id);
			if (!ticket) throw new TicketError("ticket-not-found");
			if (parsed.data.epicId) await this.requireEpic(parsed.data.epicId, ticket.projectId);
			await this.store.updateParent(id, parsed.data.epicId);
			return this.get(actor, id);
		});
	}
	async archiveEpic(actor: Actor, epicId: string, archivedAt: string): Promise<void> {
		this.access.assertOwner(actor);
		if (!epicIdSchema.safeParse(epicId).success) throw new TicketError("invalid-request");
		await this.serialize(async () => {
			await this.workflow.assertEpicArchiveable(actor, epicId);
			await this.epics.archive(epicId, archivedAt);
			this.wake();
		});
	}
	async move(actor: Actor, id: string, input: MoveTicket): Promise<Ticket> {
		this.access.assertOwner(actor);
		const parsed = moveTicketSchema.safeParse(input);
		if (!parsed.success) throw new TicketError("invalid-request");
		return this.serialize(async () => {
			const ticket = await this.get(actor, id);
			if (ticket.archivedAt) throw new TicketError("ticket-conflict");
			if (parsed.data.beforeId) {
				const target = await this.store.get(parsed.data.beforeId);
				if (
					!target
					|| target.archivedAt
					|| target.id === id
					|| target.status !== parsed.data.status
					|| (parsed.data.scope === "global"
						? parsed.data.status === "todo" && target.priority !== ticket.priority
						: target.projectId !== ticket.projectId)
				)
					throw new TicketError("ticket-conflict");
			}
			await this.workflow.move(actor, ticket, parsed.data);
			return this.get(actor, id);
		});
	}
	private async requireProject(id: string): Promise<void> {
		if (!(await this.projects.get(id))) throw new TicketError("invalid-request");
	}
	private async requireEpic(id: string | null | undefined, projectId: string | null): Promise<void> {
		if (!id) return;
		const epic = await this.epics.get(id);
		if (!epic || epic.archivedAt || epic.projectId !== projectId) throw new TicketError("invalid-request");
	}
	/**
	 * Validates explicitly supplied dependency IDs inside the serialized mutation path: references
	 * must resolve, self-references and new selections of archived unfinished targets are rejected,
	 * existing archived unfinished references may be retained, and no prerequisite path may return
	 * to the edited ticket. Cross-project references are allowed.
	 */
	private async validateDependencies(
		id: string | undefined,
		dependencyIds: string[] | undefined,
		savedIds: string[] | undefined,
	): Promise<void> {
		if (!dependencyIds) return;
		const retained = new Set(savedIds ?? []);
		const targets = new Map<string, Ticket>();
		for (const dependencyId of dependencyIds) {
			if (dependencyId === id) throw new TicketError("invalid-request");
			const target = await this.store.get(dependencyId);
			if (!target) throw new TicketError("invalid-request");
			if (target.archivedAt && target.status !== "done" && !retained.has(dependencyId))
				throw new TicketError("invalid-request");
			targets.set(dependencyId, target);
		}
		const queue = [...dependencyIds];
		const visited = new Set<string>();
		while (queue.length > 0) {
			const dependencyId = queue.shift()!;
			if (dependencyId === id) throw new TicketError("invalid-request");
			if (visited.has(dependencyId)) continue;
			visited.add(dependencyId);
			const target = targets.get(dependencyId) ?? (await this.store.get(dependencyId));
			queue.push(...(target?.dependencyIds ?? []));
		}
	}
	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const next = this.tail.then(operation);
		this.tail = next.catch(() => {});
		return next;
	}
}

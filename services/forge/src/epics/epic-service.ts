import {
	createEpicSchema,
	editEpicSchema,
	epicIdSchema,
	archivedEpicPageSchema,
	type EditEpic,
	type CreateEpic,
	type ArchivedEpicPage,
	type EpicSummary,
	type EpicDetail,
} from "@forge/contracts/tickets";

import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import type { IProjectStore } from "../projects/project-store.ts";
import type { ITicketService } from "../tickets/ticket-service.ts";
import { emptyEpicChildCounts, summarizeEpic } from "./epic-counts.ts";
import type { IEpicStore } from "./epic-store.ts";
import { EpicError } from "./errors.ts";

export interface IEpicService {
	list(actor: Actor, includeArchived?: boolean): Promise<EpicSummary[]>;
	/** Owner-only keyset page of a project's archived epics, at most 100 per request. */
	listArchived(actor: Actor, projectId: string, after?: number): Promise<ArchivedEpicPage>;
	get(actor: Actor, id: string): Promise<EpicDetail>;
	create(actor: Actor, input: CreateEpic): Promise<EpicDetail>;
	update(actor: Actor, id: string, input: EditEpic): Promise<EpicDetail>;
	updateInProject(actor: Actor, id: string, projectId: string, input: EditEpic): Promise<EpicDetail>;
	/** Archives the epic and every current unarchived child with one timestamp. Idempotent. */
	archive(actor: Actor, id: string): Promise<EpicDetail>;
}
export class EpicService implements IEpicService {
	constructor(
		private readonly store: IEpicStore,
		private readonly tickets: Pick<ITicketService, "listByEpic" | "archiveEpic">,
		private readonly access: IAccessService,
		private readonly now: () => Date,
		private readonly projects: IProjectStore,
	) {}
	async list(actor: Actor, includeArchived = false): Promise<EpicSummary[]> {
		this.access.assertOwner(actor);
		// One grouped count query replaces full ticket hydration and workflow enrichment.
		const [epics, counts] = await Promise.all([this.store.list(includeArchived), this.store.childCounts()]);
		return epics.map((epic) => summarizeEpic(epic, counts.get(epic.id) ?? emptyEpicChildCounts()));
	}
	async listArchived(actor: Actor, projectId: string, after?: number): Promise<ArchivedEpicPage> {
		this.access.assertOwner(actor);
		const [page, counts] = await Promise.all([this.store.archivedPage(projectId, after), this.store.childCounts()]);
		return archivedEpicPageSchema.parse({
			items: page.items.map((epic) => summarizeEpic(epic, counts.get(epic.id) ?? emptyEpicChildCounts())),
			nextCursor: page.nextCursor ?? null,
		});
	}
	async get(actor: Actor, id: string): Promise<EpicDetail> {
		this.access.assertOwner(actor);
		if (!epicIdSchema.safeParse(id).success) throw new EpicError("invalid-request");
		const epic = await this.store.get(id);
		if (!epic) throw new EpicError("epic-not-found");
		// Archived epics retain every current child; summary counts still follow active children only.
		const children = await this.tickets.listByEpic(actor, id, !!epic.archivedAt);
		return {
			...summarizeEpic(
				epic,
				children.reduce((counts, ticket) => {
					if (!ticket.archivedAt) counts[ticket.status]++;
					return counts;
				}, emptyEpicChildCounts()),
			),
			children,
		};
	}
	async archive(actor: Actor, id: string): Promise<EpicDetail> {
		this.access.assertOwner(actor);
		if (!epicIdSchema.safeParse(id).success) throw new EpicError("invalid-request");
		if (!(await this.store.get(id))) throw new EpicError("epic-not-found");
		await this.tickets.archiveEpic(actor, id, this.now().toISOString());
		return this.get(actor, id);
	}
	async create(actor: Actor, input: CreateEpic): Promise<EpicDetail> {
		this.access.assertOwner(actor);
		const parsed = createEpicSchema.safeParse(input);
		if (!parsed.success || !(await this.projects.get(parsed.data.projectId)))
			throw new EpicError("invalid-request");
		const epic = await this.store.insert(parsed.data, this.now().toISOString());
		return this.get(actor, epic.id);
	}
	async update(actor: Actor, id: string, input: EditEpic): Promise<EpicDetail> {
		return this.updateEpic(actor, id, input);
	}
	async updateInProject(actor: Actor, id: string, projectId: string, input: EditEpic): Promise<EpicDetail> {
		return this.updateEpic(actor, id, input, projectId);
	}
	private async updateEpic(actor: Actor, id: string, input: EditEpic, projectScope?: string): Promise<EpicDetail> {
		this.access.assertOwner(actor);
		const parsed = editEpicSchema.safeParse(input);
		if (!parsed.success || !epicIdSchema.safeParse(id).success) throw new EpicError("invalid-request");
		const epic = await this.store.get(id);
		if (!epic || (projectScope !== undefined && epic.projectId !== projectScope))
			throw new EpicError("epic-not-found");
		await this.store.update(id, parsed.data);
		return this.get(actor, id);
	}
}

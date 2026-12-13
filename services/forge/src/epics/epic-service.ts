import {
	createEpicSchema,
	editEpicSchema,
	epicIdSchema,
	type EditEpic,
	type CreateEpic,
	type EpicSummary,
	type EpicDetail,
	type Epic,
	type Ticket,
} from "@forge/contracts/tickets";

import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import type { IProjectStore } from "../projects/project-store.ts";
import type { ITicketService } from "../tickets/ticket-service.ts";
import type { IEpicStore } from "./epic-store.ts";
import { EpicError } from "./errors.ts";

export interface IEpicService {
	list(actor: Actor, includeArchived?: boolean): Promise<EpicSummary[]>;
	get(actor: Actor, id: string): Promise<EpicDetail>;
	create(actor: Actor, input: CreateEpic): Promise<EpicDetail>;
	update(actor: Actor, id: string, input: EditEpic): Promise<EpicDetail>;
	updateInProject(actor: Actor, id: string, projectId: string, input: EditEpic): Promise<EpicDetail>;
	/** Archives the epic and every current unarchived child with one timestamp. Idempotent. */
	archive(actor: Actor, id: string): Promise<EpicDetail>;
}
const summarize = (epic: Epic, children: Ticket[]): EpicSummary => {
	const counts = { backlog: 0, todo: 0, "in-progress": 0, done: 0 };
	for (const ticket of children) counts[ticket.status]++;
	return {
		...epic,
		counts,
		total: children.length,
		done: counts.done,
		complete: children.length > 0 && counts.done === children.length,
	};
};
export class EpicService implements IEpicService {
	constructor(
		private readonly store: IEpicStore,
		private readonly tickets: Pick<ITicketService, "list" | "archiveEpic">,
		private readonly access: IAccessService,
		private readonly now: () => Date,
		private readonly projects: IProjectStore,
	) {}
	async list(actor: Actor, includeArchived = false): Promise<EpicSummary[]> {
		this.access.assertOwner(actor);
		const [epics, tickets] = await Promise.all([this.store.list(includeArchived), this.tickets.list(actor)]);
		return epics.map((epic) =>
			summarize(
				epic,
				tickets.filter((ticket) => !ticket.archivedAt && ticket.epicId === epic.id),
			),
		);
	}
	async get(actor: Actor, id: string): Promise<EpicDetail> {
		this.access.assertOwner(actor);
		if (!epicIdSchema.safeParse(id).success) throw new EpicError("invalid-request");
		const epic = await this.store.get(id);
		if (!epic) throw new EpicError("epic-not-found");
		// Archived epics retain every current child; summary counts still follow active children only.
		const children = (await this.tickets.list(actor, !!epic.archivedAt)).filter((ticket) => ticket.epicId === id);
		return {
			...summarize(
				epic,
				children.filter((ticket) => !ticket.archivedAt),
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

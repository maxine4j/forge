import {
	resolveTicketWorkflowPreset,
	ticketExecutionSettingsSchema,
	ticketPrioritySchema,
	type TicketPriority,
	type TicketExecutionSettings,
} from "@forge/contracts/tickets";
import {
	createTicketSchema,
	ticketDependencyIdsSchema,
	ticketSchema,
	type CreateTicket,
	type MoveTicket,
	type Ticket,
} from "@forge/contracts/tickets";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";
import type { SqlStatement } from "../database/types.ts";
import { epicTable } from "../epics/epic-store.ts";
import { TicketError } from "./errors.ts";
import { historyTables } from "./ticket-history-store.ts";
import { migrateTicketProjects } from "./ticket-project-migration.ts";

export const ticketCompletionsTable: SqlStatement = {
	sql: "CREATE TABLE IF NOT EXISTS ticket_completions (ticketId TEXT PRIMARY KEY REFERENCES tickets(id), completedAt TEXT NOT NULL)",
};

const fields =
	"id, epicId, title, description, status, createdAt, archivedAt, executionSettings, projectId, dependencyIds, priority";
const columns = `${fields},
 CASE WHEN status='done' THEN COALESCE(
  (SELECT at FROM ticket_history WHERE ticketId=tickets.id AND type='status' AND status='done' AND bootstrapped=0 ORDER BY id DESC LIMIT 1),
  (SELECT completedAt FROM ticket_completions WHERE ticketId=tickets.id)
 ) END AS completedAt`;
const rowSchema = ticketSchema.extend({
	executionSettings: z
		.string()
		.nullable()
		.transform((value) => (value === null ? undefined : ticketExecutionSettingsSchema.parse(JSON.parse(value)))),
	dependencyIds: z
		.string()
		.nullable()
		.transform((value) => (value === null ? undefined : ticketDependencyIdsSchema.parse(JSON.parse(value)))),
	archivedAt: ticketSchema.shape.archivedAt.nullable(),
	completedAt: ticketSchema.shape.completedAt.nullable(),
});
const decode = (row: unknown): Ticket => {
	const { archivedAt, completedAt, ...ticket } = rowSchema.parse(row);
	return ticketSchema.parse({ ...ticket, ...(archivedAt && { archivedAt }), ...(completedAt && { completedAt }) });
};

type ConfigurationEvent = "workflow-selected" | "agent-assigned" | "title-updated" | "description-updated";
/** Appends one configuration fact to the ticket's current visit; a missing visit falls back to its own row. */
const configurationChange = (
	id: string,
	status: Ticket["status"],
	at: string,
	type: ConfigurationEvent,
	reason?: string,
): SqlStatement => ({
	sql: `INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome,reason)
	 SELECT ?,?,(SELECT MAX(id) FROM ticket_history WHERE ticketId=? AND type='status'),?,?,'completed',?`,
	parameters: [id, at, id, status, type, reason ?? null],
});

/** Shared global column ordering for owner moves and workflow transitions. */
export const boardMoveStatements = (id: string, input: MoveTicket, at: string): SqlStatement[] => [
	{
		sql: `INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome)
		 SELECT t.id,?,h.id,t.status,'canceled','canceled' FROM tickets t JOIN ticket_history h ON h.ticketId=t.id
		 WHERE t.id=? AND ((t.status='in-progress' AND ? NOT IN ('in-progress','done')) OR (t.status='todo' AND ?='backlog'))
		 AND h.id=(SELECT MAX(id) FROM ticket_history WHERE ticketId=t.id AND type='status')`,
		parameters: [at, id, input.status, input.status],
	},
	{
		sql: "INSERT INTO ticket_history(ticketId,at,status,type,outcome) SELECT id,?,?,'status','completed' FROM tickets WHERE id=? AND status<>?",
		parameters: [at, input.status, id, input.status],
	},
	{
		sql: "UPDATE tickets SET position=position+1 WHERE status=? AND archivedAt IS NULL AND position >= (SELECT position FROM tickets WHERE id=?)",
		parameters: [input.status, input.beforeId ?? null],
	},
	{
		sql: "UPDATE tickets SET status=?,position=COALESCE((SELECT position-1 FROM tickets WHERE id=?),(SELECT COALESCE(MAX(position),0)+1 FROM tickets WHERE status=? AND archivedAt IS NULL)) WHERE id=?",
		parameters: [input.status, input.beforeId ?? null, input.status, id],
	},
];
export interface ITicketStore {
	updateSettings(id: string, settings: TicketExecutionSettings): Promise<void>;
	/** Allocates an immutable global key; at most 1000 active tickets on the board. */
	insert(input: CreateTicket, createdAt: string): Promise<Ticket>;
	get(id: string): Promise<Ticket | undefined>;
	list(includeArchived?: boolean): Promise<Ticket[]>;
	/** Batch-fetch tickets by key; missing keys are skipped, order follows the board ordering. */
	listByIds(ids: string[]): Promise<Ticket[]>;
	/** Tickets of one epic in board order; archived children join only when requested. */
	listByEpic(epicId: string, includeArchived?: boolean): Promise<Ticket[]>;
	/** Keyset page of a project's archived tickets in numeric key order, at most 100 per call. */
	archivedPage(projectId: string, after?: number): Promise<{ items: Ticket[]; nextCursor?: number }>;
	archive(id: string, archivedAt: string): Promise<void>;
	update(id: string, input: CreateTicket): Promise<void>;
	/** Writes only the epic membership; all other ticket fields stay untouched. */
	updateParent(id: string, epicId: string | null): Promise<void>;
	/** Writes only the ticket priority; status, position, and all other fields stay untouched. */
	updatePriority(id: string, priority: TicketPriority): Promise<void>;
	move(id: string, input: MoveTicket): Promise<void>;
	/** Number of non-archived tickets currently on the board as In progress. */
	countInProgress(): Promise<number>;
	/** The first non-archived Ready ticket in board order; undefined when the Ready column is empty. */
	firstReady(): Promise<string | undefined>;
}
export interface ITicketBranchLookup {
	findByWorkspaceBranch(projectId: string, branch: string): Promise<Ticket | undefined>;
}
export class TicketStore implements ITicketStore, ITicketBranchLookup {
	constructor(
		private readonly database: IDatabase,
		private readonly now: () => Date = () => new Date(),
	) {}
	async initialize(): Promise<void> {
		await this.guard(() =>
			this.database.transaction([
				epicTable,
				{
					sql: "CREATE TABLE IF NOT EXISTS tickets (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('TASK-' || number) STORED UNIQUE, epicId TEXT REFERENCES epics(id), title TEXT NOT NULL, description TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'backlog' CHECK(status IN ('backlog','todo','in-progress','done')), position INTEGER NOT NULL, createdAt TEXT NOT NULL, archivedAt TEXT, executionSettings TEXT, projectId TEXT REFERENCES projects(id), priority TEXT NOT NULL DEFAULT 'P3' CHECK(priority IN ('P0','P1','P2','P3','P4')))",
				},
				{
					sql: "CREATE INDEX IF NOT EXISTS tickets_board ON tickets(status,position,number) WHERE archivedAt IS NULL",
				},
				{ sql: "CREATE INDEX IF NOT EXISTS tickets_epic ON tickets(epicId)" },
				{
					sql: "CREATE INDEX IF NOT EXISTS tickets_active_list ON tickets(position,number) WHERE archivedAt IS NULL",
				},
				{
					sql: "CREATE INDEX IF NOT EXISTS tickets_epic_active ON tickets(epicId,status) WHERE archivedAt IS NULL",
				},
				{
					sql: "CREATE TRIGGER IF NOT EXISTS tickets_capacity BEFORE INSERT ON tickets WHEN (SELECT COUNT(*) FROM tickets WHERE archivedAt IS NULL)>=1000 BEGIN SELECT RAISE(ABORT,'Board capacity reached'); END",
				},
				...historyTables,
				ticketCompletionsTable,
				{
					sql: "INSERT INTO ticket_history(ticketId,at,status,type,outcome,bootstrapped) SELECT id,?,status,'status','completed',1 FROM tickets WHERE NOT EXISTS (SELECT 1 FROM ticket_history WHERE ticketId=tickets.id)",
					parameters: [this.now().toISOString()],
				},
			]),
		);
		await this.guard(async () => {
			// Legacy databases may predate execution settings; the creation trigger reads the column.
			const columns = await this.database.all(
				"SELECT name FROM pragma_table_info('tickets') WHERE name='executionSettings'",
			);
			if (!columns.length) await this.database.run("ALTER TABLE tickets ADD COLUMN executionSettings TEXT");
		});
		await this.guard(async () => {
			// Legacy databases may predate ticket dependencies; the column stays nullable JSON text.
			const columns = await this.database.all(
				"SELECT name FROM pragma_table_info('tickets') WHERE name='dependencyIds'",
			);
			if (!columns.length) await this.database.run("ALTER TABLE tickets ADD COLUMN dependencyIds TEXT");
		});
		await this.guard(async () => {
			// Legacy databases may predate priorities; every existing row keeps the P3 default.
			const columns = await this.database.all(
				"SELECT name FROM pragma_table_info('tickets') WHERE name='priority'",
			);
			if (!columns.length)
				await this.database.run(
					"ALTER TABLE tickets ADD COLUMN priority TEXT NOT NULL DEFAULT 'P3' CHECK(priority IN ('P0','P1','P2','P3','P4'))",
				);
		});
		await this.guard(async () => {
			const columns = await this.database.all(
				"SELECT name FROM pragma_table_info('ticket_history') WHERE name='subtaskNumber'",
			);
			if (!columns.length) await this.database.run("ALTER TABLE ticket_history ADD COLUMN subtaskNumber INTEGER");
		});
		await this.guard(async () => {
			// Legacy databases may predate accepted-handoff numbering; the column stays nullable.
			const columns = await this.database.all(
				"SELECT name FROM pragma_table_info('ticket_history') WHERE name='handoffNumber'",
			);
			if (!columns.length) await this.database.run("ALTER TABLE ticket_history ADD COLUMN handoffNumber INTEGER");
		});
		await this.guard(() => migrateTicketProjects(this.database));
		await this.guard(() =>
			// Legacy tickets tables lack projectId until the migration above; the archive index needs it.
			this.database.run(
				"CREATE INDEX IF NOT EXISTS tickets_archive_project ON tickets(projectId,number) WHERE archivedAt IS NOT NULL",
			),
		);
	}
	async insert(input: CreateTicket, createdAt: string): Promise<Ticket> {
		return this.guard(async () => {
			const ticket = createTicketSchema.parse(input);
			ticketSchema.shape.createdAt.parse(createdAt);
			const rows = await this.database.all(
				`INSERT INTO tickets(title,description,createdAt,executionSettings,epicId,projectId,dependencyIds,priority,position)
				 VALUES(?,?,?,?,?,?,?,?,COALESCE((SELECT MAX(position)+1 FROM tickets WHERE status='backlog' AND archivedAt IS NULL),1))
				 RETURNING ${fields}, NULL AS completedAt`,
				[
					ticket.title,
					ticket.description,
					createdAt,
					ticket.executionSettings ? JSON.stringify(ticket.executionSettings) : null,
					ticket.epicId ?? null,
					ticket.projectId,
					ticket.dependencyIds ? JSON.stringify(ticket.dependencyIds) : null,
					ticket.priority,
				],
			);
			return decode(rows.at(0));
		});
	}
	async get(id: string): Promise<Ticket | undefined> {
		return this.guard(async () => {
			const rows = await this.database.all(`SELECT ${columns} FROM tickets WHERE id=?`, [id]);
			return rows.length ? decode(rows[0]) : undefined;
		});
	}
	async findByWorkspaceBranch(projectId: string, branch: string): Promise<Ticket | undefined> {
		const prefix = "forge/workspace/";
		if (!branch.startsWith(prefix)) return undefined;
		const workspaceId = z.uuid().safeParse(branch.slice(prefix.length));
		if (!workspaceId.success) return undefined;
		return this.guard(async () => {
			const [row] = await this.database.all(
				`SELECT ${columns} FROM tickets WHERE projectId=? AND id=(
				 SELECT h.ticketId FROM ticket_history_workspaces w JOIN ticket_history h ON h.id=w.visitId
				 WHERE w.workspaceId=?
				)`,
				[projectId, workspaceId.data],
			);
			return row === undefined ? undefined : decode(row);
		});
	}
	async list(includeArchived = false): Promise<Ticket[]> {
		return this.guard(async () =>
			(
				await this.database.all(
					`SELECT ${columns} FROM tickets ${includeArchived ? "" : "WHERE archivedAt IS NULL"} ORDER BY position,number`,
				)
			).map(decode),
		);
	}
	async listByIds(ids: string[]): Promise<Ticket[]> {
		const unique = [...new Set(ids)];
		if (!unique.length) return [];
		return this.guard(async () =>
			(
				await this.database.all(
					`SELECT ${columns} FROM tickets WHERE id IN (${unique.map(() => "?").join(",")}) ORDER BY position,number`,
					unique,
				)
			).map(decode),
		);
	}
	async listByEpic(epicId: string, includeArchived = false): Promise<Ticket[]> {
		return this.guard(async () =>
			(
				await this.database.all(
					`SELECT ${columns} FROM tickets WHERE epicId=? ${includeArchived ? "" : "AND archivedAt IS NULL"} ORDER BY position,number`,
					[epicId],
				)
			).map(decode),
		);
	}
	async archivedPage(projectId: string, after?: number): Promise<{ items: Ticket[]; nextCursor?: number }> {
		return this.guard(async () => {
			// One lookahead row distinguishes a final page from more remaining rows. The forced index keeps the seek on the archive cursor key.
			const rows = await this.database.all(
				`SELECT ${columns} FROM tickets INDEXED BY tickets_archive_project WHERE projectId=? AND archivedAt IS NOT NULL AND number>? ORDER BY number LIMIT 101`,
				[projectId, after ?? 0],
			);
			const items = rows.slice(0, 100).map(decode);
			const last = items.at(-1);
			return rows.length > 100 && last ? { items, nextCursor: Number(last.id.slice("TASK-".length)) } : { items };
		});
	}
	async listForCost(): Promise<
		{ id: string; title: string; status: Ticket["status"]; epicId?: string; archivedAt?: string }[]
	> {
		return this.guard(async () => {
			const tickets: {
				id: string;
				title: string;
				status: Ticket["status"];
				epicId?: string;
				archivedAt?: string;
			}[] = [];
			const schema = ticketSchema
				.pick({ id: true, title: true, status: true, epicId: true })
				.extend({ archivedAt: z.string().nullable() });
			for (let offset = 0; ; offset += 500) {
				const rows = await this.database.all(
					"SELECT id,title,status,epicId,archivedAt FROM tickets ORDER BY number LIMIT 500 OFFSET ?",
					[offset],
				);
				for (const row of rows) {
					const { archivedAt, epicId, ...ticket } = schema.parse(row);
					tickets.push({ ...ticket, ...(epicId && { epicId }), ...(archivedAt && { archivedAt }) });
				}
				if (rows.length < 500) return tickets;
			}
		});
	}
	async archive(id: string, archivedAt: string): Promise<void> {
		await this.guard(async () => {
			ticketSchema.shape.archivedAt.unwrap().parse(archivedAt);
			if (
				(await this.database.run("UPDATE tickets SET archivedAt=COALESCE(archivedAt,?) WHERE id=?", [
					archivedAt,
					id,
				])) !== 1
			)
				throw new TicketError("ticket-not-found");
		});
	}
	async updateParent(id: string, epicId: string | null): Promise<void> {
		await this.guard(async () => {
			if ((await this.database.run("UPDATE tickets SET epicId=? WHERE id=?", [epicId, id])) !== 1)
				throw new TicketError("ticket-not-found");
		});
	}
	async updatePriority(id: string, priority: TicketPriority): Promise<void> {
		await this.guard(async () => {
			ticketPrioritySchema.parse(priority);
			if ((await this.database.run("UPDATE tickets SET priority=? WHERE id=?", [priority, id])) !== 1)
				throw new TicketError("ticket-not-found");
		});
	}
	async update(id: string, input: CreateTicket): Promise<void> {
		await this.guard(async () => {
			const fields = createTicketSchema.parse(input);
			const current = await this.get(id);
			if (!current) throw new TicketError("ticket-not-found");
			const at = this.now().toISOString();
			const changes = [
				...(current.title === fields.title
					? []
					: [configurationChange(id, current.status, at, "title-updated")]),
				...(current.description === fields.description
					? []
					: [configurationChange(id, current.status, at, "description-updated")]),
			];
			await this.database.transaction([
				...changes,
				{
					sql: "UPDATE tickets SET title=?,description=?,projectId=? WHERE id=?",
					parameters: [fields.title, fields.description, fields.projectId, id],
				},
				...(fields.epicId === undefined
					? []
					: [{ sql: "UPDATE tickets SET epicId=? WHERE id=?", parameters: [fields.epicId, id] }]),
				...(fields.dependencyIds === undefined
					? []
					: [
							{
								sql: "UPDATE tickets SET dependencyIds=? WHERE id=?",
								parameters: [JSON.stringify(fields.dependencyIds), id],
							},
						]),
			]);
		});
	}
	async updateSettings(id: string, settings: TicketExecutionSettings): Promise<void> {
		await this.guard(async () => {
			const parsed = ticketExecutionSettingsSchema.parse(settings);
			const current = await this.get(id);
			if (!current) throw new TicketError("ticket-not-found");
			const at = this.now().toISOString();
			const preset = resolveTicketWorkflowPreset(parsed);
			const agent = (role: "Planner" | "Implementer", previous?: string, next?: string) =>
				previous === next
					? []
					: [
							configurationChange(
								id,
								current.status,
								at,
								"agent-assigned",
								next ? `${role}: ${next}` : `${role}: removed`,
							),
						];
			const changes = [
				...(resolveTicketWorkflowPreset(current.executionSettings) === preset
					? []
					: [configurationChange(id, current.status, at, "workflow-selected", preset)]),
				...agent("Planner", current.executionSettings?.plannerAgentId, parsed.plannerAgentId),
				...agent("Implementer", current.executionSettings?.implementerAgentId, parsed.implementerAgentId),
			];
			await this.database.transaction([
				...changes,
				{
					sql: "UPDATE tickets SET executionSettings=? WHERE id=?",
					parameters: [JSON.stringify(parsed), id],
				},
			]);
		});
	}
	async move(id: string, input: MoveTicket): Promise<void> {
		await this.guard(() => this.database.transaction(boardMoveStatements(id, input, this.now().toISOString())));
	}
	async countInProgress(): Promise<number> {
		return this.guard(async () => {
			const rows = await this.database.all(
				"SELECT COUNT(*) AS count FROM tickets WHERE status='in-progress' AND archivedAt IS NULL",
			);
			return z.object({ count: z.int().nonnegative() }).parse(rows.at(0)).count;
		});
	}
	async firstReady(): Promise<string | undefined> {
		return this.guard(async () => {
			const rows = await this.database.all(
				"SELECT id FROM tickets WHERE status='todo' AND archivedAt IS NULL ORDER BY position,number LIMIT 1",
			);
			return rows.length ? z.object({ id: z.string() }).parse(rows[0]).id : undefined;
		});
	}
	private async guard<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (cause) {
			if (cause instanceof TicketError) throw cause;
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
}

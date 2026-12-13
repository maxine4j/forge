import {
	epicSchema,
	createEpicSchema,
	editEpicSchema,
	type Epic,
	type EditEpic,
	type CreateEpic,
} from "@forge/contracts/tickets";

import type { IDatabase } from "../database/sqlite-database.ts";
import { EpicError } from "./errors.ts";

export const epicTable = {
	sql: "CREATE TABLE IF NOT EXISTS epics (number INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT GENERATED ALWAYS AS ('EPIC-' || number) STORED UNIQUE, title TEXT NOT NULL, description TEXT NOT NULL, createdAt TEXT NOT NULL, archivedAt TEXT, projectId TEXT REFERENCES projects(id))",
};
const epicFields = "id,title,description,createdAt,projectId,archivedAt";
const rowSchema = epicSchema.extend({ archivedAt: epicSchema.shape.archivedAt.nullable() });
/** SQL NULL archive stamps decode to an omitted response field; SQL values stay verbatim. */
const decode = (row: unknown): Epic => {
	const { archivedAt, ...rest } = rowSchema.parse(row);
	return epicSchema.parse({ ...rest, ...(archivedAt && { archivedAt }) });
};
export interface IEpicStore {
	list(includeArchived?: boolean): Promise<Epic[]>;
	get(id: string): Promise<Epic | undefined>;
	insert(input: CreateEpic, createdAt: string): Promise<Epic>;
	update(id: string, input: EditEpic): Promise<void>;
	archive(id: string, archivedAt: string): Promise<void>;
}
export class EpicStore implements IEpicStore {
	private tail: Promise<unknown> = Promise.resolve();
	constructor(private readonly database: IDatabase) {}
	async initialize(): Promise<void> {
		await this.guard(() => this.database.transaction([epicTable]));
		await this.guard(async () => {
			// Legacy databases may predate epic archiving; the column stays nullable.
			const columns = await this.database.all(
				"SELECT name FROM pragma_table_info('epics') WHERE name='archivedAt'",
			);
			if (!columns.length) await this.database.run("ALTER TABLE epics ADD COLUMN archivedAt TEXT");
		});
	}
	async list(includeArchived = false): Promise<Epic[]> {
		return this.guard(async () => {
			const values: Epic[] = [];
			for (let offset = 0; ; offset += 500) {
				const rows = await this.database.all(
					`SELECT ${epicFields} FROM epics ${includeArchived ? "" : "WHERE archivedAt IS NULL"} ORDER BY number LIMIT 500 OFFSET ?`,
					[offset],
				);
				values.push(...rows.map(decode));
				if (rows.length < 500) return values;
			}
		});
	}
	async get(id: string): Promise<Epic | undefined> {
		return this.guard(async () => {
			const rows = await this.database.all(`SELECT ${epicFields} FROM epics WHERE id=?`, [id]);
			return rows.length ? decode(rows[0]) : undefined;
		});
	}
	async insert(input: CreateEpic, createdAt: string): Promise<Epic> {
		const next = this.tail.then(() =>
			this.guard(async () => {
				const fields = createEpicSchema.parse(input);
				epicSchema.shape.createdAt.parse(createdAt);
				// RETURNING keeps allocation and the returned identity in the same statement.
				const rows = await this.database.all(
					`INSERT INTO epics(title,description,createdAt,projectId) VALUES(?,?,?,?) RETURNING ${epicFields}`,
					[fields.title, fields.description, createdAt, fields.projectId],
				);
				return decode(rows[0]);
			}),
		);
		this.tail = next.catch(() => {});
		return next;
	}
	async update(id: string, input: EditEpic): Promise<void> {
		await this.guard(async () => {
			const fields = editEpicSchema.parse(input);
			if (
				(await this.database.run("UPDATE epics SET title=?,description=? WHERE id=? AND archivedAt IS NULL", [
					fields.title,
					fields.description,
					id,
				])) !== 1
			)
				throw new EpicError("epic-not-found");
		});
	}
	async archive(id: string, archivedAt: string): Promise<void> {
		await this.guard(async () => {
			epicSchema.shape.archivedAt.parse(archivedAt);
			// One transaction keeps the epic and its current children consistent; COALESCE preserves earlier stamps on retries.
			await this.database.transaction([
				{ sql: "UPDATE epics SET archivedAt=COALESCE(archivedAt,?) WHERE id=?", parameters: [archivedAt, id] },
				{
					sql: "UPDATE tickets SET archivedAt=COALESCE(archivedAt,?) WHERE epicId=? AND archivedAt IS NULL",
					parameters: [archivedAt, id],
				},
			]);
		});
	}
	private async guard<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (cause) {
			if (cause instanceof EpicError) throw cause;
			throw new EpicError("epic-unavailable", { cause });
		}
	}
}

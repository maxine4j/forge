import { z } from "zod";

import type { ChatCompletionDecision, IChatCompletionRecorder } from "../agents/types.ts";
import type { IDatabase } from "../database/sqlite-database.ts";
import { normalizeTicketWorkflow, type TicketWorkflowRecord } from "./types.ts";

export function workflowNotificationKeys(job: TicketWorkflowRecord, status = "in-progress"): string[] {
	const attempt = `${job.plannerId ?? ""}:${job.implementerId ?? ""}:${job.turnId ?? ""}`;
	const keys: string[] = [];
	if (["setup-failed", "failed", "uncertain"].includes(job.state)) keys.push(`${job.state}:${attempt}`);
	// Quota notifications key on the interruption identity so refreshes and polling keep one notification.
	if (status === "in-progress" && job.state === "quota-wait")
		keys.push(`quota:${job.quotaWait?.threadId ?? ""}:${job.quotaWait?.turnId ?? ""}`);
	if (
		status === "in-progress"
		&& (job.state === "idle" || job.state === "failed")
		&& job.phase === "planning"
		&& job.plan
		&& !job.approvedRevision
	)
		keys.push(`plan:${job.plan.revision}`);
	if (status === "in-progress" && job.state === "idle" && job.phase === "review") keys.push(`review:${attempt}`);
	if (job.cleanupFailed || job.resetError) keys.push(`cleanup:${attempt}`);
	return keys;
}

export interface NotificationMetadata {
	id: string;
	source: string;
	condition: string;
	at: string;
	archivedAt: string | null;
	/** Only delivered chat-completion occurrences carry a bounded excerpt. */
	excerpt: string | null;
}
export interface INotificationStore extends IChatCompletionRecorder {
	sync(source: string, conditions: string[], observedAt?: string): Promise<void>;
	syncWorkflow(job: TicketWorkflowRecord, observedAt?: string): Promise<void>;
	read(): Promise<NotificationMetadata[]>;
	readVisible(): Promise<NotificationMetadata[]>;
	archive(id: string): Promise<void>;
	workflows(): Promise<TicketWorkflowRecord[]>;
}

const notificationMetadataSchema = z.object({
	id: z.string(),
	source: z.string(),
	condition: z.string(),
	at: z.iso.datetime(),
	archivedAt: z.iso.datetime().nullable(),
	excerpt: z.string().nullable(),
});

/** Preserves Markdown structure within the 240-code-point excerpt, including the truncation ellipsis. */
export function normalizeChatExcerpt(value?: string): string {
	const text = value
		?.replace(/\r\n?/g, "\n")
		.replace(/\p{Cc}/gu, (character) => (character === "\n" || character === "\t" ? character : " "))
		.replace(/^(?:[ \t]*\n)+/, "")
		.trimEnd();
	if (!text?.trim()) return "Response complete";
	const codePoints = Array.from(text);
	if (codePoints.length <= 240) return text;
	return `${codePoints.slice(0, 239).join("")}…`;
}

/** Persists notification identities, first-observed times, archival and chat completion excerpts. */
export class NotificationStore implements INotificationStore {
	private tail: Promise<unknown> = Promise.resolve();
	constructor(
		private readonly database: IDatabase,
		private readonly now: () => Date,
	) {}
	async initialize(): Promise<void> {
		await this.database.run(`CREATE TABLE IF NOT EXISTS ticket_notifications (
			id INTEGER PRIMARY KEY AUTOINCREMENT, source TEXT NOT NULL, condition TEXT NOT NULL,
			at TEXT NOT NULL, UNIQUE(source,condition))`);
		const columns = z
			.array(z.object({ name: z.string() }))
			.parse(await this.database.all("PRAGMA table_info(ticket_notifications)"));
		if (!columns.some(({ name }) => name === "archivedAt"))
			await this.database.run("ALTER TABLE ticket_notifications ADD COLUMN archivedAt TEXT");
		if (!columns.some(({ name }) => name === "excerpt"))
			await this.database.run("ALTER TABLE ticket_notifications ADD COLUMN excerpt TEXT");
		await this.database.run(
			"CREATE INDEX IF NOT EXISTS ticket_notifications_visible_id ON ticket_notifications(id) WHERE archivedAt IS NULL",
		);
	}
	archive(id: string): Promise<void> {
		const operation = this.tail.then(async () => {
			await this.database.run("UPDATE ticket_notifications SET archivedAt=? WHERE id=? AND archivedAt IS NULL", [
				this.now().toISOString(),
				id,
			]);
		});
		this.tail = operation.catch(() => {});
		return operation;
	}
	sync(source: string, conditions: string[], observedAt?: string): Promise<void> {
		const operation = this.tail.then(async () => {
			const at = observedAt ?? this.now().toISOString();
			await this.database.transaction([
				{
					sql: `DELETE FROM ticket_notifications WHERE source=?${conditions.length ? ` AND condition NOT IN (${conditions.map(() => "?").join(",")})` : ""}`,
					parameters: [source, ...conditions],
				},
				...conditions.map((condition) => ({
					sql: "INSERT OR IGNORE INTO ticket_notifications(source,condition,at) VALUES(?,?,?)",
					parameters: [source, condition, at],
				})),
			]);
		});
		this.tail = operation.catch(() => {});
		return operation;
	}
	/** Deduplicates on (source, condition); chat-completion rows never pass through sync() cleanup. */
	recordChatCompletion(
		chatId: string,
		turnId: string,
		observedAt: string,
		decision: ChatCompletionDecision,
	): Promise<void> {
		const operation = this.tail.then(async () => {
			await this.database.run(
				"INSERT OR IGNORE INTO ticket_notifications(source,condition,at,archivedAt,excerpt) VALUES(?,?,?,?,?)",
				[
					`chat-completion:${chatId}`,
					turnId,
					observedAt,
					decision.kind === "suppress" ? observedAt : null,
					decision.kind === "deliver" ? normalizeChatExcerpt(decision.excerpt) : null,
				],
			);
		});
		this.tail = operation.catch(() => {});
		return operation;
	}
	async read(): Promise<NotificationMetadata[]> {
		await this.tail;
		const result: NotificationMetadata[] = [];
		for (let offset = 0; ; offset += 500) {
			const rows = await this.database.all(
				"SELECT CAST(id AS TEXT) AS id,source,condition,at,archivedAt,excerpt FROM ticket_notifications ORDER BY at,id LIMIT 500 OFFSET ?",
				[offset],
			);
			result.push(...rows.map((row) => notificationMetadataSchema.parse(row)));
			if (rows.length < 500) return result;
		}
	}
	async readVisible(): Promise<NotificationMetadata[]> {
		await this.tail;
		const result: NotificationMetadata[] = [];
		let cursor = "0";
		for (;;) {
			const rows = await this.database.all(
				`SELECT CAST(id AS TEXT) AS id,source,condition,at,archivedAt,excerpt
				FROM ticket_notifications INDEXED BY ticket_notifications_visible_id
				WHERE archivedAt IS NULL AND ticket_notifications.id > CAST(? AS INTEGER)
				ORDER BY ticket_notifications.id LIMIT 500`,
				[cursor],
			);
			const page = rows.map((row) => notificationMetadataSchema.parse(row));
			result.push(...page);
			if (page.length < 500) return result;
			cursor = page[page.length - 1]!.id;
		}
	}
	async syncWorkflow(job: TicketWorkflowRecord, observedAt?: string): Promise<void> {
		const rows = await this.database.all("SELECT status,archivedAt FROM tickets WHERE id=?", [job.ticketId]);
		const ticket = rows.length
			? z.object({ status: z.string(), archivedAt: z.string().nullable() }).parse(rows[0])
			: undefined;
		await this.sync(
			`workflow:${job.ticketId}`,
			ticket && !ticket.archivedAt ? workflowNotificationKeys(job, ticket.status) : [],
			observedAt,
		);
	}
	async workflows(): Promise<TicketWorkflowRecord[]> {
		const result: TicketWorkflowRecord[] = [];
		for (let offset = 0; ; offset += 500) {
			const rows = await this.database.all(
				"SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId WHERE t.archivedAt IS NULL ORDER BY t.number LIMIT 500 OFFSET ?",
				[offset],
			);
			result.push(
				...rows.map((row) =>
					normalizeTicketWorkflow(JSON.parse(z.object({ record: z.string() }).parse(row).record)),
				),
			);
			if (rows.length < 500) return result;
		}
	}
}

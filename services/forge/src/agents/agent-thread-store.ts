import { agentContextWindowSchema, agentThreadSchema, agentRequestSchema } from "@forge/contracts/agents";
import type { ModelProvider } from "@forge/contracts/model-providers";
import { inferenceProviderSchema } from "@forge/contracts/settings";
import { ticketChatSubtaskSchema, ticketIdSchema } from "@forge/contracts/tickets";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";
import type { INotificationStore } from "../tickets/notification-store.ts";
import { AgentError } from "./errors.ts";
import type { AgentThreadRecord } from "./types.ts";

export function legacyStandaloneProviderId(
	routing: AgentThreadRecord["provider"],
	providers: ModelProvider[],
): string | undefined {
	if (!routing) return undefined;
	const matches = providers.filter((provider) =>
		routing.kind === "openai"
			? provider.kind === "openai"
			: provider.kind === "ollama" && provider.endpoint === routing.endpoint,
	);
	return matches.length === 1 ? matches[0]?.id : undefined;
}

export interface IAgentThreadStore {
	/** Stores identifiers and normalized execution/approval state, never conversation history. Throws AgentError. */
	insert(record: AgentThreadRecord): Promise<void>;
	update(record: AgentThreadRecord, observedAt?: string, acquireCapacity?: boolean): Promise<void>;
	get(id: string): Promise<AgentThreadRecord | undefined>;
	/** Standalone project chats, including archived chats. */
	list(projectId: string): Promise<AgentThreadRecord[]>;
	listForRecovery(ticketThreadIds: ReadonlySet<string>): Promise<AgentThreadRecord[]>;
	listTicketThreads(ticketId: string, references: string[]): Promise<AgentThreadRecord[]>;
	archive(id: string): Promise<void>;
	archived(projectId: string): Promise<string[]>;
	touch(id: string, at: string): Promise<void>;
	interactions(projectId: string): Promise<Record<string, string>>;
	/** Startup invalidates live execution/approval handles without replaying work. */
	recover(): Promise<void>;
	role?(id: string): Promise<"planning" | "implementation" | undefined>;
}
export class AgentThreadStore implements IAgentThreadStore {
	constructor(
		private readonly database: IDatabase,
		private readonly notifications?: Pick<INotificationStore, "sync" | "read">,
	) {}
	async initialize(): Promise<void> {
		await this.guard(() =>
			this.database
				.run(
					"CREATE TABLE IF NOT EXISTS agent_threads (id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), workspaceId TEXT NOT NULL REFERENCES workspaces(id), record TEXT NOT NULL)",
				)
				.then(() => {}),
		);
		await this.guard(() =>
			this.database.run(
				"CREATE TABLE IF NOT EXISTS archived_project_chats (id TEXT PRIMARY KEY REFERENCES agent_threads(id))",
			),
		);
		await this.guard(() =>
			this.database.run(
				"CREATE TABLE IF NOT EXISTS project_chat_interactions (id TEXT PRIMARY KEY REFERENCES agent_threads(id), at TEXT NOT NULL)",
			),
		);
		await this.guard(() =>
			this.database.run(
				"CREATE INDEX IF NOT EXISTS agent_thread_capacity ON agent_threads(json_extract(record,'$.capacityProviderId')) WHERE json_extract(record,'$.capacityProviderId') IS NOT NULL",
			),
		);
	}
	async countClaims(providerId: string): Promise<number> {
		return this.guard(async () => {
			const rows = await this.database.all(
				"SELECT COUNT(*) AS count FROM agent_threads WHERE json_extract(record,'$.capacityProviderId')=?",
				[providerId],
			);
			return z.object({ count: z.int().nonnegative() }).parse(rows[0]).count;
		});
	}
	async role(id: string): Promise<"planning" | "implementation" | undefined> {
		if (
			!(
				await this.database.all(
					"SELECT name FROM sqlite_master WHERE type='table' AND name='ticket_workflows'",
					[],
				)
			).length
		)
			return undefined;
		const rows = await this.database.all(
			"SELECT CASE WHEN json_extract(record,'$.implementerId')=? OR EXISTS (SELECT 1 FROM json_each(record,'$.previousImplementerIds') WHERE value=?) THEN 'implementation' ELSE 'planning' END AS role FROM ticket_workflows WHERE json_extract(record,'$.implementerId')=? OR json_extract(record,'$.plannerId')=? OR EXISTS (SELECT 1 FROM json_each(record,'$.previousImplementerIds') WHERE value=?) LIMIT 1",
			[id, id, id, id, id],
		);
		return rows.length ? z.object({ role: z.enum(["planning", "implementation"]) }).parse(rows[0]).role : undefined;
	}
	async insert(record: AgentThreadRecord): Promise<void> {
		await this.guard(async () => {
			const value = recordSchema.parse(record);
			await this.database.run("INSERT INTO agent_threads(id,projectId,workspaceId,record) VALUES(?,?,?,?)", [
				value.id,
				value.projectId,
				value.workspaceId,
				JSON.stringify(value),
			]);
			await this.syncRequests(value);
		});
	}
	async update(record: AgentThreadRecord, observedAt?: string, acquireCapacity = false): Promise<void> {
		await this.guard(async () => {
			const value = recordSchema.parse(record);
			if (
				(await this.database.run(
					"UPDATE agent_threads SET record=CASE WHEN ? THEN json_remove(?,'$.capacityClaimReleased') WHEN json_extract(record,'$.capacityClaimReleased')=1 THEN json_set(json_remove(?,'$.capacityProviderId'),'$.capacityClaimReleased',json('true')) ELSE json_remove(?,'$.capacityClaimReleased') END WHERE id=? AND projectId=? AND workspaceId=?",
					[
						acquireCapacity ? 1 : 0,
						JSON.stringify(value),
						JSON.stringify(value),
						JSON.stringify(value),
						value.id,
						value.projectId,
						value.workspaceId,
					],
				)) !== 1
			)
				throw new AgentError("agent-not-found");
			await this.syncRequests(value, observedAt);
		});
	}
	async get(id: string): Promise<AgentThreadRecord | undefined> {
		return this.guard(async () => {
			const rows = await this.database.all("SELECT record FROM agent_threads WHERE id=?", [id]);
			return rows.length ? this.parse(rows[0]) : undefined;
		});
	}
	async pendingStandaloneRequests(): Promise<AgentThreadRecord[]> {
		return this.guard(async () => {
			const result: AgentThreadRecord[] = [];
			for (let offset = 0; ; offset += 500) {
				const rows = await this.database.all(
					"SELECT record FROM agent_threads WHERE COALESCE(json_extract(record,'$.managed'),0)=0 AND COALESCE(json_extract(record,'$.abandoned'),0)=0 AND json_array_length(record,'$.requests')>0 ORDER BY rowid LIMIT 500 OFFSET ?",
					[offset],
				);
				result.push(...rows.map((row) => this.parse(row)));
				if (rows.length < 500) return result;
			}
		});
	}
	async list(projectId: string): Promise<AgentThreadRecord[]> {
		return this.guard(async () =>
			(
				await this.database.all(
					"SELECT record FROM agent_threads WHERE projectId=? AND COALESCE(record->>'$.managed',0)=0 ORDER BY rowid DESC",
					[projectId],
				)
			).map((row) => this.parse(row)),
		);
	}
	async listForRecovery(ticketThreadIds: ReadonlySet<string>): Promise<AgentThreadRecord[]> {
		return this.guard(async () => {
			const records: AgentThreadRecord[] = [];
			const ids = JSON.stringify([...ticketThreadIds]);
			const pageSize = 500;
			let cursor = 0;
			for (;;) {
				const rows = await this.database.all(
					`SELECT rowid AS cursor, record FROM agent_threads
					 WHERE rowid > ? AND (
					   id IN (SELECT value FROM json_each(?))
					   OR ((COALESCE(record->>'$.managed',0)=0 OR record->>'$.upstreamRecovery'=1)
					       AND record->>'$.status' IN ('creating','running','waiting','uncertain'))
					 )
					 ORDER BY rowid LIMIT ?`,
					[cursor, ids, pageSize],
				);
				records.push(...rows.map((row) => this.parse(row)));
				if (rows.length < pageSize) return records;
				cursor = z.object({ cursor: z.int() }).parse(rows.at(-1)).cursor;
			}
		});
	}
	async listTicketThreads(ticketId: string, references: string[]): Promise<AgentThreadRecord[]> {
		return this.guard(async () =>
			(
				await this.database.all(
					`SELECT record FROM agent_threads
				WHERE id IN (SELECT value FROM json_each(?))
				OR (json_extract(record,'$.managed')=1 AND json_extract(record,'$.upstreamRecovery') IS NULL
				AND (json_extract(record,'$.ticketOwnership.ticketId')=?
				OR (json_extract(record,'$.ticketOwnership') IS NULL AND json_extract(record,'$.title') IN (?,?,?))))
				ORDER BY rowid`,
					[
						JSON.stringify(references),
						ticketId,
						`${ticketId} planning`,
						`${ticketId} implementation`,
						`${ticketId} code-review`,
					],
				)
			).map((row) => this.parse(row)),
		);
	}
	async archive(id: string): Promise<void> {
		await this.guard(async () => {
			await this.database.run("INSERT OR IGNORE INTO archived_project_chats(id) VALUES(?)", [id]);
		});
	}
	async archived(projectId: string): Promise<string[]> {
		return this.guard(async () =>
			(
				await this.database.all(
					"SELECT a.id FROM archived_project_chats a JOIN agent_threads t ON t.id=a.id WHERE t.projectId=?",
					[projectId],
				)
			).map((row) => z.object({ id: z.string() }).parse(row).id),
		);
	}
	async touch(id: string, at: string): Promise<void> {
		await this.guard(async () => {
			await this.database.run(
				"INSERT INTO project_chat_interactions(id,at) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET at=MAX(at,excluded.at)",
				[id, at],
			);
		});
	}
	async interactions(projectId: string): Promise<Record<string, string>> {
		return this.guard(async () =>
			Object.fromEntries(
				(
					await this.database.all(
						"SELECT a.id,a.at FROM project_chat_interactions a JOIN agent_threads t ON t.id=a.id WHERE t.projectId=?",
						[projectId],
					)
				).map((row) => {
					const value = z.object({ id: z.string(), at: z.iso.datetime() }).parse(row);
					return [value.id, value.at];
				}),
			),
		);
	}
	async recover(): Promise<void> {
		await this.guard(async () => {
			await this.database.run(
				"UPDATE agent_threads SET record=json_set(record,'$.status','uncertain','$.requests',json('[]')) WHERE json_extract(record,'$.status') IN ('creating','running','waiting','uncertain')",
			);
			if (this.notifications) {
				const sources = new Set(
					(await this.notifications.read())
						.filter((item) => item.source.startsWith("agent:"))
						.map((item) => item.source),
				);
				for (const source of sources) {
					const record = await this.get(source.slice(6));
					await this.notifications.sync(
						source,
						record && !record.abandoned ? record.requests.map((request) => request.id) : [],
					);
				}
			}
		});
	}
	private parse(row: unknown): AgentThreadRecord {
		return recordSchema.parse(JSON.parse(z.object({ record: z.string() }).parse(row).record));
	}
	private async syncRequests(record: AgentThreadRecord, observedAt?: string): Promise<void> {
		await this.notifications?.sync(
			`agent:${record.id}`,
			record.upstreamRecovery || record.abandoned ? [] : record.requests.map((request) => request.id),
			observedAt,
		);
	}
	private async guard<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (cause) {
			if (cause instanceof AgentError) throw cause;
			throw new AgentError("agent-unavailable", { cause });
		}
	}
}
const recordSchema = agentThreadSchema.extend({
	managed: z.boolean().optional(),
	managedRole: z.enum(["planning", "implementation", "code-review"]).optional(),
	ticketOwnership: z
		.strictObject({
			ticketId: ticketIdSchema,
			subtask: ticketChatSubtaskSchema.optional(),
			predecessorId: z.uuid().optional(),
		})
		.optional(),
	upstreamRecovery: z.literal(true).optional(),
	abandoned: z.boolean().optional(),
	codexId: z.string().min(1).max(256).optional(),
	executionOwner: z.string().min(1).max(256).nullable().optional(),
	requests: z.array(agentRequestSchema).max(32),
	contextWindow: agentContextWindowSchema.optional(),
	provider: inferenceProviderSchema.optional(),
	capacityProviderId: z.uuid().optional(),
	capacityClaimReleased: z.literal(true).optional(),
});

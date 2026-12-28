import { ticketExecutionSettingsSchema, type MoveTicket, type TicketExecutionSettings } from "@forge/contracts/tickets";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";
import type { SqlStatement } from "../database/types.ts";
import { agentQueueStatements, agentQueueTables } from "./agent-queue-store.ts";
import { TicketError } from "./errors.ts";
import type { INotificationStore } from "./notification-store.ts";
import {
	historyMilestoneStatements,
	mergedMilestoneStatement,
	implementationAttemptSettlements,
	planningAttemptSettlements,
	providerAssignmentStatement,
	workflowMilestones,
	type WorkflowHistoryIntent,
} from "./ticket-history-store.ts";
import { boardMoveStatements, ticketCompletionsTable } from "./ticket-store.ts";
import {
	normalizeTicketWorkflow,
	ticketPreemptionSchema,
	ticketWorkflowRecordSchema,
	type TicketPreemption,
	type TicketWorkflowRecord,
} from "./types.ts";

const providerReservations = `FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
	WHERE (t.archivedAt IS NULL OR json_array_length(w.record,'$.manualCleanupThreads')>0)
	AND json_extract(w.record,'$.reservation')=?`;

/**
 * Persisted job states the scheduler still has to act on, plus the retryable blocked merge.
 * Shared by the active-job and Ready reads so their eligibility stays identical.
 */
const actionableStatePredicate = `(w.record->>'$.state' IN ('queued','running','dispatching','uncertain','merge-queued','quota-wait')
   OR json_type(w.record,'$.reviewMergeSha')='text'
   OR (w.record->>'$.state'='failed' AND w.record->>'$.mergeCheck.state'='blocked'
       AND w.record->>'$.mergeRetryEligible'=1 AND json_type(w.record,'$.checkPolicy')='object'))`;

/** Pending internal Docker resets. Done is terminal, so the ticket key is the reset key. */
export const dockerResetQueueTable: SqlStatement = {
	sql: "CREATE TABLE IF NOT EXISTS docker_reset_queue (ticketId TEXT PRIMARY KEY, queuedAt TEXT NOT NULL)",
};

/** At most one unsettled P0 preemption intent lives in this table across the board. */
export const ticketPreemptionsTable: SqlStatement = {
	sql: "CREATE TABLE IF NOT EXISTS ticket_preemptions (ticketId TEXT PRIMARY KEY, record TEXT NOT NULL)",
};

/** Call under workflow serialization, including the write that consumes capacity. */
export type ProviderCapacityCheck = (providerId: string, limit: number, excludingTicketId?: string) => Promise<boolean>;

export function providerCapacityCheck(
	tickets: Pick<ITicketWorkflowStore, "countReservations">,
	threads: { countClaims(providerId: string): Promise<number> },
): ProviderCapacityCheck {
	return async (providerId, limit, excludingTicketId) =>
		(await tickets.countReservations(providerId, excludingTicketId)) + (await threads.countClaims(providerId))
		< limit;
}

export interface ITicketWorkflowStore {
	metricsRows(): Promise<
		Array<{ id: string; status: string; settings?: TicketExecutionSettings; job?: TicketWorkflowRecord }>
	>;
	get(id: string): Promise<TicketWorkflowRecord | undefined>;
	getMany(ids: readonly string[]): Promise<TicketWorkflowRecord[]>;
	/** Active jobs in board position order, globally paginated across the board. Idle/failed jobs are read by ID. */
	list(): Promise<TicketWorkflowRecord[]>;
	/**
	 * Jobs the scheduler must advance in place: actionable In progress jobs and jobs carrying a manual
	 * merge intent at any board status, in running-first, merge-queued-second, position, number order.
	 */
	listExistingActive(): Promise<TicketWorkflowRecord[]>;
	/** Non-archived jobs in persisted state `resetting`, in board position order, globally paginated. */
	listResetting(): Promise<TicketWorkflowRecord[]>;
	/** Non-archived In progress jobs in a due `quota-wait` state, in board position order, globally paginated. */
	quotaWaits(): Promise<TicketWorkflowRecord[]>;
	/**
	 * Dispatchable Ready jobs across every project, in priority, then position, then ticket-number order.
	 * p0Only narrows the read to the current P0 queue.
	 */
	readyList(p0Only?: boolean): Promise<TicketWorkflowRecord[]>;
	/** Done tickets with a recorded merge candidate and worktree, including archived tickets. */
	pendingCleanup(manualOnly?: boolean): Promise<TicketWorkflowRecord[]>;
	boardSummary(): Promise<TicketWorkflowRecord[]>;
	/** Provider reservations board-wide; excludingTicketId projects the release of that ticket's claim. */
	countReservations(providerId: string, excludingTicketId?: string): Promise<number>;
	/** Agent reservations board-wide; excludingTicketId projects the release of that ticket's claim. */
	countAgentReservations(agentId: string, excludingTicketId?: string): Promise<number>;
	/** Persists job intent, any board move, and an optional preemption-intent change in one transaction. */
	save(
		record: TicketWorkflowRecord,
		move?: MoveTicket,
		history?: WorkflowHistoryIntent,
		preemption?: TicketPreemption | null,
	): Promise<void>;
	/** The single unsettled P0 preemption intent, if any. */
	preemption(): Promise<TicketPreemption | undefined>;
	/** Writes or clears the unsettled preemption intent; null removes it. */
	setPreemption(preemption: TicketPreemption | null): Promise<void>;
	/** Non-P0 In progress victims in descending priority, then later position, then higher number. */
	preemptible(): Promise<TicketWorkflowRecord[]>;
	/** Pending nested daemon resets in insertion order. */
	pendingDockerResets(limit?: number): Promise<string[]>;
	/** Removes one acknowledged reset request. */
	completeDockerReset(ticketId: string): Promise<void>;
}
export class TicketWorkflowStore implements ITicketWorkflowStore {
	private saveTail: Promise<unknown> = Promise.resolve();
	constructor(
		private readonly database: IDatabase,
		private readonly now: () => Date = () => new Date(),
		private readonly notifications?: Pick<INotificationStore, "syncWorkflow">,
		private readonly dockerResetWake?: (ticketId: string) => void,
	) {}
	async initialize(): Promise<void> {
		await this.database.transaction([
			ticketCompletionsTable,
			dockerResetQueueTable,
			ticketPreemptionsTable,
			...agentQueueTables,
			{
				sql: "CREATE TABLE IF NOT EXISTS ticket_workflows (ticketId TEXT PRIMARY KEY REFERENCES tickets(id), record TEXT NOT NULL)",
			},
			{
				sql: `CREATE INDEX IF NOT EXISTS ticket_workflow_reservations ON ticket_workflows(json_extract(record,'$.reservation'))
				      WHERE json_extract(record,'$.reservation') IS NOT NULL`,
			},
		]);
	}
	async get(id: string): Promise<TicketWorkflowRecord | undefined> {
		const records = await this.read("SELECT record FROM ticket_workflows WHERE ticketId=?", [id]);
		return records.at(0);
	}
	async getMany(ids: readonly string[]): Promise<TicketWorkflowRecord[]> {
		const records: TicketWorkflowRecord[] = [];
		for (let offset = 0; offset < ids.length; offset += 500) {
			const batch = ids.slice(offset, offset + 500);
			records.push(
				...(await this.read(
					`SELECT record FROM ticket_workflows WHERE ticketId IN (${batch.map(() => "?").join(",")})`,
					batch,
				)),
			);
		}
		return records;
	}
	async metricsRows() {
		try {
			const rows = await this.database.all(
				"SELECT t.id,t.status,t.executionSettings,w.record FROM tickets t LEFT JOIN ticket_workflows w ON w.ticketId=t.id WHERE t.archivedAt IS NULL AND (t.status IN ('todo','in-progress') OR json_extract(w.record,'$.reservation') IS NOT NULL)",
				[],
			);
			return rows.map((value) => {
				const row = z
					.object({
						id: z.string(),
						status: z.string(),
						executionSettings: z.string().nullable(),
						record: z.string().nullable(),
					})
					.parse(value);
				return {
					id: row.id,
					status: row.status,
					settings: row.executionSettings
						? ticketExecutionSettingsSchema.parse(JSON.parse(row.executionSettings))
						: undefined,
					job: row.record ? normalizeTicketWorkflow(JSON.parse(row.record)) : undefined,
				};
			});
		} catch (cause) {
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
	async list(): Promise<TicketWorkflowRecord[]> {
		const jobs: TicketWorkflowRecord[] = [];
		for (let offset = 0; ; offset += 500) {
			const page = await this.read(
				`SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
				 WHERE t.archivedAt IS NULL AND (w.record->>'$.state'='resetting'
				   OR json_type(w.record,'$.manualMergeSha')='text'
				   OR (t.status NOT IN ('backlog','done') AND ${actionableStatePredicate}))
				 ORDER BY CASE w.record->>'$.state' WHEN 'running' THEN 0 WHEN 'merge-queued' THEN 1 ELSE 2 END,
				 t.position,t.number LIMIT 500 OFFSET ?`,
				[String(offset)],
			);
			jobs.push(...page);
			if (page.length < 500) return jobs;
		}
	}
	async listExistingActive(): Promise<TicketWorkflowRecord[]> {
		const jobs: TicketWorkflowRecord[] = [];
		for (let offset = 0; ; offset += 500) {
			// Ready jobs are read by readyList, so limit this pass to work the scheduler advances in place.
			const page = await this.read(
				`SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
				 WHERE t.archivedAt IS NULL AND (json_type(w.record,'$.manualMergeSha')='text'
				   OR (t.status='in-progress' AND ${actionableStatePredicate}))
				 ORDER BY CASE w.record->>'$.state' WHEN 'running' THEN 0 WHEN 'merge-queued' THEN 1 ELSE 2 END,
				 t.position,t.number LIMIT 500 OFFSET ?`,
				[String(offset)],
			);
			jobs.push(...page);
			if (page.length < 500) return jobs;
		}
	}
	async listResetting(): Promise<TicketWorkflowRecord[]> {
		const jobs: TicketWorkflowRecord[] = [];
		for (let offset = 0; ; offset += 500) {
			const page = await this.read(
				`SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
				 WHERE t.archivedAt IS NULL AND w.record->>'$.state'='resetting'
				 ORDER BY t.position,t.number LIMIT 500 OFFSET ?`,
				[String(offset)],
			);
			jobs.push(...page);
			if (page.length < 500) return jobs;
		}
	}
	async quotaWaits(): Promise<TicketWorkflowRecord[]> {
		const jobs: TicketWorkflowRecord[] = [];
		const now = this.now().getTime();
		for (let offset = 0; ; offset += 500) {
			const page = await this.read(
				`SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
				 WHERE t.archivedAt IS NULL AND t.status='in-progress'
				   AND w.record->>'$.state'='quota-wait'
				   AND json_extract(w.record,'$.quotaWait.nextCheckAt')<=?
				 ORDER BY t.position,t.number LIMIT 500 OFFSET ?`,
				[now, offset],
			);
			jobs.push(...page);
			if (page.length < 500) return jobs;
		}
	}
	async readyList(p0Only = false): Promise<TicketWorkflowRecord[]> {
		const jobs: TicketWorkflowRecord[] = [];
		for (let offset = 0; ; offset += 500) {
			const page = await this.read(
				`SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
				 WHERE t.archivedAt IS NULL AND t.status='todo'
				   ${p0Only ? "AND t.priority='P0'" : ""} AND ${actionableStatePredicate}
				 ORDER BY t.priority,t.position,t.number LIMIT 500 OFFSET ?`,
				[String(offset)],
			);
			jobs.push(...page);
			if (page.length < 500) return jobs;
		}
	}
	async boardSummary(): Promise<TicketWorkflowRecord[]> {
		return this.read(
			"SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId WHERE t.archivedAt IS NULL AND t.status IN ('todo','in-progress') ORDER BY t.position,t.number",
			[],
		);
	}
	/** Threads that the board still owns at startup, including work it must stop before cleanup. */
	async agentRecoveryThreads(): Promise<{ ticketThreadIds: Set<string>; stopping: Set<string> }> {
		const ticketThreadIds = new Set<string>();
		const stopping = new Set<string>();
		const pageSize = 500;
		for (let offset = 0; ; offset += pageSize) {
			const jobs = await this.read(
				`SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
				 WHERE (t.archivedAt IS NULL AND (t.status='in-progress' OR w.record->>'$.state'='resetting'))
				    OR json_array_length(w.record,'$.manualCleanupThreads') > 0
				 ORDER BY w.ticketId LIMIT ? OFFSET ?`,
				[pageSize, offset],
			);
			for (const job of jobs) {
				if (job.state === "resetting") {
					const { plannerId, implementerId, reviewerId } = job.abandonment ?? {};
					for (const id of [plannerId, implementerId, reviewerId]) if (id) stopping.add(id);
				} else if (job.manualCleanupThreads) {
					for (const id of job.manualCleanupThreads) stopping.add(id);
				} else {
					for (const id of [
						job.plannerId,
						job.implementerId,
						job.reviewerId,
						...(job.previousImplementerIds ?? []),
					])
						if (id) ticketThreadIds.add(id);
				}
			}
			if (jobs.length < pageSize) break;
		}
		for (const id of stopping) ticketThreadIds.add(id);
		return { ticketThreadIds, stopping };
	}
	async countReservations(providerId: string, excludingTicketId?: string): Promise<number> {
		const rows = await this.database.all(
			`SELECT COUNT(*) AS count ${providerReservations} AND (? IS NULL OR t.id<>?)`,
			[providerId, excludingTicketId ?? null, excludingTicketId ?? null],
		);
		return z.object({ count: z.int().nonnegative() }).parse(rows.at(0)).count;
	}
	async reservationBlocker(providerId: string): Promise<{ id: string; key: string } | undefined> {
		const rows = await this.database.all(
			`SELECT t.id ${providerReservations} ORDER BY t.archivedAt IS NOT NULL,t.number LIMIT 1`,
			[providerId],
		);
		if (!rows.length) return undefined;
		const { id } = z.object({ id: z.string().regex(/^TASK-\d+$/) }).parse(rows[0]);
		return { id, key: id };
	}
	async countAgentReservations(agentId: string, excludingTicketId?: string): Promise<number> {
		// Reset records use the destination phase, so identify the abandoned implementation by its thread or pin.
		const rows = await this.database.all(
			`SELECT COUNT(*) AS count FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
			 WHERE (t.archivedAt IS NULL OR json_array_length(w.record,'$.manualCleanupThreads')>0)
			 AND json_extract(w.record,'$.reservation') IS NOT NULL
			 AND (? IS NULL OR t.id<>?)
			 AND CASE
			   WHEN w.record->>'$.phase'='code-review' OR w.record->>'$.abandonment.reviewing'=1
			   THEN COALESCE(w.record->>'$.reviewProviderSnapshot.agentId', t.executionSettings->>'$.reviewerAgentId')
			   WHEN CASE WHEN w.record->>'$.state'='resetting'
			   THEN w.record->>'$.abandonment.implementerId' IS NOT NULL
			     OR w.record->>'$.implementationProviderSnapshot.providerId'=w.record->>'$.reservation'
			   ELSE w.record->>'$.phase'<>'planning' END
			   THEN COALESCE(w.record->>'$.implementationProviderSnapshot.agentId', t.executionSettings->>'$.implementerAgentId')
			   ELSE COALESCE(w.record->>'$.planningProviderSnapshot.agentId', t.executionSettings->>'$.plannerAgentId')
			 END=?`,
			[excludingTicketId ?? null, excludingTicketId ?? null, agentId],
		);
		return z.object({ count: z.int().nonnegative() }).parse(rows.at(0)).count;
	}
	async pendingCleanup(manualOnly = false): Promise<TicketWorkflowRecord[]> {
		const jobs: TicketWorkflowRecord[] = [];
		for (let offset = 0; ; offset += 500) {
			const page = await this.read(
				`SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
				 WHERE t.status='done' AND json_type(w.record,'$.workspaceId')='text'
				   AND json_type(w.record,'$.resultSha')='text' AND json_type(w.record,'$.workspaceCleaned') IS NULL
				   ${manualOnly ? "AND json_type(w.record,'$.manualCleanupThreads')='array'" : ""}
				 ORDER BY t.number LIMIT 500 OFFSET ?`,
				[String(offset)],
			);
			jobs.push(...page);
			if (page.length < 500) return jobs;
		}
	}
	async save(
		record: TicketWorkflowRecord,
		move?: MoveTicket,
		history?: WorkflowHistoryIntent,
		preemption?: TicketPreemption | null,
	): Promise<void> {
		const operation = this.saveTail.then(() => this.persist(record, move, history, preemption));
		this.saveTail = operation.catch(() => {});
		return operation;
	}
	async preemption(): Promise<TicketPreemption | undefined> {
		try {
			const rows = await this.database.all("SELECT record FROM ticket_preemptions ORDER BY rowid LIMIT 1");
			return rows.length
				? ticketPreemptionSchema.parse(JSON.parse(z.object({ record: z.string() }).parse(rows[0]).record))
				: undefined;
		} catch (cause) {
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
	async setPreemption(preemption: TicketPreemption | null): Promise<void> {
		try {
			if (preemption === null) await this.database.run("DELETE FROM ticket_preemptions");
			else {
				// Keep the single-intent invariant: a new intent replaces any other unsettled one.
				await this.database.run("DELETE FROM ticket_preemptions WHERE ticketId<>?", [preemption.ticketId]);
				await this.database.run(
					"INSERT INTO ticket_preemptions(ticketId,record) VALUES(?,?) ON CONFLICT(ticketId) DO UPDATE SET record=excluded.record",
					[preemption.ticketId, JSON.stringify(ticketPreemptionSchema.parse(preemption))],
				);
			}
		} catch (cause) {
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
	async preemptible(): Promise<TicketWorkflowRecord[]> {
		return this.read(
			`SELECT w.record FROM ticket_workflows w JOIN tickets t ON t.id=w.ticketId
			 WHERE t.status='in-progress' AND t.archivedAt IS NULL AND t.priority<>'P0'
			   AND w.record->>'$.state'<>'resetting'
			   AND json_type(w.record,'$.manualMergeSha') IS NULL
			   AND json_type(w.record,'$.reviewMergeSha') IS NULL
			   AND json_type(w.record,'$.manualCleanupThreads') IS NULL
			   AND (w.record->>'$.phase'='code-review' OR COALESCE(w.record->>'$.mergeCheck.state','') NOT IN ('waiting','running'))
			 ORDER BY t.priority DESC,t.position DESC,t.number DESC`,
			[],
		);
	}
	async pendingDockerResets(limit?: number): Promise<string[]> {
		return (
			await this.database.all("SELECT ticketId FROM docker_reset_queue ORDER BY rowid LIMIT ?", [
				limit ?? Number.MAX_SAFE_INTEGER,
			])
		).map((row) => z.object({ ticketId: z.string() }).parse(row).ticketId);
	}
	async completeDockerReset(ticketId: string): Promise<void> {
		await this.database.run("DELETE FROM docker_reset_queue WHERE ticketId=?", [ticketId]);
	}
	private async persist(
		record: TicketWorkflowRecord,
		move?: MoveTicket,
		history?: WorkflowHistoryIntent,
		preemption?: TicketPreemption | null,
	): Promise<void> {
		try {
			const value = ticketWorkflowRecordSchema.parse(record);
			const previous = await this.get(value.ticketId);
			const at = this.now().toISOString();
			const threadId =
				value.phase === "planning"
					? value.plannerId
					: value.phase === "code-review"
						? value.reviewerId
						: value.implementerId;
			const attempt = value.turnId && threadId ? `${threadId}:${value.turnId}` : undefined;
			const workspaceId =
				value.workspaceId ?? value.abandonment?.workspaceId ?? previous?.abandonment?.workspaceId;
			const associateVisit: SqlStatement = {
				sql: `INSERT INTO ticket_history_workspaces(workspaceId,visitId)
				 SELECT ?,id FROM ticket_history WHERE ? IS NOT NULL AND status IN ('todo','in-progress') AND id=(SELECT MAX(id) FROM ticket_history WHERE ticketId=? AND type='status')
				 ON CONFLICT(workspaceId) DO UPDATE SET visitId=excluded.visitId
				 WHERE (SELECT status FROM ticket_history WHERE id=ticket_history_workspaces.visitId)='todo'
				 AND (SELECT status FROM ticket_history WHERE id=excluded.visitId)='in-progress'`,
				parameters: [workspaceId ?? null, workspaceId ?? null, value.ticketId],
			};
			// Record only a newly committed assignment, on the visit the ticket occupies when it lands.
			const providerAssigned =
				value.reservation !== undefined && value.reservation !== previous?.reservation
					? providerAssignmentStatement(value.ticketId, value.reservation, at)
					: undefined;
			await this.database.transaction([
				// Append the assignment before the move so the first reservation lands on the Ready visit.
				...(providerAssigned ? [providerAssigned] : []),
				// Capture the known execution visit before abandonment moves the ticket.
				associateVisit,
				{
					sql: "INSERT INTO ticket_workflows(ticketId,record) VALUES(?,?) ON CONFLICT(ticketId) DO UPDATE SET record=excluded.record",
					parameters: [value.ticketId, JSON.stringify(value)],
				},
				...agentQueueStatements(previous, value, Date.parse(at)),
				// Queue the nested daemon reset with the Done move so a rollback discards both.
				...(move?.status === "done"
					? [
							{
								sql: "INSERT OR IGNORE INTO docker_reset_queue(ticketId,queuedAt) SELECT id,? FROM tickets WHERE id=? AND status<>'done' AND ?='done'",
								parameters: [at, value.ticketId, move.status],
							},
						]
					: []),
				...(move
					? [
							{
								sql: "INSERT OR IGNORE INTO ticket_completions(ticketId,completedAt) SELECT id,? FROM tickets WHERE id=? AND status<>'done' AND ?='done'",
								parameters: [this.now().toISOString(), value.ticketId, move.status],
							},
							...boardMoveStatements(value.ticketId, move, at),
						]
					: []),
				// Bind the single successful merge to the committed Done visit.
				...(move?.status === "done" ? [mergedMilestoneStatement(value.ticketId, at)] : []),
				// Associate allocated workspaces with the admitted In progress visit.
				associateVisit,
				...historyMilestoneStatements(
					value.ticketId,
					workflowMilestones(previous, value, history),
					at,
					attempt,
					workspaceId,
				),
				// Settle tracked planning attempt rows from the same persisted facts.
				...planningAttemptSettlements(value.ticketId, previous, value, move),
				// Settle tracked implementation work rows from the same persisted facts.
				...implementationAttemptSettlements(value.ticketId, previous, value, move, history),
				// Bind the preemption-intent change to the same transaction as the settlement move.
				...(preemption === undefined
					? []
					: preemption === null
						? [{ sql: "DELETE FROM ticket_preemptions" }]
						: [
								{
									sql: "DELETE FROM ticket_preemptions WHERE ticketId<>?",
									parameters: [ticketPreemptionSchema.parse(preemption).ticketId],
								},
								{
									sql: "INSERT INTO ticket_preemptions(ticketId,record) VALUES(?,?) ON CONFLICT(ticketId) DO UPDATE SET record=excluded.record",
									parameters: [
										ticketPreemptionSchema.parse(preemption).ticketId,
										JSON.stringify(ticketPreemptionSchema.parse(preemption)),
									],
								},
							]),
			]);
			if (move?.status === "done") this.dockerResetWake?.(value.ticketId);
			await this.notifications?.syncWorkflow(value, at);
		} catch (cause) {
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
	private async read(sql: string, parameters: (string | number)[]): Promise<TicketWorkflowRecord[]> {
		try {
			return (await this.database.all(sql, parameters)).map((row) =>
				normalizeTicketWorkflow(JSON.parse(z.object({ record: z.string() }).parse(row).record)),
			);
		} catch (cause) {
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
}

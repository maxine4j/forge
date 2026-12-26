import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";
import type { SqlStatement } from "../database/types.ts";
import type { TicketWorkflowRecord } from "./types.ts";

export const agentQueueTables: SqlStatement[] = [
	{
		sql: `CREATE TABLE IF NOT EXISTS agent_queue_waits (
			id INTEGER PRIMARY KEY, ticketId TEXT NOT NULL, phase TEXT NOT NULL, providerId TEXT,
			providerKind TEXT, queuedAt INTEGER NOT NULL, runningAt INTEGER, retryCause TEXT)`,
	},
	{
		sql: "CREATE UNIQUE INDEX IF NOT EXISTS agent_queue_pending ON agent_queue_waits(ticketId) WHERE runningAt IS NULL",
	},
	{ sql: "CREATE INDEX IF NOT EXISTS agent_queue_running ON agent_queue_waits(runningAt)" },
];

export function agentQueueStatements(
	previous: TicketWorkflowRecord | undefined,
	next: TicketWorkflowRecord,
	at: number,
): SqlStatement[] {
	const phase = next.phase;
	const pin =
		phase === "planning"
			? next.planningProviderSnapshot
			: phase === "code-review"
				? next.reviewProviderSnapshot
				: next.implementationProviderSnapshot;
	const providerId = next.reservation ?? pin?.providerId ?? null;
	const providerKind = pin?.configuration.kind ?? null;
	if (next.state === "running")
		return [
			{
				sql: `UPDATE agent_queue_waits SET runningAt=MAX(queuedAt,?), providerId=?, providerKind=?
				WHERE ticketId=? AND phase=? AND runningAt IS NULL`,
				parameters: [at, providerId, providerKind, next.ticketId, phase],
			},
		];
	if (next.state === "dispatching" || next.state === "uncertain") return [];
	const discard: SqlStatement = {
		sql: "DELETE FROM agent_queue_waits WHERE ticketId=? AND runningAt IS NULL AND phase IS NOT ?",
		parameters: [next.ticketId, next.state === "queued" && phase !== "review" ? phase : null],
	};
	if (next.state !== "queued" || phase === "review") return [discard];
	const retryCause = next.reportRetrySourceTurnId
		? "invalid-report"
		: next.incompleteRetry?.pendingSourceTurnId
			? "incomplete-report"
			: (next.reviewRepairAttempts ?? 0) > (previous?.reviewRepairAttempts ?? 0)
				? "review-changes"
				: (next.ciRepairAttempts ?? 0) > (previous?.ciRepairAttempts ?? 0)
					? "ci-failure"
					: next.mergeAttempts > (previous?.mergeAttempts ?? 0)
						? "merge-conflict"
						: previous?.state === "failed" || previous?.state === "setup-failed"
							? "manual-retry"
							: previous?.state === "uncertain"
								? "recovery"
								: null;
	return [
		discard,
		{
			sql: `INSERT INTO agent_queue_waits(ticketId,phase,providerId,providerKind,queuedAt,retryCause)
			VALUES(?,?,?,?,?,?) ON CONFLICT(ticketId) WHERE runningAt IS NULL DO UPDATE SET
				providerId=excluded.providerId, providerKind=excluded.providerKind
				WHERE providerId IS NOT excluded.providerId OR providerKind IS NOT excluded.providerKind`,
			parameters: [next.ticketId, phase, providerId, providerKind, at, retryCause],
		},
	];
}

const scope = z.object({
	phase: z.enum(["planning", "implementation", "rebase", "code-review"]),
	providerId: z.string().nullable(),
	providerKind: z.enum(["openai", "ollama"]).nullable(),
});
const queueSample = scope.extend({ waitMs: z.number().nonnegative(), retryCause: z.string().nullable() });
const pendingQueue = scope.extend({ oldestMs: z.number().nonnegative(), count: z.int().positive() });

export class AgentQueueStore {
	constructor(private readonly database: IDatabase) {}

	async read(from: number, now: number) {
		const samples: z.infer<typeof queueSample>[] = [];
		for (let cursor = 0; ;) {
			const rows = await this.database.all(
				`SELECT id, phase, providerId, providerKind, runningAt-queuedAt AS waitMs, retryCause
				 FROM agent_queue_waits WHERE runningAt>? AND runningAt<=? AND id>? ORDER BY id LIMIT 500`,
				[from, now, cursor],
			);
			for (const row of rows) {
				samples.push(queueSample.parse(row));
				cursor = z.object({ id: z.int() }).parse(row).id;
			}
			if (rows.length < 500) break;
		}
		const queued = await this.database.all(
			`SELECT q.phase,q.providerId,q.providerKind,MAX(0,?-MIN(q.queuedAt)) AS oldestMs,COUNT(*) AS count
			 FROM agent_queue_waits q JOIN tickets t ON t.id=q.ticketId JOIN ticket_workflows w ON w.ticketId=q.ticketId
			 WHERE q.runningAt IS NULL AND t.archivedAt IS NULL AND t.status IN ('todo','in-progress')
			   AND w.record->>'$.state'='queued' AND w.record->>'$.phase'=q.phase
			 GROUP BY q.phase,q.providerId,q.providerKind`,
			[now],
		);
		return { samples, queued: queued.map((row) => pendingQueue.parse(row)) };
	}
}

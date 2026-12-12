import type { AgentTurnFailure } from "@forge/contracts/agents";
import { ticketHistoryEventSchema, type MoveTicket, type TicketHistoryEvent } from "@forge/contracts/tickets";
import { z } from "zod";

import type { AgentThreadRecord } from "../agents/types.ts";
import type { IDatabase } from "../database/sqlite-database.ts";
import type { SqlStatement } from "../database/types.ts";
import type { TicketHistoryRecording, TicketWorkflowRecord } from "./types.ts";

export interface ITicketHistoryStore {
	/** Reads one consistent snapshot of the ticket's recorded events and recording boundary. */
	read(ticketId: string): Promise<TicketHistoryRecording>;
}

export interface ITicketAgentHistory {
	observe(record: AgentThreadRecord, failure?: AgentTurnFailure): Promise<void>;
}

/** Initialized with ticket storage, before workflows or agent recovery. */
export const historyTables: SqlStatement[] = [
	{
		sql: `CREATE TABLE IF NOT EXISTS ticket_history (
	 id INTEGER PRIMARY KEY AUTOINCREMENT, ticketId TEXT NOT NULL REFERENCES tickets(id),
	 at TEXT NOT NULL, visitId INTEGER REFERENCES ticket_history(id), status TEXT NOT NULL,
	 type TEXT NOT NULL, outcome TEXT NOT NULL, revision INTEGER, reason TEXT,
	 attempt TEXT, bootstrapped INTEGER NOT NULL DEFAULT 0, subtaskNumber INTEGER)`,
	},
	{ sql: "CREATE INDEX IF NOT EXISTS ticket_history_ticket ON ticket_history(ticketId,id)" },
	{
		sql: "CREATE TABLE IF NOT EXISTS ticket_history_agent_states (threadId TEXT NOT NULL, turnId TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(threadId,turnId))",
	},
	{
		sql: "CREATE TABLE IF NOT EXISTS ticket_history_workspaces (workspaceId TEXT PRIMARY KEY, visitId INTEGER NOT NULL REFERENCES ticket_history(id))",
	},
	{
		sql: `CREATE TABLE IF NOT EXISTS ticket_history_settlements (
	 id INTEGER PRIMARY KEY AUTOINCREMENT, eventId INTEGER NOT NULL REFERENCES ticket_history(id),
	 outcome TEXT NOT NULL, target INTEGER REFERENCES ticket_history(id))`,
	},
	{
		sql: "DROP TRIGGER IF EXISTS ticket_history_create",
	},
	{
		sql: `CREATE TRIGGER ticket_history_create AFTER INSERT ON tickets BEGIN
	 INSERT INTO ticket_history(ticketId,at,status,type,outcome) VALUES(NEW.id,NEW.createdAt,NEW.status,'status','completed');
	 INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome)
	  SELECT NEW.id,NEW.createdAt,(SELECT MAX(id) FROM ticket_history WHERE ticketId=NEW.id AND type='status'),NEW.status,'ticket-created','completed';
	 INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome,reason)
	  SELECT NEW.id,NEW.createdAt,(SELECT MAX(id) FROM ticket_history WHERE ticketId=NEW.id AND type='status'),NEW.status,'workflow-selected','completed',json_extract(NEW.executionSettings,'$.workflowPreset')
	  WHERE json_type(NEW.executionSettings,'$.workflowPreset')='text';
	 INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome,reason)
	  SELECT NEW.id,NEW.createdAt,(SELECT MAX(id) FROM ticket_history WHERE ticketId=NEW.id AND type='status'),NEW.status,'agent-assigned','completed','Planner: '||json_extract(NEW.executionSettings,'$.plannerAgentId')
	  WHERE json_type(NEW.executionSettings,'$.plannerAgentId')='text';
	 INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome,reason)
	  SELECT NEW.id,NEW.createdAt,(SELECT MAX(id) FROM ticket_history WHERE ticketId=NEW.id AND type='status'),NEW.status,'agent-assigned','completed','Implementer: '||json_extract(NEW.executionSettings,'$.implementerAgentId')
	  WHERE json_type(NEW.executionSettings,'$.implementerAgentId')='text';
	 END`,
	},
];

type Milestone = Pick<TicketHistoryEvent, "type" | "outcome" | "revision" | "reason" | "subtaskNumber"> & {
	independentFailure?: boolean;
};
/** Facts only the workflow service can supply: which attempt kind starts and what approves a plan. */
export interface WorkflowHistoryIntent {
	planningAttempt?: "planning" | "revising-plan";
	planApproved?: boolean;
	/** A fresh implementation attempt opens its own work row; a continuation keeps the current one. */
	implementationAttempt?: "starting" | "continuing";
	/** The ordered subtask the dispatch runs, when the workflow assigns one. */
	subtaskNumber?: number;
	/** The accepted handoff retires the current Implementer before its successor starts. */
	handedOff?: boolean;
}
const attemptType = (next: TicketWorkflowRecord, intent?: WorkflowHistoryIntent): Milestone["type"] =>
	intent?.planningAttempt
	?? (next.phase === "planning"
		? next.plan
			? "revising-plan"
			: "planning"
		: next.phase === "rebase"
			? "rebasing"
			: intent?.subtaskNumber
				? "implementing-subtask"
				: "implementing");
/** Only normalized state is recorded: never plan text, feedback, diagnostics, or credentials. */
export function workflowMilestones(
	old: TicketWorkflowRecord | undefined,
	next: TicketWorkflowRecord,
	intent?: WorkflowHistoryIntent,
): Milestone[] {
	const events: Milestone[] = [];
	const add = (
		type: Milestone["type"],
		outcome: Milestone["outcome"] = "completed",
		reason?: string,
		independentFailure?: boolean,
		subtaskNumber?: number,
	) =>
		events.push({
			type,
			outcome,
			...(reason && { reason }),
			...(independentFailure && { independentFailure }),
			...(subtaskNumber && { subtaskNumber }),
		});
	if (next.plan && next.plan.revision !== old?.plan?.revision) {
		// The first saved proposal records plan creation; later revisions are represented by
		// their own checked "Revising plan" attempt row, so validation adds no revision marker.
		if (next.plan.revision === 1)
			events.push({ type: "plan-created", outcome: "completed", revision: next.plan.revision });
		if (next.approvedRevision !== next.plan.revision) add("awaiting-approval", "action-required");
	}
	if (intent?.planApproved && next.approvedRevision && next.approvedRevision !== old?.approvedRevision)
		events.push({ type: "plan-approved", outcome: "completed", revision: next.approvedRevision });
	if (intent?.handedOff) add("handed-off");
	if (["queued", "merge-queued"].includes(next.state) && old && ["failed", "setup-failed"].includes(old.state))
		add("retry", "queued");
	if (next.state === "queued" && (old?.state !== "queued" || old?.phase !== next.phase))
		add(attemptType(next, intent), "queued", undefined, undefined, intent?.subtaskNumber);
	// An automatic report follow-up continues the attempt already spinning; only a fresh attempt opens a row.
	if (next.state === "dispatching" && old?.state !== "dispatching" && intent?.implementationAttempt !== "continuing")
		add(attemptType(next, intent), "working", undefined, undefined, intent?.subtaskNumber);
	if (next.resultSha && next.resultSha !== old?.resultSha && !next.manualCleanupThreads) add("implemented");
	if (next.state === "merge-queued" && old?.state !== "merge-queued") add("merge-queued", "queued");
	if (["failed", "setup-failed"].includes(next.state) && next.state !== old?.state)
		add(
			"failure",
			"failed",
			next.state === "setup-failed"
				? "Execution setup failed. Retry from Chat."
				: old?.state === "merge-queued"
					? "Merge failed. Review Chat and retry."
					: "Execution failed. Review Chat and retry.",
			next.state === "setup-failed" || old?.state === "merge-queued",
		);
	if (next.state === "uncertain" && old?.state !== "uncertain")
		add("recovery", "action-required", "Reconcile execution in Chat.");
	if (next.state === "running" && old?.state === "uncertain") add("resumed", "working");
	if (next.resetStage === "cleanup" && old?.resetStage !== "cleanup") add("cleanup", "working");
	if (next.resetError && next.resetError !== old?.resetError)
		add("failure", "failed", "Cleanup failed. Retry from the existing controls.", true);
	if (next.cleanupFailed && !old?.cleanupFailed)
		add("failure", "failed", "Workspace cleanup failed. Cleanup will retry.", true);
	if (old?.cleanupFailed && !next.cleanupFailed && !next.workspaceCleaned) {
		add("retry", "queued");
		add("cleanup", "working");
	}
	if ((next.workspaceCleaned && !old?.workspaceCleaned) || (old?.state === "resetting" && next.state !== "resetting"))
		add("cleanup");
	if (next.workspaceId && next.workspaceId !== old?.workspaceId) add("worktree-created");
	if (next.workspaceCleaned && !old?.workspaceCleaned) add("worktree-cleaned-up");
	// Abandonment is dropped only after the abandoned workspace was actually cleaned up.
	if (old?.abandonment?.workspaceId && !next.abandonment?.workspaceId) add("worktree-cleaned-up");
	return events;
}

/** Records the committed provider reservation on the ticket's current visit; history-less tickets skip. */
export function providerAssignmentStatement(ticketId: string, providerId: string, at: string): SqlStatement {
	return {
		sql: `INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome,reason)
		 SELECT ?,?,(SELECT MAX(id) FROM ticket_history WHERE ticketId=? AND type='status'),(SELECT status FROM ticket_history WHERE id=(SELECT MAX(id) FROM ticket_history WHERE ticketId=? AND type='status')),'model-provider-assigned','completed',?
		 WHERE EXISTS (SELECT 1 FROM ticket_history WHERE ticketId=? AND type='status')`,
		parameters: [ticketId, at, ticketId, ticketId, `Provider: ${providerId}`, ticketId],
	};
}

/** Records the single successful merge under the ticket's Done visit after the committed move. */
export function mergedMilestoneStatement(ticketId: string, at: string): SqlStatement {
	return {
		sql: `INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome)
		 SELECT ?,?,(SELECT MAX(id) FROM ticket_history WHERE ticketId=? AND type='status'),(SELECT status FROM ticket_history WHERE id=(SELECT MAX(id) FROM ticket_history WHERE ticketId=? AND type='status')),'merged','completed'
		 WHERE EXISTS (SELECT 1 FROM tickets WHERE id=? AND status='done')
		 AND EXISTS (SELECT 1 FROM ticket_history WHERE ticketId=? AND type='status')
		 AND NOT EXISTS (SELECT 1 FROM ticket_history WHERE ticketId=? AND type='merged')`,
		parameters: [ticketId, at, ticketId, ticketId, ticketId, ticketId, ticketId],
	};
}

const openPlanningAttempt = `h.ticketId=? AND h.type='revising-plan' AND h.outcome='working'
 AND NOT EXISTS (SELECT 1 FROM ticket_history_settlements s WHERE s.eventId=h.id)`;
/** Settles the latest open "Revising plan" work row with the given outcome, when any is open. */
const settleLatestPlanningAttempt = (ticketId: string, outcome: string): SqlStatement => ({
	sql: `INSERT INTO ticket_history_settlements(eventId,outcome)
	 SELECT h.id,? FROM ticket_history h
	 WHERE ${openPlanningAttempt}
	 AND h.id=(SELECT MAX(h2.id) FROM ticket_history h2
	  WHERE h2.ticketId=h.ticketId AND h2.type='revising-plan' AND h2.outcome='working'
	  AND NOT EXISTS (SELECT 1 FROM ticket_history_settlements s WHERE s.eventId=h2.id))`,
	parameters: [outcome, ticketId],
});
/** Settles every open "Revising plan" work row with the given outcome. */
const settleOpenPlanningAttempts = (ticketId: string, outcome: string): SqlStatement => ({
	sql: `INSERT INTO ticket_history_settlements(eventId,outcome)
	 SELECT h.id,? FROM ticket_history h
	 WHERE ${openPlanningAttempt}`,
	parameters: [outcome, ticketId],
});

/** Settles tracked planning attempt rows from facts the serialized workflow save persists. */
export function planningAttemptSettlements(
	ticketId: string,
	previous: TicketWorkflowRecord | undefined,
	next: TicketWorkflowRecord,
	move?: MoveTicket,
): SqlStatement[] {
	const statements: SqlStatement[] = [];
	// A saved plan revision checks the attempt's "Revising plan" row; the row is the revision record.
	if (next.plan && next.plan.revision !== previous?.plan?.revision && next.plan.revision > 1)
		statements.push(settleLatestPlanningAttempt(ticketId, "completed"));
	// A planning failure settles the same start row instead of leaving it spinning.
	if (
		next.phase === "planning"
		&& ["failed", "setup-failed"].includes(next.state)
		&& previous
		&& ["dispatching", "running", "uncertain"].includes(previous.state)
	)
		statements.push(settleLatestPlanningAttempt(ticketId, "failed"));
	// Returning to Backlog stops unfinished steps of the previous visit, as the projection does.
	if (move?.status === "backlog") statements.push(settleOpenPlanningAttempts(ticketId, "canceled"));
	return statements;
}

const trackedWorkTypes = "'implementing','implementing-subtask','rebasing'";
const openWorkAttempt = `h.ticketId=? AND h.type IN (${trackedWorkTypes}) AND h.outcome='working'
 AND NOT EXISTS (SELECT 1 FROM ticket_history_settlements s WHERE s.eventId=h.id)`;
/** Settles the latest open implementation work row with the given outcome, when one is open. */
const settleLatestWorkAttempt = (ticketId: string, outcome: string): SqlStatement => ({
	sql: `INSERT INTO ticket_history_settlements(eventId,outcome)
	 SELECT h.id,? FROM ticket_history h
	 WHERE ${openWorkAttempt}
	 AND h.id=(SELECT MAX(h2.id) FROM ticket_history h2
	  WHERE h2.ticketId=h.ticketId AND h2.type IN (${trackedWorkTypes}) AND h2.outcome='working'
	  AND NOT EXISTS (SELECT 1 FROM ticket_history_settlements s WHERE s.eventId=h2.id))`,
	parameters: [outcome, ticketId],
});
/** Settles every open implementation work row with the given outcome. */
const settleOpenWorkAttempts = (ticketId: string, outcome: string): SqlStatement => ({
	sql: `INSERT INTO ticket_history_settlements(eventId,outcome)
	 SELECT h.id,? FROM ticket_history h
	 WHERE ${openWorkAttempt}`,
	parameters: [outcome, ticketId],
});

/** Settles tracked implementation work rows from facts the serialized workflow save persists. */
export function implementationAttemptSettlements(
	ticketId: string,
	previous: TicketWorkflowRecord | undefined,
	next: TicketWorkflowRecord,
	move?: MoveTicket,
	intent?: WorkflowHistoryIntent,
): SqlStatement[] {
	const statements: SqlStatement[] = [];
	// A failed execution settles the spinning work row instead of leaving it orphaned.
	if (
		next.phase !== "planning"
		&& ["failed", "setup-failed"].includes(next.state)
		&& previous
		&& ["dispatching", "running", "uncertain"].includes(previous.state)
	)
		statements.push(settleLatestWorkAttempt(ticketId, "failed"));
	// A capacity deferral and a Backlog move both stop the unfinished step of the previous visit.
	const deferred =
		previous?.state === "dispatching"
		&& next.state === "queued"
		&& !next.incompleteRetry?.pendingSourceTurnId
		&& !next.reportRetrySourceTurnId
		&& !intent?.handedOff;
	if (move?.status === "backlog" || deferred) statements.push(settleOpenWorkAttempts(ticketId, "canceled"));
	// A settled fact checks the attempt that produced it: the next subtask, a verified candidate, a handoff.
	const advanced = next.subtaskIndex !== undefined && next.subtaskIndex > (previous?.subtaskIndex ?? 0);
	const candidate = !!next.resultSha && next.resultSha !== previous?.resultSha;
	if (advanced || candidate || intent?.handedOff) statements.push(settleLatestWorkAttempt(ticketId, "completed"));
	return statements;
}

export function historyMilestoneStatements(
	ticketId: string,
	events: Milestone[],
	at: string,
	attempt?: string,
	workspaceId?: string,
): SqlStatement[] {
	return events.map((event) => {
		const operation = event.independentFailure ? undefined : attempt;
		return {
			sql: `INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome,revision,reason,attempt,subtaskNumber)
		 SELECT ticketId,?,id,status,?,?,?,?,?,? FROM ticket_history WHERE id=COALESCE((SELECT visitId FROM ticket_history_workspaces WHERE workspaceId=?),(SELECT MAX(id) FROM ticket_history WHERE ticketId=? AND type='status'))
		 AND (?<>'failure' OR ? IS NULL OR NOT EXISTS (SELECT 1 FROM ticket_history WHERE ticketId=? AND type IN ('failure','canceled') AND attempt=?))`,
			parameters: [
				at,
				event.type,
				event.outcome,
				event.revision ?? null,
				event.reason ?? null,
				operation ?? null,
				event.subtaskNumber ?? null,
				workspaceId ?? null,
				ticketId,
				event.type,
				operation ?? null,
				ticketId,
				operation ?? null,
			],
		};
	});
}

export class TicketHistoryStore implements ITicketHistoryStore, ITicketAgentHistory {
	private schema: Promise<unknown> = Promise.resolve();
	constructor(
		private readonly database: IDatabase,
		private readonly now: () => Date = () => new Date(),
	) {}
	/** Additive columns are initialized once, serialized, before the first read or settlement. */
	private ensureColumns(): Promise<unknown> {
		const operation = this.schema.then(async () => {
			const columns = z
				.array(z.object({ name: z.string() }))
				.parse(await this.database.all("PRAGMA table_info(ticket_history)"));
			if (!columns.some(({ name }) => name === "subtaskNumber"))
				await this.database.run("ALTER TABLE ticket_history ADD COLUMN subtaskNumber INTEGER");
		});
		this.schema = operation.catch(() => {});
		return operation;
	}
	/** Later settlements win per affected event; append order is authoritative. */
	private async settledOutcomes(): Promise<Map<number, string>> {
		const settlements = z
			.array(z.object({ eventId: z.number(), outcome: z.string(), target: z.number().nullable() }))
			.parse(
				await this.database.all("SELECT eventId,outcome,target FROM ticket_history_settlements ORDER BY id"),
			);
		const outcomes = new Map<number, string>();
		for (const { eventId, outcome, target } of settlements) outcomes.set(target ?? eventId, outcome);
		return outcomes;
	}
	async read(ticketId: string): Promise<TicketHistoryRecording> {
		await this.ensureColumns();
		const rows = await this.database.all(
			`SELECT id,ticketId,at,COALESCE(visitId,id) AS visitId,status,type,outcome,revision,reason,subtaskNumber,bootstrapped
			 FROM ticket_history WHERE ticketId=? ORDER BY id`,
			[ticketId],
		);
		const settled = await this.settledOutcomes();
		const start = z.object({ at: z.iso.datetime(), bootstrapped: z.number() }).parse(rows.at(0));
		const events = rows.map((row) => {
			const {
				id,
				revision,
				reason,
				subtaskNumber,
				bootstrapped: _bootstrapped,
				outcome,
				...event
			} = row as Record<string, unknown>;
			return ticketHistoryEventSchema.parse({
				...event,
				id,
				outcome: settled.get(id as number) ?? outcome,
				...(revision !== null && { revision }),
				...(reason !== null && { reason }),
				...(subtaskNumber !== null && { subtaskNumber }),
			});
		});
		return {
			recordedFrom: start.at,
			bootstrapped: Boolean(start.bootstrapped),
			events,
		};
	}
	/** Appends a private settlement that settles a tracked work row by its exact start event ID. */
	async settle(eventId: number, outcome: TicketHistoryEvent["outcome"], target?: number): Promise<void> {
		await this.ensureColumns();
		await this.database.run("INSERT INTO ticket_history_settlements(eventId,outcome,target) VALUES(?,?,?)", [
			eventId,
			ticketHistoryEventSchema.shape.outcome.parse(outcome),
			target ?? null,
		]);
	}
	async observe(record: AgentThreadRecord, failure?: AgentTurnFailure): Promise<void> {
		if (!record.managed || record.abandoned || !record.turnId) return;
		const type =
			record.status === "waiting"
				? "action-required"
				: record.status === "running"
					? "resumed"
					: record.status === "failed"
						? "failure"
						: record.status === "interrupted"
							? "canceled"
							: undefined;
		if (!type) return;
		const outcome =
			record.status === "waiting"
				? "action-required"
				: record.status === "running"
					? "working"
					: record.status === "failed"
						? "failed"
						: "canceled";
		await this.database.transaction([
			{
				sql: `INSERT INTO ticket_history(ticketId,at,visitId,status,type,outcome,reason,attempt)
			 SELECT h.ticketId,?,h.id,h.status,?,?,?,? FROM ticket_workflows w JOIN ticket_history h ON h.ticketId=w.ticketId
			 WHERE h.id=(SELECT MAX(id) FROM ticket_history WHERE ticketId=w.ticketId AND type='status')
			 AND json_extract(w.record,'$.state') IN ('dispatching','running','uncertain')
			 AND CASE json_extract(w.record,'$.phase') WHEN 'planning' THEN json_extract(w.record,'$.plannerId') ELSE json_extract(w.record,'$.implementerId') END=?
			 AND (json_extract(w.record,'$.turnId')=? OR (json_extract(w.record,'$.state')='dispatching' AND COALESCE(json_extract(w.record,'$.previousTurnId'),'')<>?))
			 AND COALESCE((SELECT status FROM ticket_history_agent_states WHERE threadId=? AND turnId=?),'')<>?
			 AND (?<>'resumed' OR (SELECT status FROM ticket_history_agent_states WHERE threadId=? AND turnId=?)='waiting')
			 AND (?<>'failure' OR NOT EXISTS (SELECT 1 FROM ticket_history WHERE ticketId=w.ticketId AND type='failure' AND attempt=?))`,
				parameters: [
					this.now().toISOString(),
					type,
					outcome,
					record.status === "waiting"
						? "Action required in Chat"
						: record.status === "failed"
							? failure === "context-window"
								? "The agent reached its context window limit. Review Chat and retry."
								: failure === "provider-request"
									? "The inference provider request failed. Review Chat and retry."
									: "Agent turn failed. Review Chat and retry."
							: null,
					`${record.id}:${record.turnId}`,
					record.id,
					record.turnId,
					record.turnId,
					record.id,
					record.turnId,
					record.status,
					type,
					record.id,
					record.turnId,
					type,
					`${record.id}:${record.turnId}`,
				],
			},
			{
				sql: "INSERT INTO ticket_history_agent_states(threadId,turnId,status) VALUES(?,?,?) ON CONFLICT(threadId,turnId) DO UPDATE SET status=excluded.status",
				parameters: [record.id, record.turnId, record.status],
			},
		]);
	}
}

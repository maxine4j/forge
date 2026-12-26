import { z } from "zod";

import type { UsageScope } from "../cost/types.ts";
import type { IDatabase } from "../database/sqlite-database.ts";

const providerErrors = [
	"httpConnectionFailed",
	"responseStreamConnectionFailed",
	"responseStreamDisconnected",
	"responseTooManyFailedAttempts",
] as const;

export function codexFailureCause(info: unknown) {
	if (info === "usageLimitExceeded") return "quota";
	if (info === "contextWindowExceeded") return "context-window";
	if (info === "sandboxError") return "tool";
	if (["serverOverloaded", "internalServerError", "badRequest", "unauthorized"].some((value) => value === info))
		return "provider";
	if (typeof info === "object" && info !== null) {
		const tag = providerErrors.find((key) => Object.hasOwn(info, key));
		if (tag) {
			const { data } = z.object({ httpStatusCode: z.number().nullish() }).safeParse(Reflect.get(info, tag));
			if (data?.httpStatusCode === 429) return "rate-limit";
			if (data?.httpStatusCode === 408 || data?.httpStatusCode === 504) return "timeout";
			return "provider";
		}
	}
	return "unknown";
}

const activities = ["tool", "approval", "clarification"] as const;
type Activity = (typeof activities)[number];
const issueEvents = ["provider-retry", "turn-failure", "tool-failure", "turn-interrupted", "dispatch-failure"] as const;
type IssueEvent = (typeof issueEvents)[number];
type Scope = Pick<UsageScope, "providerId" | "providerKind" | "phase">;
type Observation = Scope & ({ activity: Activity; durationMs: number } | { event: IssueEvent; cause: string });

export interface IAgentRuntimeMetrics {
	begin(threadId: string, scope: Scope): void;
	tool(threadId: string, turnId: string, id: string, state: "start" | "complete" | "failed" | "timeout"): void;
	request(threadId: string, turnId: string, id: string, kind: "approval" | "clarification"): void;
	resolved(threadId: string, id: string): void;
	retry(threadId: string, turnId: string, cause: string): void;
	dispatchFailure(scope: Scope, cause: string): void;
	finish(threadId: string, turnId: string, outcome: "completed" | "failed" | "interrupted", cause?: string): void;
	detach(threadId?: string): void;
}

interface ActiveTurn {
	scope: Scope;
	turnId?: string;
	tools: Set<string>;
	reportedFailures: Set<string>;
	requests: Map<string, "approval" | "clarification">;
	activity?: Activity | undefined;
	startedAt: number;
}

/** Observes accepted protocol events. Open intervals are discarded when the connection becomes uncertain. */
export class AgentRuntimeMetrics implements IAgentRuntimeMetrics {
	private readonly turns = new Map<string, ActiveTurn>();
	private writes = Promise.resolve();

	constructor(
		private readonly store: { append(at: number, observation: Observation): Promise<void> },
		private readonly wallNow: () => number,
		private readonly monotonicNow: () => number,
		private readonly failed: (error: unknown) => void,
	) {}

	begin(threadId: string, scope: Scope): void {
		this.turns.set(threadId, {
			scope,
			tools: new Set(),
			reportedFailures: new Set(),
			requests: new Map(),
			startedAt: this.monotonicNow(),
		});
	}

	tool(threadId: string, turnId: string, id: string, state: "start" | "complete" | "failed" | "timeout"): void {
		const turn = this.turn(threadId, turnId);
		if (!turn) return;
		if (state === "start") turn.tools.add(id);
		else {
			turn.tools.delete(id);
			if ((state === "failed" || state === "timeout") && !turn.reportedFailures.has(id)) {
				turn.reportedFailures.add(id);
				this.append({ ...turn.scope, event: "tool-failure", cause: state === "timeout" ? "timeout" : "tool" });
			}
		}
		this.transition(turn);
	}

	request(threadId: string, turnId: string, id: string, kind: "approval" | "clarification"): void {
		const turn = this.turn(threadId, turnId);
		if (!turn) return;
		turn.requests.set(id, kind);
		this.transition(turn);
	}

	resolved(threadId: string, id: string): void {
		const turn = this.turns.get(threadId);
		if (turn?.requests.delete(id)) this.transition(turn);
	}

	retry(threadId: string, turnId: string, cause: string): void {
		const turn = this.turn(threadId, turnId);
		if (turn) this.append({ ...turn.scope, event: "provider-retry", cause });
	}

	dispatchFailure(scope: Scope, cause: string): void {
		this.append({ ...scope, event: "dispatch-failure", cause });
	}

	finish(threadId: string, turnId: string, outcome: "completed" | "failed" | "interrupted", cause = "unknown"): void {
		const turn = this.turn(threadId, turnId);
		if (!turn) return;
		this.turns.delete(threadId);
		this.finishInterval(turn, this.monotonicNow());
		if (outcome === "failed") this.append({ ...turn.scope, event: "turn-failure", cause });
		if (outcome === "interrupted") this.append({ ...turn.scope, event: "turn-interrupted", cause: "interrupted" });
	}

	detach(threadId?: string): void {
		if (threadId === undefined) this.turns.clear();
		else this.turns.delete(threadId);
	}

	async close(): Promise<void> {
		this.detach();
		await this.writes;
	}

	private turn(threadId: string, turnId: string): ActiveTurn | undefined {
		const turn = this.turns.get(threadId);
		if (!turn || (turn.turnId !== undefined && turn.turnId !== turnId)) return undefined;
		turn.turnId = turnId;
		return turn;
	}

	private transition(turn: ActiveTurn): void {
		const waits = [...turn.requests.values()];
		const next = waits.includes("approval")
			? "approval"
			: waits.includes("clarification")
				? "clarification"
				: turn.tools.size
					? "tool"
					: undefined;
		if (turn.activity === next) return;
		const now = this.monotonicNow();
		this.finishInterval(turn, now);
		turn.activity = next;
		turn.startedAt = now;
	}

	private finishInterval(turn: ActiveTurn, now: number): void {
		const durationMs = now - turn.startedAt;
		if (turn.activity && durationMs > 0) this.append({ ...turn.scope, activity: turn.activity, durationMs });
	}

	private append(observation: Observation): void {
		const at = this.wallNow();
		this.writes = this.writes.then(() => this.store.append(at, observation)).catch((error) => this.failed(error));
	}
}

const storedScope = z.object({
	providerId: z.string().nullable(),
	providerKind: z.enum(["openai", "ollama"]).nullable(),
	phase: z.enum(["planning", "implementation", "rebase", "review", "chat", "code-review"]),
});
const activityRow = storedScope.extend({ activity: z.enum(activities), seconds: z.number().positive() });
const issueRow = storedScope.extend({ event: z.enum(issueEvents), cause: z.string(), count: z.int().positive() });

export class AgentRuntimeMetricsStore {
	constructor(private readonly database: IDatabase) {}

	async initialize(): Promise<void> {
		await this.database.transaction([
			{
				sql: `CREATE TABLE IF NOT EXISTS agent_runtime_observations (
				at INTEGER NOT NULL, providerId TEXT, providerKind TEXT, phase TEXT NOT NULL,
				activity TEXT, durationMs REAL, event TEXT, cause TEXT)`,
			},
			{ sql: "CREATE INDEX IF NOT EXISTS agent_runtime_observations_at ON agent_runtime_observations(at)" },
		]);
	}

	async append(at: number, observation: Observation): Promise<void> {
		const details =
			"activity" in observation
				? [observation.activity, observation.durationMs, null, null]
				: [null, null, observation.event, observation.cause];
		await this.database.run("INSERT INTO agent_runtime_observations VALUES(?,?,?,?,?,?,?,?)", [
			at,
			observation.providerId ?? null,
			observation.providerKind ?? null,
			observation.phase,
			...details,
		]);
	}

	async read(from: number, now: number) {
		const [activity, issues] = await Promise.all([
			this.database.all(
				`SELECT providerId,providerKind,phase,activity,SUM(durationMs)/1000 AS seconds
				 FROM agent_runtime_observations WHERE at>? AND at<=? AND activity IS NOT NULL
				 GROUP BY providerId,providerKind,phase,activity`,
				[from, now],
			),
			this.database.all(
				`SELECT providerId,providerKind,phase,event,cause,COUNT(*) AS count
				 FROM agent_runtime_observations WHERE at>? AND at<=? AND event IS NOT NULL
				 GROUP BY providerId,providerKind,phase,event,cause`,
				[from, now],
			),
		]);
		return {
			activity: activity.map((row) => activityRow.parse(row)),
			issues: issues.map((row) => issueRow.parse(row)),
		};
	}
}

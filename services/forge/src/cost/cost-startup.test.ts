import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { describe, expect, test } from "vitest";

import { UsageRecovery } from "../codex/usage-rollouts.ts";
import type { IUsageRollouts } from "../codex/usage-rollouts.ts";
import type { IDatabase } from "../database/sqlite-database.ts";
import { SqliteDatabase } from "../database/sqlite-database.ts";
import type { SqlStatement, SqlValue } from "../database/types.ts";
import { modelRates } from "./api-pricing.ts";
import { CostStore } from "./cost-store.ts";
import type { UsageTurn } from "./types.ts";

// Opt-in startup benchmark for TASK-231: set FORGE_COST_STARTUP_BENCH=1 and run only this file.
const enabled = process.env["FORGE_COST_STARTUP_BENCH"] === "1";
const suite = enabled ? describe : describe.skip;

const COMPLETE_TURNS = 100_000;
const RECOVERY_TURNS = 4;
const BACKFILL_TURNS = 6;
const MODEL = "gpt-5.5";
const START = "2026-12-01T00:00:00.000Z";
const END = "2026-12-01T00:00:01.000Z";
const RATES = modelRates(MODEL);

interface RunResult {
	recoveryMs: number;
	backfillMs: number;
	combinedMs: number;
	recoveryDecoded: number;
	backfillDecoded: number;
	digest: string;
}

const chunked = <T>(items: T[], size: number): T[][] => {
	const chunks: T[][] = [];
	for (let offset = 0; offset < items.length; offset += size) chunks.push(items.slice(offset, offset + size));
	return chunks;
};

const counts = (input: number, output: number) => ({
	input_tokens: input,
	cached_input_tokens: 0,
	output_tokens: output,
});

const rolloutLines = (turnId: string): string[] => [
	JSON.stringify({ type: "event_msg", timestamp: START, payload: { type: "task_started", turn_id: turnId } }),
	JSON.stringify({
		type: "event_msg",
		timestamp: START,
		payload: {
			type: "token_count",
			info: { total_token_usage: counts(300_000, 300), last_token_usage: counts(300_000, 300) },
		},
	}),
	JSON.stringify({
		type: "event_msg",
		timestamp: END,
		payload: { type: "task_complete", turn_id: turnId, duration_ms: 1000 },
	}),
];

const recoveryRollouts: IUsageRollouts = {
	list: async () =>
		Array.from({ length: RECOVERY_TURNS }, (_, index) => ({
			threadId: `recovery-${index}`,
			path: `recovery-${index}`,
		})),
	lines: async function* (path) {
		yield* rolloutLines(`recovery-turn-${path.slice("recovery-".length)}`);
	},
};

/** Seeds the fixture: settled priced history, priced turns missing terminal metadata, and priced-history-free turns needing rates. */
const seed = async (store: CostStore): Promise<void> => {
	if (!RATES) throw new Error("missing fixture rates");
	const billing = { localCurrency: "USD", monthlyPlanLocal: 20, usdToLocal: 1, rates: RATES };
	const complete: UsageTurn[] = Array.from({ length: COMPLETE_TURNS }, (_, index) => ({
		projectId: "bench",
		threadId: `complete-${index}`,
		turnId: `complete-turn-${index}`,
		phase: "chat" as const,
		startedAt: START,
		completedAt: END,
		outcome: "completed" as const,
		model: MODEL,
		billing,
		input: 1000,
		cached: 100,
		output: 200,
		durationMs: 1000,
	}));
	const recoverable: UsageTurn[] = Array.from({ length: RECOVERY_TURNS }, (_, index) => ({
		projectId: "bench",
		threadId: `recovery-${index}`,
		turnId: `recovery-turn-${index}`,
		phase: "chat" as const,
		startedAt: START,
		model: MODEL,
		billing,
		input: 300_000,
		cached: 0,
		output: 300,
	}));
	const unpriced: UsageTurn[] = Array.from({ length: BACKFILL_TURNS }, (_, index) => ({
		projectId: "bench",
		threadId: `unpriced-${index}`,
		turnId: `unpriced-turn-${index}`,
		phase: "chat" as const,
		startedAt: START,
		completedAt: END,
		outcome: "completed" as const,
		model: MODEL,
		billing: { localCurrency: "USD", monthlyPlanLocal: 20, usdToLocal: 1 },
		input: 1000,
		cached: 100,
		output: 200,
		durationMs: 1000,
	}));
	const all = [...complete, ...recoverable, ...unpriced];
	for (const group of chunked(all, 100)) await Promise.all(group.map((turn) => store.save(turn)));
};

interface Digest {
	turns: number;
	priced: number;
	apiUsd: string;
}

const digestOf = async (store: CostStore): Promise<Digest> => {
	const { turns } = await store.read();
	let total = 0;
	let priced = 0;
	for (const turn of turns)
		if (turn.apiUsd !== undefined) {
			total += turn.apiUsd;
			priced += 1;
		}
	return { turns: turns.length, priced, apiUsd: total.toFixed(6) };
};

/** Runs one warm-up plus five measured startup passes, each on a fresh temporary database. */
const runOnce = async (): Promise<RunResult> => {
	const directory = await mkdtemp(join(tmpdir(), "forge-cost-startup-bench-"));
	try {
		const database = new SqliteDatabase(join(directory, "forge.sqlite"));
		await database.initialize();
		const counter = { decoded: 0, enabled: false };
		// Count only usage record payloads read from codex_usage: dispatch rows live in another table and the
		// keyed existence check selects a literal, never a record.
		const counting: IDatabase = {
			initialize: () => database.initialize(),
			close: () => database.close(),
			run: (sql, parameters) => database.run(sql, parameters),
			transaction: (statements: SqlStatement[]) => database.transaction(statements),
			all: async (sql: string, parameters: SqlValue[] = []) => {
				const rows = await database.all(sql, parameters);
				if (counter.enabled)
					for (const row of rows)
						if (sql.includes("codex_usage") && row && typeof row === "object" && "record" in row)
							counter.decoded += 1;
				return rows;
			},
		};
		const store = new CostStore(counting);
		await store.initialize(START);
		counter.enabled = false;
		await seed(store);
		const recovery = new UsageRecovery(recoveryRollouts, store);
		const t0 = performance.now();
		counter.enabled = true;
		counter.decoded = 0;
		await recovery.recover();
		const recoveryDecoded = counter.decoded;
		const t1 = performance.now();
		counter.decoded = 0;
		await store.backfillPrices(new Map());
		const backfillDecoded = counter.decoded;
		const t2 = performance.now();
		counter.enabled = false;
		const digest = await digestOf(store);
		return {
			recoveryMs: t1 - t0,
			backfillMs: t2 - t1,
			combinedMs: t2 - t0,
			recoveryDecoded,
			backfillDecoded,
			digest: JSON.stringify(digest),
		};
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
};

const median = (values: number[]): number => {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)]!;
};

suite("startup usage benchmark", () => {
	test("times recovery and backfill on synthetic history", async () => {
		const results: RunResult[] = [];
		for (let run = 0; run < 6; run++) results.push(await runOnce());
		const measured = results.slice(1);
		for (const result of results) expect(result.digest).toBe(results[0]!.digest);
		const digest = JSON.parse(results[0]!.digest) as Digest;
		expect(digest.turns).toBe(COMPLETE_TURNS + RECOVERY_TURNS + BACKFILL_TURNS);
		expect(digest.priced).toBe(COMPLETE_TURNS + RECOVERY_TURNS + BACKFILL_TURNS);
		const report = {
			node: process.version,
			measuredRuns: measured.length,
			recoveryMedianMs: median(measured.map((result) => result.recoveryMs)),
			backfillMedianMs: median(measured.map((result) => result.backfillMs)),
			combinedMedianMs: median(measured.map((result) => result.combinedMs)),
			recoveryDecoded: measured.map((result) => result.recoveryDecoded),
			backfillDecoded: measured.map((result) => result.backfillDecoded),
			digest,
		};
		console.log(`FORGE_COST_STARTUP_BENCH ${JSON.stringify(report)}`);
	}, 1_800_000);
});

import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { UsageRecovery } from "../codex/usage-rollouts.ts";
import { SqliteDatabase } from "../database/sqlite-database.ts";
import { comparisonModels } from "./api-pricing.ts";
import { CostStore } from "./cost-store.ts";

test("recovers omitted durations and request tiers and fills only missing prices on restart", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new CostStore(db);
		const at = "2026-11-28T00:00:00.000Z";
		await store.initialize(at);
		const turn = {
			projectId: "repo",
			threadId: "thread",
			turnId: "turn",
			phase: "planning" as const,
			ticketId: "TASK-1",
			startedAt: at,
			model: "gpt-6.2-sol",
			billing: { localCurrency: "AUD", monthlyPlanLocal: 30, usdToLocal: 1.5 },
			input: 500_000,
			cached: 0,
			output: 400,
		};
		await store.save(turn);
		await store.save({ ...turn, input: undefined, cached: undefined, output: undefined, durationMs: 1000 });
		expect((await store.read()).turns[0]).toMatchObject({ input: 500_000, durationMs: 1000 });
		await store.save({ ...turn, threadId: "ollama", providerKind: "ollama", providerId: "local", model: "qwen" });
		await store.save({ ...turn, turnId: "unknown", pricingUnavailable: true });
		await store.save({ ...turn, turnId: "aggregate" });
		await store.saveDispatch({
			...turn,
			threadId: "pending",
			input: undefined,
			cached: undefined,
			output: undefined,
		});
		const startAt = "2026-11-28T00:00:00.010Z";
		const endAt = "2026-11-28T00:00:01.010Z";
		const usage = (input: number, output: number) => ({
			input_tokens: input,
			cached_input_tokens: 0,
			output_tokens: output,
		});
		const lines = (id: string) => [
			JSON.stringify({ type: "event_msg", timestamp: startAt, payload: { type: "task_started", turn_id: id } }),
			JSON.stringify({ type: "turn_context", payload: { turn_id: id, model: "gpt-6.2-sol" } }),
			...[
				[300_000, 300_000, 300, 300],
				[500_000, 200_000, 400, 100],
			].map(([total, last, output, delta]) =>
				JSON.stringify({
					type: "event_msg",
					timestamp: startAt,
					payload: {
						type: "token_count",
						info: { total_token_usage: usage(total!, output!), last_token_usage: usage(last!, delta!) },
					},
				}),
			),
			JSON.stringify({
				type: "event_msg",
				timestamp: endAt,
				payload: { type: "task_complete", turn_id: id, duration_ms: 1000 },
			}),
		];
		const recovery = new UsageRecovery(
			{
				list: async () => [
					{ threadId: "thread", path: "turn" },
					{ threadId: "pending", path: "found" },
				],
				lines: async function* (id) {
					yield* lines(id);
				},
			},
			store,
		);
		const prices = new Map([["local", "gpt-6.1-terra"]]);
		await recovery.recover();
		await store.backfillPrices(prices);
		const before = await store.read();
		expect(before.turns.find(({ turnId }) => turnId === "turn")).toMatchObject({
			durationMs: 1000,
			completedAt: endAt,
			outcome: "completed",
			longContext: { input: 300_000, output: 300 },
			apiUsd: 1.6055,
			billing: { usdToLocal: 1.5, ratesBackfilled: true },
		});
		expect(before.turns.find(({ threadId }) => threadId === "ollama")?.billing.benchmark).toMatchObject({
			model: "gpt-6.1-terra",
			backfilled: true,
		});
		expect(before.turns.find(({ turnId }) => turnId === "aggregate")).toMatchObject({
			apiUsd: 1.004,
			requestPricingIncomplete: true,
		});
		expect(before.turns.find(({ turnId }) => turnId === "unknown")?.apiUsd).toBeUndefined();
		expect(before.turns.find(({ threadId }) => threadId === "pending")).toMatchObject({
			turnId: "found",
			durationMs: 1000,
			apiUsd: 1.6055,
		});
		expect(await store.readDispatches()).toEqual([]);
		await recovery.recover();
		await store.backfillPrices(prices);
		expect(await store.read()).toEqual(before);
	} finally {
		await db.close();
	}
});

test("persists one usage snapshot per turn across restarts and reads all projects and isolates tickets", async () => {
	const directory = await mkdtemp(join(tmpdir(), "forge-cost-"));
	const path = join(directory, "forge.sqlite");
	const date = "2026-11-11T00:00:00.000Z";
	const record = {
		projectId: "a",
		threadId: "thread",
		turnId: "turn",
		phase: "planning",
		ticketId: "TASK-1",
		startedAt: date,
		billing: {
			localCurrency: "AUD",
			monthlyPlanLocal: 30,
			usdToLocal: 1.5,
			rateDate: "2026-11-10",
			fetchedAt: date,
			rates: { input: 2, cached: 0.1, output: 10 },
		},
		input: 20,
		cached: 10,
		output: 3,
	} as const;
	let db = new SqliteDatabase(path);
	try {
		await db.initialize();
		const store = new CostStore(db);
		await store.initialize(date);
		await store.save(record);
		await store.save({ ...record, output: 10, durationMs: 1000 });
		await store.save({ ...record, projectId: "b", threadId: "other" });
		await db.close();
		db = new SqliteDatabase(path);
		await db.initialize();
		const reopened = new CostStore(db);
		await reopened.initialize("2026-11-12T00:00:00.000Z");
		expect(await reopened.read("TASK-1")).toMatchObject({
			since: date,
			turns: [
				{ ...record, output: 10, durationMs: 1000 },
				{ ...record, projectId: "b", threadId: "other" },
			],
		});
		expect((await reopened.read("TASK-2")).turns).toHaveLength(0);
		await db.run(
			`WITH RECURSIVE turns(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM turns WHERE n<1000)
			 INSERT INTO codex_usage(projectId,threadId,turnId,record)
			 SELECT 'a','thread','turn-'||n,json_set(?,'$.turnId','turn-'||n) FROM turns`,
			[JSON.stringify(record)],
		);
		const history = await reopened.read();
		expect(history.turns).toHaveLength(1002);
		expect(history.turns.at(-1)?.turnId).toBe("turn-1000");
		const next = "2026-11-11T00:00:00.001Z";
		await reopened.save({ ...record, turnId: "new", startedAt: next });
		expect((await reopened.read("TASK-1", { from: next, to: next })).turns).toMatchObject([{ turnId: "new" }]);
		expect((await reopened.read(undefined, { from: date, to: date })).turns).toHaveLength(1002);
	} finally {
		await db.close();
		await rm(directory, { recursive: true, force: true });
	}
});

test("concurrent notifications preserve dispatch billing, phase and model rates without repricing", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new CostStore(db);
		await store.initialize("2026-11-12T00:00:00.000Z");
		const record = {
			projectId: "repo",
			providerId: "openai-at-dispatch",
			threadId: "thread",
			turnId: "turn",
			phase: "planning" as const,
			ticketId: "TASK-1",
			startedAt: "2026-11-12T00:00:00.000Z",
			billing: {
				localCurrency: "AUD",
				monthlyPlanLocal: 30,
				usdToLocal: 1.5,
				usdToAud: 1.5,
				rateDate: "2026-11-10",
				fetchedAt: "2026-11-12T00:00:00.000Z",
				rates: { input: 2, cached: 0.1, output: 10 },
			},
			input: 1000000,
			cached: 500000,
			output: 100000,
		};
		await store.save(record);
		await Promise.all(
			Array.from({ length: 10 }, () =>
				store.save({
					...record,
					phase: "implementation",
					ticketId: "TASK-2",
					providerId: "replacement",
					billing: {
						localCurrency: "EUR",
						monthlyPlanLocal: 99,
						usdToLocal: 0.9,
						rates: { input: 100, cached: 100, output: 100 },
					},
					output: 200000,
				}),
			),
		);
		await store.save(record); // stale notification must not roll usage back
		const history = await store.read("TASK-1");
		expect(history.turns).toHaveLength(1);
		expect(history.turns[0]).toMatchObject({
			phase: "planning",
			ticketId: "TASK-1",
			providerId: "openai-at-dispatch",
			billing: record.billing,
			output: 200000,
			apiUsd: 3.05,
		});
		expect((await store.read("TASK-2")).turns).toEqual([]);
		await store.save({ ...record, output: 200000, pricingUnavailable: true });
		expect((await store.read()).turns[0]?.apiUsd).toBeUndefined();
		expect((await store.read()).turns[0]?.billing).toEqual(record.billing);
	} finally {
		await db.close();
	}
});

test("selects only incomplete turns in SQLite, treating absent and null fields alike", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new CostStore(db);
		const at = "2026-11-28T00:00:00.000Z";
		await store.initialize(at);
		const base = {
			projectId: "repo",
			providerId: "provider",
			startedAt: at,
			billing: { localCurrency: "AUD", monthlyPlanLocal: 30, usdToLocal: 1.5 },
		};
		const insert = async (record: Record<string, unknown>) => {
			const { projectId, threadId, turnId, ticketId } = record as {
				projectId: string;
				threadId: string;
				turnId: string;
				ticketId?: string;
			};
			await db.run("INSERT INTO codex_usage(projectId, threadId, turnId, ticketId, record) VALUES(?,?,?,?,?)", [
				projectId,
				threadId,
				turnId,
				ticketId ?? null,
				JSON.stringify(record),
			]);
		};
		// Complete history stays out of recovery, including zero-valued and alias-priced records.
		await store.save({
			...base,
			threadId: "complete",
			turnId: "complete",
			phase: "planning",
			ticketId: "TASK-1",
			model: "gpt-6.1-sol",
			outcome: "completed",
			durationMs: 1000,
			input: 100,
			cached: 10,
			output: 20,
		});
		await store.save({
			...base,
			threadId: "zero",
			turnId: "zero",
			phase: "chat",
			model: "gpt-6.1-terra",
			outcome: "completed",
			durationMs: 0,
			input: 0,
			cached: 0,
			output: 0,
		});
		await store.save({
			...base,
			threadId: "alias",
			turnId: "alias",
			phase: "chat",
			model: "gpt-5.6",
			outcome: "completed",
			durationMs: 10,
			input: 5,
			cached: 0,
			output: 1,
		});
		await store.save({
			...base,
			threadId: "unavailable",
			turnId: "unavailable",
			phase: "chat",
			outcome: "interrupted",
			pricingUnavailable: true,
			durationMs: 10,
			input: 0,
		});
		await store.save({
			...base,
			threadId: "rates",
			turnId: "rates",
			phase: "chat",
			outcome: "completed",
			billing: { localCurrency: "AUD", monthlyPlanLocal: 30, rates: { input: 2, cached: 0.1, output: 10 } },
			durationMs: 10,
			input: 5,
		});
		await store.save({
			...base,
			threadId: "tiered",
			turnId: "tiered",
			phase: "chat",
			model: "gpt-6.2-astra",
			outcome: "completed",
			durationMs: 10,
			input: 5,
			longContext: { input: 0, cached: 0, output: 0 },
		});
		await store.save({ ...base, threadId: "missing", turnId: "missing", phase: "chat" });
		await store.save({
			...base,
			threadId: "empty-model",
			turnId: "empty-model",
			phase: "chat",
			model: "",
			outcome: "completed",
			durationMs: 10,
			input: 5,
		});
		await store.save({
			...base,
			threadId: "no-input",
			turnId: "no-input",
			phase: "chat",
			model: "gpt-6.2-sol",
			outcome: "completed",
			durationMs: 10,
		});
		await store.save({
			...base,
			threadId: "ollama",
			turnId: "ollama",
			phase: "chat",
			providerKind: "ollama",
			model: "qwen3",
			billing: { localCurrency: "AUD", monthlyPlanLocal: 30, benchmark: { model: "gpt-6.2-sol" } },
			outcome: "completed",
			durationMs: 10,
			input: 5,
		});
		await store.save({
			...base,
			threadId: "ollama-tier",
			turnId: "ollama-tier",
			phase: "chat",
			providerKind: "ollama",
			model: "gpt-6.2-sol",
			billing: { localCurrency: "AUD", monthlyPlanLocal: 30, benchmark: { model: "gpt-6.1-terra" } },
			outcome: "completed",
			durationMs: 10,
			input: 5,
		});
		// Explicit JSON nulls behave like omitted fields.
		await insert({
			...base,
			threadId: "nulls",
			turnId: "nulls",
			phase: "planning",
			ticketId: "TASK-1",
			model: null,
			outcome: null,
			durationMs: null,
			input: null,
			cached: null,
			output: null,
			longContext: null,
			apiUsd: null,
			completedAt: null,
		});
		// More than one page of candidates.
		await db.run(
			`WITH RECURSIVE turns(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM turns WHERE n<1200)
			 INSERT INTO codex_usage(projectId, threadId, turnId, record)
			 SELECT 'repo', 'bulk', 'bulk-' || n, json_set(?, '$.turnId', 'bulk-' || n) FROM turns`,
			[JSON.stringify({ ...base, threadId: "bulk", turnId: "bulk-1", phase: "chat" })],
		);
		const candidates = await store.readRecoveryCandidates();
		expect(candidates.map(({ turnId }) => turnId)).toEqual([
			"missing",
			"empty-model",
			"no-input",
			"ollama",
			"nulls",
			...Array.from({ length: 1200 }, (_, index) => `bulk-${index + 1}`),
		]);
		expect(candidates[0]).not.toHaveProperty("requestUsage");
		expect(await store.hasTurn("complete", "complete")).toBe(true);
		expect(await store.hasTurn("complete", "absent")).toBe(false);
		expect(await store.hasTurn("absent", "complete")).toBe(false);
		// History and window reads keep every recorded turn.
		expect((await store.read()).turns).toHaveLength(1212);
		expect((await store.read("TASK-1")).turns).toHaveLength(2);
	} finally {
		await db.close();
	}
});

test("reconciles pending dispatches against complete, incomplete, new and ambiguous turns", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new CostStore(db);
		const at = "2026-12-01T00:00:00.000Z";
		await store.initialize(at);
		const base = {
			projectId: "repo",
			providerId: "provider",
			phase: "planning" as const,
			ticketId: "TASK-1",
			startedAt: at,
			billing: { localCurrency: "AUD", monthlyPlanLocal: 30, usdToLocal: 1.5 },
		};
		await store.save({
			...base,
			threadId: "complete",
			turnId: "turn-a",
			model: "gpt-6.1-sol",
			outcome: "completed",
			durationMs: 1000,
			input: 500,
			cached: 50,
			output: 60,
		});
		await store.save({ ...base, threadId: "incomplete", turnId: "turn-b" });
		for (const threadId of ["complete", "incomplete", "fresh", "ambiguous"])
			await store.saveDispatch({ ...base, threadId });
		expect(await store.readDispatches()).toHaveLength(4);
		const startAt = "2026-12-01T00:00:01.000Z";
		const endAt = "2026-12-01T00:00:02.000Z";
		const usage = (input: number, cached: number, output: number) => ({
			input_tokens: input,
			cached_input_tokens: cached,
			output_tokens: output,
		});
		const lines = (...ids: string[]) =>
			ids.flatMap((id) => [
				JSON.stringify({
					type: "event_msg",
					timestamp: startAt,
					payload: { type: "task_started", turn_id: id },
				}),
				JSON.stringify({ type: "turn_context", payload: { turn_id: id, model: "gpt-6.1-sol" } }),
				JSON.stringify({
					type: "event_msg",
					timestamp: startAt,
					payload: {
						type: "token_count",
						info: { total_token_usage: usage(500, 50, 60), last_token_usage: usage(500, 50, 60) },
					},
				}),
				JSON.stringify({
					type: "event_msg",
					timestamp: endAt,
					payload: { type: "task_complete", turn_id: id, duration_ms: 1000 },
				}),
			]);
		const recovery = new UsageRecovery(
			{
				list: async () =>
					[
						{ threadId: "complete", path: "a" },
						{ threadId: "incomplete", path: "b" },
						{ threadId: "fresh", path: "c" },
						{ threadId: "ambiguous", path: "d" },
					].map((file) => ({
						...file,
						path: file.path,
					})),
				lines: async function* (path: string) {
					const threads: Record<string, string[]> = {
						a: ["turn-a"],
						b: ["turn-b"],
						c: ["turn-new"],
						d: ["turn-1", "turn-2"],
					};
					yield* lines(...threads[path]!);
				},
			},
			store,
		);
		await recovery.recover();
		expect(await store.readDispatches()).toHaveLength(1);
		expect((await store.readDispatches())[0]?.threadId).toBe("ambiguous");
		expect((await store.read("TASK-1")).turns).toMatchObject([
			{ threadId: "complete", turnId: "turn-a", input: 500 },
			{ threadId: "incomplete", turnId: "turn-b", outcome: "completed", durationMs: 1000 },
			{ threadId: "fresh", turnId: "turn-new", outcome: "completed", durationMs: 1000 },
		]);
		// Prices stay absent until backfill supplies catalog rates.
		expect((await store.read("TASK-1")).turns.every(({ apiUsd }) => apiUsd === undefined)).toBe(true);
		expect(await store.hasTurn("fresh", "turn-new")).toBe(true);
		expect(await store.hasTurn("ambiguous", "turn-1")).toBe(false);
		// A repeated startup leaves the same persisted history.
		const settled = await store.read();
		await recovery.recover();
		expect(await store.read()).toEqual(settled);
		expect(await store.readDispatches()).toHaveLength(1);
	} finally {
		await db.close();
	}
});

test("selects price-backfill candidates in SQLite and preserves billing snapshots", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new CostStore(db);
		const at = "2026-12-20T00:00:00.000Z";
		await store.initialize(at);
		const base = {
			projectId: "repo",
			providerId: "provider",
			phase: "planning" as const,
			ticketId: "TASK-1",
			startedAt: at,
			billing: {
				localCurrency: "AUD",
				monthlyPlanLocal: 30,
				usdToLocal: 1.5,
				rateDate: "2026-12-19",
				fetchedAt: at,
			},
		};
		const insert = async (record: Record<string, unknown>) => {
			const { projectId, threadId, turnId, ticketId } = record as {
				projectId: string;
				threadId: string;
				turnId: string;
				ticketId?: string;
			};
			await db.run("INSERT INTO codex_usage(projectId, threadId, turnId, ticketId, record) VALUES(?,?,?,?,?)", [
				projectId,
				threadId,
				turnId,
				ticketId ?? null,
				JSON.stringify(record),
			]);
		};
		await store.save({
			...base,
			threadId: "priced",
			turnId: "priced",
			billing: { ...base.billing, rates: { input: 2, cached: 0.1, output: 10 } },
			model: "gpt-6.1-sol",
			outcome: "completed",
			durationMs: 1000,
			input: 100,
			cached: 10,
			output: 20,
		});
		// A recorded zero price is priced, so it stays out of backfill.
		await insert({
			...base,
			threadId: "zero",
			turnId: "zero",
			model: "gpt-6.1-sol",
			apiUsd: 0,
			input: 5,
			cached: 0,
			output: 1,
		});
		// Absent and null prices behave alike, and both are candidates.
		await insert({
			...base,
			threadId: "null-price",
			turnId: "null-price",
			model: "gpt-6.1-sol",
			apiUsd: null,
			input: 5,
			cached: 0,
			output: 1,
		});
		await insert({
			...base,
			threadId: "unknown",
			turnId: "unknown",
			model: "mystery",
			input: 5,
			cached: 0,
			output: 1,
		});
		await insert({
			...base,
			threadId: "empty-model",
			turnId: "empty-model",
			model: "",
			input: 5,
			cached: 0,
			output: 1,
		});
		await insert({
			...base,
			threadId: "unavailable",
			turnId: "unavailable",
			model: "gpt-6.1-sol",
			pricingUnavailable: true,
			input: 5,
			cached: 0,
			output: 1,
		});
		await insert({
			...base,
			threadId: "saved-rates",
			turnId: "saved-rates",
			model: "gpt-6.1-terra",
			billing: { ...base.billing, rates: { input: 2, cached: 0.1, output: 10 } },
			input: 5,
			cached: 1,
			output: 2,
		});
		await insert({ ...base, threadId: "saved-incomplete", turnId: "saved-incomplete", input: 5, cached: 1 });
		await insert({
			...base,
			threadId: "cached-exceeds",
			turnId: "cached-exceeds",
			billing: { ...base.billing, rates: { input: 2, cached: 0.1, output: 10 } },
			input: 5,
			cached: 10,
			output: 1,
		});
		await insert({
			...base,
			threadId: "legacy",
			turnId: "legacy",
			model: "gpt-6.2-sol",
			input: 5,
			cached: 0,
			output: 1,
		});
		await insert({ ...base, threadId: "rates-first", turnId: "rates-first", model: "gpt-6.1-terra" });
		await store.saveRequestUsage({
			threadId: "rates-first",
			turnId: "rates-first",
			sampleId: "s1",
			inputTokens: 4,
			outputTokens: 1,
		});
		const providers = new Map([["provider", "gpt-6.1-terra"]]);
		expect((await store.readBackfillCandidates(providers)).map(({ turnId }) => turnId)).toEqual([
			"null-price",
			"saved-rates",
			"legacy",
			"rates-first",
		]);
		// Rates can be saved before usage arrives, without inventing a price.
		await store.backfillPrices(providers);
		const settled = await store.read();
		const byThread = new Map(settled.turns.map((turn) => [turn.threadId, turn]));
		expect(byThread.get("null-price")?.apiUsd).toBeCloseTo(0.00002, 12);
		expect(byThread.get("null-price")).toMatchObject({
			billing: { usdToLocal: 1.5, rateDate: "2026-12-19", fetchedAt: at, ratesBackfilled: true },
		});
		expect(byThread.get("saved-rates")?.apiUsd).toBeCloseTo(0.0000281, 12);
		expect(byThread.get("rates-first")).toMatchObject({
			billing: { rates: { input: 1, cached: 0.05, output: 5 }, ratesBackfilled: true },
			requestUsage: { requests: 1, input: 4, output: 1 },
		});
		expect(byThread.get("rates-first")?.apiUsd).toBeUndefined();
		// Unpriced and unusable rows keep their absent price.
		for (const threadId of ["unknown", "empty-model", "unavailable", "saved-incomplete", "cached-exceeds"])
			expect(byThread.get(threadId)?.apiUsd).toBeUndefined();
		expect(byThread.get("priced")?.apiUsd).toBeCloseTo(0.000381, 12);
		expect((await store.read("TASK-1")).turns).toHaveLength(settled.turns.length);
		expect((await store.read(undefined, { from: at, to: at })).turns).toHaveLength(settled.turns.length);
		// Nothing is left to backfill, so a repeated startup changes nothing.
		expect(await store.readBackfillCandidates(providers)).toEqual([]);
		await store.backfillPrices(providers);
		expect(await store.read()).toEqual(settled);
	} finally {
		await db.close();
	}
});

test("pages backfill candidates and resolves Ollama benchmarks, aliases and long-context models", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new CostStore(db);
		const at = "2026-12-21T00:00:00.000Z";
		await store.initialize(at);
		const base = {
			projectId: "repo",
			startedAt: at,
			phase: "chat" as const,
			billing: { localCurrency: "AUD", monthlyPlanLocal: 30 },
		};
		const insert = async (record: Record<string, unknown>) =>
			db.run("INSERT INTO codex_usage(projectId, threadId, turnId, ticketId, record) VALUES(?,?,?,?,?)", [
				"repo",
				String(record["threadId"]),
				String(record["threadId"]),
				null,
				JSON.stringify({ ...record, turnId: record["turnId"] ?? record["threadId"] }),
			]);
		// A saved benchmark model outranks the provider mapping and the default.
		await insert({
			...base,
			threadId: "ollama-saved",
			providerKind: "ollama",
			providerId: "local",
			model: "qwen3",
			billing: { ...base.billing, benchmark: { model: "gpt-6.1-sol" } },
			input: 5,
			cached: 0,
			output: 1,
		});
		await insert({
			...base,
			threadId: "ollama-unknown-benchmark",
			providerKind: "ollama",
			providerId: "local",
			model: "qwen3",
			billing: { ...base.billing, benchmark: { model: "qwen3" } },
			input: 5,
		});
		await insert({
			...base,
			threadId: "ollama-mapped",
			providerKind: "ollama",
			providerId: "local",
			model: "qwen3",
			input: 5,
		});
		await insert({
			...base,
			threadId: "ollama-unmapped",
			providerKind: "ollama",
			providerId: "absent",
			model: "qwen3",
			input: 5,
		});
		await insert({
			...base,
			threadId: "ollama-priced",
			providerKind: "ollama",
			providerId: "local",
			model: "qwen3",
			billing: { ...base.billing, benchmark: { model: "gpt-6-luna", rates: { input: 1, cached: 0, output: 5 } } },
			input: 5,
		});
		await insert({ ...base, threadId: "alias", model: "gpt-5.6", input: 5, cached: 0, output: 1 });
		await insert({ ...base, threadId: "long-context", model: "gpt-6.2-sol", input: 400_000, cached: 0, output: 1 });
		await insert({
			...base,
			threadId: "quoted-id",
			providerKind: "ollama",
			providerId: 'we"ird\\id',
			model: "qwen3",
			input: 5,
		});
		// More than one page of candidates.
		await db.run(
			`WITH RECURSIVE turns(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM turns WHERE n<600)
			 INSERT INTO codex_usage(projectId, threadId, turnId, record)
			 SELECT 'repo', 'bulk', 'bulk-' || n, json_set(?, '$.turnId', 'bulk-' || n) FROM turns`,
			[
				JSON.stringify({
					...base,
					threadId: "bulk",
					turnId: "bulk-1",
					model: "gpt-6.1-sol",
					input: 5,
					cached: 0,
					output: 1,
				}),
			],
		);
		const providers = new Map([
			["local", "gpt-6-luna"],
			['we"ird\\id', "gpt-6.1-terra"],
		]);
		expect(comparisonModels()).not.toContain("gpt-5.6");
		const candidates = await store.readBackfillCandidates(providers);
		expect(candidates.map(({ turnId }) => turnId)).toEqual([
			"ollama-saved",
			"ollama-mapped",
			"ollama-unmapped",
			"alias",
			"long-context",
			"quoted-id",
			...Array.from({ length: 600 }, (_, index) => `bulk-${index + 1}`),
		]);
		expect(candidates[0]).not.toHaveProperty("requestUsage");
		await store.backfillPrices(providers);
		const settled = await store.read();
		const byThread = new Map(settled.turns.map((turn) => [turn.threadId, turn]));
		expect(byThread.get("ollama-mapped")?.billing.benchmark).toEqual({
			model: "gpt-6-luna",
			rates: { input: 0.1, cached: 0.01, output: 0.5 },
			backfilled: true,
		});
		expect(byThread.get("ollama-saved")?.billing.benchmark).toMatchObject({
			model: "gpt-6.1-sol",
			backfilled: true,
		});
		expect(byThread.get("ollama-unmapped")?.billing.benchmark).toMatchObject({
			model: "gpt-6.1-terra",
			backfilled: true,
		});
		expect(byThread.get("quoted-id")?.billing.benchmark).toMatchObject({
			model: "gpt-6.1-terra",
			backfilled: true,
		});
		expect(byThread.get("ollama-priced")?.billing.benchmark?.rates).toEqual({ input: 1, cached: 0, output: 5 });
		// Ollama rows never receive an API price.
		expect(byThread.get("ollama-mapped")?.apiUsd).toBeUndefined();
		// Alias models price with catalog rates; aliases stay out of the public comparison list.
		expect(byThread.get("alias")?.apiUsd).toBeCloseTo(0.00004, 12);
		expect(byThread.get("long-context")).toMatchObject({
			apiUsd: expect.any(Number),
			requestPricingIncomplete: true,
		});
		expect(byThread.get("long-context")).not.toHaveProperty("longContext");
		expect(await store.readBackfillCandidates(providers)).toEqual([]);
		await store.backfillPrices(providers);
		expect(await store.read()).toEqual(settled);
	} finally {
		await db.close();
	}
});

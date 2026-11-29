import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { UsageRecovery } from "../codex/usage-rollouts.ts";
import { SqliteDatabase } from "../database/sqlite-database.ts";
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

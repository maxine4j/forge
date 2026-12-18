import { expect, test } from "vitest";

import { PerformanceStore } from "../codex/performance-store.ts";
import { CostStore } from "../cost/cost-store.ts";
import { QuotaStore } from "../cost/quota-store.ts";
import type { UsageTurn } from "../cost/types.ts";
import { SqliteDatabase } from "../database/sqlite-database.ts";
import { ForgeMetrics } from "./forge-metrics.ts";

test("exports provider and phase queue percentiles, activity durations, and issue counts", async () => {
	const scope = { providerId: null, providerKind: "openai", phase: "implementation" } as const;
	const metrics = new ForgeMetrics(
		{ read: async () => ({ since: "2026-12-17T00:00:00.000Z", turns: [] }) },
		{ latestObservations: async () => [], intervals: async () => [] },
		{ readProviderPerformance: async () => [] },
		{ list: async () => [] },
		() => new Date("2026-12-18T00:00:00Z"),
		{
			queue: {
				read: async () => ({
					samples: [
						{ ...scope, waitMs: 8000, retryCause: "manual-retry" },
						{ ...scope, waitMs: 2000, retryCause: null },
					],
					queued: [{ ...scope, count: 3, oldestMs: 12000 }],
				}),
			},
			runtime: {
				read: async () => ({
					activity: [{ ...scope, activity: "approval", seconds: 4 }],
					issues: [{ ...scope, event: "provider-retry", cause: "quota", count: 2 }],
				}),
			},
		},
	);
	const body = await metrics.scrape();
	const labels = 'provider_kind="openai",provider_id="",provider="openai",phase="implementation"';
	expect(body).toContain(`forge_agent_queue_wait_24h_seconds{${labels},quantile="0.5"} 5\n`);
	expect(body).toContain(`forge_agent_queue_wait_24h_seconds{${labels},quantile="0.95"} 7.7\n`);
	expect(body).toContain(`forge_agent_queue_oldest_seconds{${labels}} 12\n`);
	expect(body).toContain(`forge_agent_queue_pending{${labels}} 3\n`);
	expect(body).toContain(`forge_agent_activity_24h_seconds{${labels},activity="approval"} 4\n`);
	expect(body).toContain(`forge_agent_issues_24h{${labels},event="scheduler-retry",cause="manual-retry"} 1\n`);
	expect(body).toContain(`forge_agent_issues_24h{${labels},event="provider-retry",cause="quota"} 2\n`);
});

test("scrapes persisted provider usage, quota and request timings without double counting replay", async () => {
	const database = new SqliteDatabase(":memory:");
	await database.initialize();
	try {
		const costs = new CostStore(database);
		const quotas = new QuotaStore(database, costs);
		const performance = new PerformanceStore(database);
		let now = new Date("2026-12-18T00:00:00Z");
		const start = new Date(now.getTime() - 60_000);
		await costs.initialize(start.toISOString());
		await quotas.initialize();
		await performance.initialize();
		const turn: UsageTurn = {
			threadId: "openai-thread",
			turnId: "turn",
			projectId: "repo",
			phase: "chat",
			startedAt: start.toISOString(),
			completedAt: new Date(start.getTime() + 20_000).toISOString(),
			durationMs: 20_000,
			outcome: "completed",
			billing: {
				localCurrency: "USD",
				monthlyPlanLocal: 100,
				usdToLocal: 1,
				rates: { input: 1, cached: 1, output: 1 },
			},
			input: 100,
			cached: 80,
			output: 25,
		};
		const reset = "2026-12-19T00:00:00.000Z";
		const quota = {
			bucketId: "codex",
			bucket: "Codex",
			minutes: 10080 as const,
			resetsAt: reset,
			observedAt: new Date(start.getTime() - 1000).toISOString(),
			usedPercent: 20,
		};
		await quotas.capture([quota], quota.observedAt);
		await costs.save(turn);
		await costs.save({
			...turn,
			threadId: "local-thread",
			providerKind: "ollama",
			input: undefined,
			output: undefined,
		});
		await costs.saveRequestUsage({
			threadId: "local-thread",
			turnId: turn.turnId,
			sampleId: "local-request",
			inputTokens: 35,
			outputTokens: 15,
		});
		const request = {
			threadId: turn.threadId,
			turnId: turn.turnId,
			sampleId: "request",
			startedAt: start.getTime(),
			firstTokenAt: start.getTime() + 1000,
			completedAt: start.getTime() + 3000,
			outputTokens: 25,
		};
		await performance.save(request);
		await performance.save(request);
		await performance.save({ ...request, sampleId: "no-prefill", firstTokenAt: undefined });
		await quotas.capture([{ ...quota, observedAt: now.toISOString(), usedPercent: 25 }], now.toISOString());

		const metrics = new ForgeMetrics(costs, quotas, performance, { list: async () => [] }, () => now);
		const body = await metrics.scrape();
		expect(body).toContain('forge_openai_weekly_remaining_percent{bucket="codex"} 75\n');
		expect(body).toMatch(
			/forge_provider_api_equivalent_usd_24h\{[^\n]*provider_kind="openai"[^\n]*\} 0\.000125\n/u,
		);
		expect(body).toMatch(/forge_openai_effective_cost_usd_24h [1-9]/u);
		expect(body).toMatch(
			/forge_provider_tokens_24h\{[^\n]*provider_kind="openai"[^\n]*direction="cached_input"\} 80\n/u,
		);
		expect(body).toMatch(/forge_provider_tokens_24h\{[^\n]*provider_kind="ollama"[^\n]*direction="output"\} 15\n/u);
		expect(body).toMatch(/forge_agent_turn_duration_seconds_24h\{[^\n]*provider_kind="openai"[^\n]*\} 20\n/u);
		expect(body).toMatch(/forge_agent_model_first_token_seconds_24h\{[^\n]*\} 1\n/u);
		expect(body).toMatch(/forge_agent_model_request_duration_seconds_24h\{[^\n]*\} 6\n/u);
		expect(body).toMatch(/forge_agent_model_generation_tokens_per_second_24h\{[^\n]*\} 12\.5\n/u);
		expect(body).not.toContain(turn.threadId);
		expect(await metrics.scrape()).toEqual(body);

		now = new Date(now.getTime() + 16 * 60_000);
		expect(await metrics.scrape()).not.toMatch(/^forge_openai_weekly_remaining_percent\{/mu);
		now = new Date("2026-12-20T00:00:00Z");
		expect(await metrics.scrape()).not.toMatch(/^forge_(provider_tokens|agent_model_first_token_seconds)_24h\{/mu);
	} finally {
		await database.close();
	}
});

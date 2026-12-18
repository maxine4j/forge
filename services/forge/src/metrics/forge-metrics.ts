import type { IncomingMessage, ServerResponse } from "node:http";

import { Gauge, Registry } from "@prometheus-io/client";

import type { AgentRuntimeMetricsStore } from "../codex/agent-runtime-metrics.ts";
import type { PerformanceStore } from "../codex/performance-store.ts";
import type { ICostHistory } from "../cost/cost-store.ts";
import { summarizeCosts } from "../cost/cost-summary.ts";
import { summarizeProviderCosts } from "../cost/provider-costs.ts";
import type { QuotaStore } from "../cost/quota-store.ts";
import type { UsageTurn } from "../cost/types.ts";
import { quotaGap } from "../cost/weekly-budget.ts";
import type { IModelProviderStore } from "../model-providers/model-provider-store.ts";
import type { AgentQueueStore } from "../tickets/agent-queue-store.ts";

const dayMs = 86_400_000;
const providerLabels = ["provider_kind", "provider_id", "provider"] as const;
const phaseLabels = [...providerLabels, "phase"] as const;
type ProviderLabels = Record<(typeof providerLabels)[number], string>;
type Operations = {
	queue: Pick<AgentQueueStore, "read">;
	runtime: Pick<AgentRuntimeMetricsStore, "read">;
};

export class ForgeMetrics {
	private readonly registry = new Registry();
	private readonly remaining = this.gauge("openai_weekly_remaining_percent", "Fresh weekly allowance remaining.", [
		"bucket",
	]);
	private readonly resetAt = this.gauge("openai_weekly_reset_timestamp_seconds", "Weekly allowance reset time.", [
		"bucket",
	]);
	private readonly observedAt = this.gauge(
		"openai_weekly_observed_timestamp_seconds",
		"Timestamp of the latest weekly allowance observation.",
		["bucket"],
	);
	private readonly tokens = this.gauge("provider_tokens_24h", "Recorded tokens across turns started in 24 hours.", [
		...providerLabels,
		"direction",
	]);
	private readonly apiUsd = this.gauge(
		"provider_api_equivalent_usd_24h",
		"OpenAI estimated API cost or Ollama OpenAI benchmark in USD across turns started in 24 hours.",
		providerLabels,
	);
	private readonly effectiveUsd = this.gauge(
		"openai_effective_cost_usd_24h",
		"Estimated subscription cost attributed to OpenAI turns started in 24 hours.",
		[],
	);
	private readonly turns = this.gauge("agent_turns_24h", "Recorded terminal outcomes of turns started in 24 hours.", [
		...providerLabels,
		"outcome",
	]);
	private readonly turnSeconds = this.gauge(
		"agent_turn_duration_seconds_24h",
		"Total elapsed duration of timed turns started in 24 hours, including tools and waits.",
		providerLabels,
	);
	private readonly timedTurns = this.gauge(
		"agent_timed_turns_24h",
		"Turns with a recorded duration among turns started in 24 hours.",
		providerLabels,
	);
	private readonly requestSeconds = this.gauge(
		"agent_model_request_duration_seconds_24h",
		"Total measured model request duration for requests completed in 24 hours.",
		providerLabels,
	);
	private readonly prefillSeconds = this.gauge(
		"agent_model_first_token_seconds_24h",
		"Mean client-observed time to first token for valid samples completed in 24 hours.",
		providerLabels,
	);
	private readonly generationSpeed = this.gauge(
		"agent_model_generation_tokens_per_second_24h",
		"Output tokens per measured post-first-token second for requests completed in 24 hours.",
		providerLabels,
	);
	private readonly queueWait = this.gauge(
		"agent_queue_wait_24h_seconds",
		"Observed ticket queue time quantiles for phases that began running in 24 hours.",
		[...phaseLabels, "quantile"],
	);
	private readonly oldestQueued = this.gauge(
		"agent_queue_oldest_seconds",
		"Age of the oldest observed phase still queued.",
		phaseLabels,
	);
	private readonly queued = this.gauge(
		"agent_queue_pending",
		"Observed ticket phases currently queued.",
		phaseLabels,
	);
	private readonly activity = this.gauge(
		"agent_activity_24h_seconds",
		"Elapsed tool or owner wait time in observed activity intervals ending in 24 hours.",
		[...phaseLabels, "activity"],
	);
	private readonly issues = this.gauge(
		"agent_issues_24h",
		"Observed retries, failures and interruptions in 24 hours.",
		[...phaseLabels, "event", "cause"],
	);
	private pending?: Promise<string>;

	constructor(
		private readonly costs: ICostHistory,
		private readonly quotas: Pick<QuotaStore, "latestObservations" | "intervals">,
		private readonly performance: Pick<PerformanceStore, "readProviderPerformance">,
		private readonly providers: Pick<IModelProviderStore, "list">,
		private readonly now: () => Date,
		private readonly operations?: Operations,
	) {}

	async handle(request: IncomingMessage, response: ServerResponse, failed: (error: unknown) => void): Promise<void> {
		if (request.method !== "GET" || request.url !== "/internal/metrics") {
			response.writeHead(404).end();
			return;
		}
		try {
			const body = await this.scrape();
			response
				.writeHead(200, { "content-type": this.registry.contentType, "cache-control": "no-store" })
				.end(body);
		} catch (error) {
			failed(error);
			response.writeHead(503).end();
		}
	}

	scrape(): Promise<string> {
		return (this.pending ??= this.collect().finally(() => {
			this.pending = undefined;
		}));
	}

	private gauge<Label extends string>(name: string, help: string, labelNames: readonly Label[]): Gauge<Label> {
		return new Gauge({ name: `forge_${name}`, help, labelNames: [...labelNames], registers: [this.registry] });
	}

	private async collect(): Promise<string> {
		const now = this.now();
		const from = new Date(now.getTime() - dayMs);
		const window = { from: from.toISOString(), to: now.toISOString() };
		const [{ turns }, observations, intervals, performance, providers, queue, runtime] = await Promise.all([
			this.costs.read(undefined, window),
			this.quotas.latestObservations(),
			this.quotas.intervals(window),
			this.performance.readProviderPerformance(from.getTime(), now.getTime()),
			this.providers.list(true),
			this.operations?.queue.read(from.getTime(), now.getTime()),
			this.operations?.runtime.read(from.getTime(), now.getTime()),
		]);
		const names = new Map(providers.map(({ id, name }) => [id, name]));
		const labels = (kind: string, id?: string | null) => ({
			provider_kind: kind,
			provider_id: id ?? "",
			provider: (id && names.get(id)) || (id ? "Retired provider" : kind),
		});

		this.registry.resetMetrics();
		// An unlabelled gauge resets to zero. Remove it until there is priced attribution.
		this.effectiveUsd.remove();
		for (const observation of observations) {
			const bucket = { bucket: observation.bucketId };
			const observedAt = Date.parse(observation.observedAt);
			const resetAt = Date.parse(observation.resetsAt);
			if (observedAt > now.getTime()) continue;
			this.observedAt.set(bucket, observedAt / 1000);
			if (now.getTime() - observedAt > quotaGap || resetAt <= now.getTime()) continue;
			this.remaining.set(bucket, 100 - observation.usedPercent);
			this.resetAt.set(bucket, resetAt / 1000);
		}
		const groups = new Map<string, UsageTurn[]>();
		for (const turn of turns) {
			const provider = labels(turn.providerKind ?? "openai", turn.providerId);
			const key = JSON.stringify(provider);
			const group = groups.get(key) ?? [];
			group.push(turn);
			groups.set(key, group);
			const tokens = {
				input: turn.input ?? turn.requestUsage?.input,
				cached_input: turn.cached,
				output: turn.output ?? turn.requestUsage?.output,
			};
			for (const [direction, count] of Object.entries(tokens))
				if (count !== undefined) this.tokens.inc({ ...provider, direction }, count);
			if (turn.outcome) this.turns.inc({ ...provider, outcome: turn.outcome });
		}
		for (const group of groups.values()) {
			const turn = group[0]!;
			const provider = labels(turn.providerKind ?? "openai", turn.providerId);
			const { details } = summarizeProviderCosts(group);
			if (details?.apiUsd !== undefined) this.apiUsd.set(provider, details.apiUsd);
			if (details?.timedTurns) {
				this.turnSeconds.set(provider, details.durationMs / 1000);
				this.timedTurns.set(provider, details.timedTurns);
			}
		}
		const { effectiveUsd } = summarizeCosts(turns, intervals);
		if (effectiveUsd !== undefined) this.effectiveUsd.set(effectiveUsd);
		for (const row of performance) {
			const provider = labels(row.providerKind, row.providerId);
			this.requestSeconds.set(provider, row.requestMs / 1000);
			if (row.prefillMs !== null) this.prefillSeconds.set(provider, row.prefillMs / 1000);
			if (row.generatedTokens !== null && row.generationMs !== null)
				this.generationSpeed.set(provider, (row.generatedTokens * 1000) / row.generationMs);
		}
		const dimensions = (row: { providerId: string | null; providerKind: string | null; phase: string }) => ({
			...labels(row.providerKind ?? (row.providerId ? "unknown" : "unassigned"), row.providerId),
			phase: row.phase,
		});
		if (queue) {
			const groups = new Map<string, { labels: ProviderLabels & { phase: string }; waits: number[] }>();
			for (const row of queue.samples) {
				const scope = dimensions(row);
				const key = JSON.stringify(scope);
				const group = groups.get(key) ?? { labels: scope, waits: [] };
				group.waits.push(row.waitMs);
				groups.set(key, group);
				if (row.retryCause) this.issues.inc({ ...scope, event: "scheduler-retry", cause: row.retryCause });
			}
			for (const { labels: scope, waits } of groups.values()) {
				waits.sort((a, b) => a - b);
				for (const quantile of [0.5, 0.95]) {
					const rank = (waits.length - 1) * quantile;
					const lower = Math.floor(rank);
					const low = waits[lower]!;
					const high = waits[Math.ceil(rank)]!;
					const sample = low + (high - low) * (rank - lower);
					this.queueWait.set({ ...scope, quantile: String(quantile) }, sample / 1000);
				}
			}
			for (const row of queue.queued) {
				this.oldestQueued.set(dimensions(row), row.oldestMs / 1000);
				this.queued.set(dimensions(row), row.count);
			}
		}
		for (const row of runtime?.activity ?? [])
			this.activity.set({ ...dimensions(row), activity: row.activity }, row.seconds);
		for (const row of runtime?.issues ?? [])
			this.issues.set({ ...dimensions(row), event: row.event, cause: row.cause }, row.count);
		return this.registry.metrics();
	}
}

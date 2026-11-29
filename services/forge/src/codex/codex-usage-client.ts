import { createLogger } from "@forge/backend-infrastructure/logger";
import { z } from "zod";

import type { AccountNotification } from "../accounts/types.ts";
import { defaultOllamaBenchmark, modelRates, recordRequestPricing } from "../cost/api-pricing.ts";
import type { BillingSnapshot } from "../cost/types.ts";
import type { AccountLimits, TokenCounts, UsageScope, UsageSnapshot, UsageTurn } from "../cost/types.ts";

export interface ICodexUsageConnection {
	initialize(): Promise<void>;
	request(method: string, params: unknown): Promise<unknown>;
	subscribe(listener: AccountNotification): () => void;
}

export interface ICodexUsageTracker {
	track(threadId: string, scope: UsageScope, model?: string): Promise<void>;
	bind?(threadId: string, turnId: string): Promise<void>;
}

export interface ICodexLimits {
	limits(): Promise<AccountLimits | undefined>;
}

const count = z.int().nonnegative();
const timestamp = count.max(253402300799);
const breakdown = z
	.object({ inputTokens: count, cachedInputTokens: count, outputTokens: count })
	.refine((value) => value.cachedInputTokens <= value.inputTokens);
const usage = z.object({
	threadId: z.string(),
	turnId: z.string(),
	tokenUsage: z.object({ total: breakdown, last: breakdown }),
});
const turnEvent = z.object({
	threadId: z.string(),
	turn: z.object({
		id: z.string(),
		status: z.enum(["inProgress", "completed", "interrupted", "failed"]).optional(),
		startedAt: timestamp.nullish(),
		completedAt: timestamp.nullish(),
		durationMs: count.max(253402300799000).nullish(),
	}),
});
const windowSchema = z
	.object({
		usedPercent: z.number().nonnegative(),
		windowDurationMins: count.positive().nullish(),
		resetsAt: timestamp.nullish(),
	})
	.nullish();
const bucketSchema = z.object({
	limitId: z.string().nullish(),
	limitName: z.string().nullish(),
	planType: z.string().nullish(),
	primary: windowSchema,
	secondary: windowSchema,
});
const limitsSchema = z.object({
	rateLimits: bucketSchema,
	rateLimitsByLimitId: z.record(z.string(), bucketSchema).nullish(),
});

interface TrackedTurn {
	data: UsageSnapshot;
	id?: string;
	previousId?: string;
	baseline?: TokenCounts;
}

export interface IUsageDispatchStore {
	saveDispatch(snapshot: UsageSnapshot): Promise<void>;
	clearDispatch(threadId: string, startedAt: string): Promise<void>;
}

export class CodexUsageClient implements ICodexUsageTracker, ICodexLimits {
	private readonly log = createLogger(CodexUsageClient.name);
	private readonly turns = new Map<string, TrackedTurn>();
	private readonly unsubscribe: () => void;
	private writes = Promise.resolve();
	private limitRequest?: Promise<AccountLimits | undefined>;
	private quotaRetryAt = 0;

	constructor(
		private readonly connection: ICodexUsageConnection,
		private readonly save: (turn: UsageTurn) => Promise<void>,
		private readonly now: () => Date,
		private readonly billing: () => Promise<BillingSnapshot>,
		private readonly sample: () => Promise<void>,
		private readonly benchmarkModel?: (providerId?: string) => Promise<string | undefined>,
		private readonly dispatches?: IUsageDispatchStore,
	) {
		this.unsubscribe = connection.subscribe((method, params) => this.notification(method, params));
	}
	async track(threadId: string, scope: UsageScope, model?: string): Promise<void> {
		await this.writes;
		const billing = { ...(await this.billing()) };
		if (scope.providerKind === "ollama") {
			const benchmark = (await this.benchmarkModel?.(scope.providerId)) ?? defaultOllamaBenchmark;
			billing.benchmark = { model: benchmark, rates: modelRates(benchmark) };
		} else {
			billing.rates = modelRates(model);
			await this.sample();
		}
		const previousId = this.turns.get(threadId)?.id;
		const data = { ...scope, threadId, startedAt: this.now().toISOString(), billing, model };
		await this.dispatches?.saveDispatch(data);
		this.turns.set(threadId, { previousId, data });
	}

	async bind(threadId: string, turnId: string): Promise<void> {
		const tracked = this.match(threadId, turnId);
		if (!tracked) return;
		this.persist(tracked.data, turnId);
		await this.writes;
	}

	limits(): Promise<AccountLimits | undefined> {
		return (this.limitRequest ??= this.readLimits().finally(() => {
			this.limitRequest = undefined;
		}));
	}

	async quotaExhausted(): Promise<boolean> {
		const now = this.now().getTime();
		if (now < this.quotaRetryAt) return true;
		const limits = await this.limits();
		const exhausted = limits?.windows.find(
			(window) =>
				window.bucketId === "codex"
				&& window.usedPercent >= 100
				&& (!window.resetsAt || Date.parse(window.resetsAt) > now),
		);
		if (!exhausted) return false;
		// The board scheduler polls frequently. Recheck an exhausted account at most every 30 seconds or at reset.
		this.quotaRetryAt = Math.min(now + 30_000, exhausted.resetsAt ? Date.parse(exhausted.resetsAt) : Infinity);
		return true;
	}

	private async readLimits(): Promise<AccountLimits | undefined> {
		try {
			await this.connection.initialize();
			const result = limitsSchema.parse(await this.connection.request("account/rateLimits/read", null));
			const buckets = Object.entries(result.rateLimitsByLimitId ?? {});
			if (!buckets.length) buckets.push([result.rateLimits.limitId ?? "codex", result.rateLimits]);
			const plan = result.rateLimits.planType ?? buckets.find(([key]) => key === "codex")?.[1].planType;
			return {
				...(plan ? { plan } : {}),
				windows: buckets.flatMap(([key, bucket]) =>
					[bucket.primary, bucket.secondary].flatMap((window) =>
						window
							? [
									{
										bucketId: key,
										bucket: bucket.limitName ?? bucket.limitId ?? key,
										usedPercent: window.usedPercent,
										...(window.windowDurationMins ? { minutes: window.windowDurationMins } : {}),
										...(window.resetsAt == null
											? {}
											: { resetsAt: new Date(window.resetsAt * 1000).toISOString() }),
									},
								]
							: [],
					),
				),
			};
		} catch {
			return undefined;
		}
	}

	async close(): Promise<void> {
		this.unsubscribe();
		await this.writes;
	}

	private notification(method: string, params: unknown): void {
		switch (method) {
			case "thread/tokenUsage/updated": {
				const event = usage.safeParse(params);
				if (event.success) this.recordTokens(event.data);
				break;
			}
			case "turn/started":
			case "turn/completed": {
				const event = turnEvent.safeParse(params);
				if (!event.success) return;
				const { threadId, turn } = event.data;
				const tracked = this.match(threadId, turn.id);
				if (!tracked) return;
				if (method === "turn/completed") {
					if (turn.status && turn.status !== "inProgress") tracked.data.outcome = turn.status;
					if (turn.completedAt != null)
						tracked.data.completedAt = new Date(turn.completedAt * 1000).toISOString();
					tracked.data.durationMs =
						turn.durationMs
						?? (turn.startedAt != null && turn.completedAt != null
							? Math.max(0, turn.completedAt - turn.startedAt) * 1000
							: undefined);
					this.persist(tracked.data, turn.id);
					if (tracked.data.providerKind !== "ollama") this.writes = this.writes.then(() => this.sample());
				} else this.persist(tracked.data, turn.id);
				break;
			}
			case "model/rerouted": {
				const event = z.object({ threadId: z.string(), turnId: z.string() }).safeParse(params);
				if (!event.success) return;
				const tracked = this.match(event.data.threadId, event.data.turnId);
				if (tracked?.data.model) {
					delete tracked.data.model;
					tracked.data.pricingUnavailable = true;
					this.persist(tracked.data, event.data.turnId);
				}
				break;
			}
		}
	}

	private match(threadId: string, turnId: string): TrackedTurn | undefined {
		const tracked = this.turns.get(threadId);
		if (!tracked || tracked.previousId === turnId || (tracked.id && tracked.id !== turnId)) return undefined;
		tracked.id = turnId;
		return tracked;
	}

	private recordTokens({ threadId, turnId, tokenUsage: { total, last } }: z.infer<typeof usage>): void {
		const tracked = this.match(threadId, turnId);
		if (!tracked) return;
		if (!tracked.baseline) {
			if (
				last.inputTokens > total.inputTokens
				|| last.cachedInputTokens > total.cachedInputTokens
				|| last.outputTokens > total.outputTokens
			)
				return;
			tracked.baseline = {
				input: total.inputTokens - last.inputTokens,
				cached: total.cachedInputTokens - last.cachedInputTokens,
				output: total.outputTokens - last.outputTokens,
			};
		}
		const input = total.inputTokens - tracked.baseline.input;
		const cached = total.cachedInputTokens - tracked.baseline.cached;
		const output = total.outputTokens - tracked.baseline.output;
		const data = tracked.data;
		if (input < (data.input ?? 0) || cached < (data.cached ?? 0) || output < (data.output ?? 0) || cached > input)
			return;
		if (data.input === input && data.cached === cached && data.output === output) return;
		recordRequestPricing(
			data,
			{
				input: input - (data.input ?? 0),
				cached: cached - (data.cached ?? 0),
				output: output - (data.output ?? 0),
			},
			{ input: last.inputTokens, cached: last.cachedInputTokens, output: last.outputTokens },
		);
		Object.assign(data, { input, cached, output });
		this.persist(data, turnId);
	}

	private persist(data: UsageSnapshot, turnId: string): void {
		const snapshot = structuredClone({ ...data, turnId });
		this.writes = this.writes
			.then(async () => {
				await this.save(snapshot);
				await this.dispatches?.clearDispatch(snapshot.threadId, snapshot.startedAt);
			})
			.catch((err: unknown) => {
				this.log.error({ err }, "Could not persist Codex usage");
			});
	}
}

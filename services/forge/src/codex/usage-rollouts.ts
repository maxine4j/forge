import { join } from "node:path";

import type * as files from "@forge/backend-infrastructure/file";
import { z } from "zod";

import { hasLongContextPricing, recordRequestPricing } from "../cost/api-pricing.ts";
import type { TokenCounts, UsageSnapshot, UsageTurn } from "../cost/types.ts";

const count = z.int().nonnegative();
const date = z.iso.datetime({ offset: true }).transform((value) => new Date(value).toISOString());
const counts = z
	.object({ input_tokens: count, cached_input_tokens: count, output_tokens: count })
	.refine((value) => value.cached_input_tokens <= value.input_tokens)
	.transform((value): TokenCounts => ({
		input: value.input_tokens,
		cached: value.cached_input_tokens,
		output: value.output_tokens,
	}));
const start = z.object({ type: z.literal("task_started"), turn_id: z.string() });
const end = z.object({
	type: z.enum(["task_complete", "turn_aborted"]),
	turn_id: z.string(),
	duration_ms: count.nullish(),
});
const counters = z.object({
	type: z.literal("token_count"),
	info: z.object({ total_token_usage: counts, last_token_usage: counts }),
});
const event = z.object({ type: z.literal("event_msg"), timestamp: date, payload: z.union([start, end, counters]) });
const context = z.object({
	type: z.literal("turn_context"),
	payload: z.object({ turn_id: z.string(), model: z.string() }),
});

interface RolloutTurn {
	id: string;
	startedAt: string;
	completedAt?: string;
	durationMs?: number;
	outcome?: "completed" | "interrupted";
	model?: string;
	previousTotal?: TokenCounts;
	samples: { total: TokenCounts; last: TokenCounts }[];
}

export interface IUsageRollouts {
	list(): Promise<{ threadId: string; path: string }[]>;
	lines(path: string): AsyncIterable<string>;
}

interface IRolloutFiles {
	readdir: typeof files.readdir;
	readLines: typeof files.readLines;
	isFileError: typeof files.isFileError;
}

export class UsageRollouts implements IUsageRollouts {
	constructor(
		private readonly home: string,
		private readonly files: IRolloutFiles,
	) {}

	async list(): Promise<{ threadId: string; path: string }[]> {
		const result: { threadId: string; path: string }[] = [];
		for (const directory of ["sessions", "archived_sessions"]) {
			try {
				for (const entry of await this.files.readdir(join(this.home, directory), {
					recursive: true,
					withFileTypes: true,
				})) {
					const id = /-([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/iu.exec(entry.name)?.[1];
					if (id && entry.isFile()) result.push({ threadId: id, path: join(entry.parentPath, entry.name) });
				}
			} catch (error) {
				if (!this.files.isFileError(error, "ENOENT")) throw error;
			}
		}
		return result;
	}

	async *lines(path: string): AsyncIterable<string> {
		try {
			yield* this.files.readLines(path);
		} catch (error) {
			if (!this.files.isFileError(error, "ENOENT")) throw error;
		}
	}
}

export interface IUsageRecoveryStore {
	read(): Promise<{ turns: UsageTurn[] }>;
	readDispatches(): Promise<UsageSnapshot[]>;
	save(turn: UsageTurn): Promise<void>;
	clearDispatch(threadId: string, startedAt: string): Promise<void>;
}

const subtract = (total: TokenCounts, before: TokenCounts): TokenCounts => ({
	input: total.input - before.input,
	cached: total.cached - before.cached,
	output: total.output - before.output,
});
const valid = ({ input, cached, output }: TokenCounts): boolean =>
	input >= 0 && cached >= 0 && cached <= input && output >= 0;
const empty = ({ input, cached, output }: TokenCounts): boolean => !input && !cached && !output;

export class UsageRecovery {
	constructor(
		private readonly rollouts: IUsageRollouts,
		private readonly store: IUsageRecoveryStore,
	) {}

	async recover(): Promise<void> {
		const [{ turns }, dispatches] = await Promise.all([this.store.read(), this.store.readDispatches()]);
		const byThread = new Map<string, UsageTurn[]>();
		for (const turn of turns) {
			if (
				turn.outcome
				&& (turn.model || turn.pricingUnavailable || turn.billing.rates)
				&& turn.durationMs !== undefined
				&& turn.input !== undefined
				&& (!hasLongContextPricing(turn.providerKind === "ollama" ? turn.billing.benchmark?.model : turn.model)
					|| turn.longContext)
			)
				continue;
			const group = byThread.get(turn.threadId) ?? [];
			group.push(turn);
			byThread.set(turn.threadId, group);
		}
		const pending = new Map(dispatches.map((dispatch) => [dispatch.threadId, dispatch]));
		if (!byThread.size && !pending.size) return;
		const files = await this.rollouts.list();
		const fileCounts = new Map<string, number>();
		for (const { threadId } of files) fileCounts.set(threadId, (fileCounts.get(threadId) ?? 0) + 1);
		for (const { threadId, path } of files) {
			const existing = byThread.get(threadId) ?? [];
			const dispatch = pending.get(threadId);
			if ((!existing.length && !dispatch) || fileCounts.get(threadId) !== 1) continue;
			const metadata = await this.read(path);
			for (const turn of existing) {
				const evidence = metadata.get(turn.turnId);
				if (evidence) await this.reconcile(turn, evidence);
			}
			if (!dispatch) continue;
			const sentAt = Date.parse(dispatch.startedAt);
			const matches = [...metadata.values()].filter((turn) => {
				const lag = Date.parse(turn.startedAt) - sentAt;
				return lag >= 0 && lag <= 300_000 && (!dispatch.model || turn.model === dispatch.model);
			});
			const match = matches.length === 1 ? matches.at(0) : undefined;
			if (!match) continue;
			if (!turns.some((turn) => turn.threadId === threadId && turn.turnId === match.id))
				await this.reconcile({ ...dispatch, turnId: match.id }, match, true);
			await this.store.clearDispatch(threadId, dispatch.startedAt);
		}
	}

	private async read(path: string): Promise<Map<string, RolloutTurn>> {
		const turns = new Map<string, RolloutTurn>();
		let active: RolloutTurn | undefined;
		let previous: TokenCounts | undefined;
		for await (const line of this.rollouts.lines(path)) {
			let raw: unknown;
			try {
				raw = JSON.parse(line);
			} catch {
				continue;
			}
			const entry = event.safeParse(raw);
			if (!entry.success) {
				const model = context.safeParse(raw);
				if (model.success && active?.id === model.data.payload.turn_id) active.model = model.data.payload.model;
				continue;
			}
			const { payload, timestamp } = entry.data;
			if (payload.type === "task_started") {
				active = { id: payload.turn_id, startedAt: timestamp, previousTotal: previous, samples: [] };
				turns.set(active.id, active);
			} else if (payload.type === "token_count") {
				const { total_token_usage: total, last_token_usage: last } = payload.info;
				if (active && (!previous || !empty(subtract(total, previous)))) active.samples.push({ total, last });
				previous = total;
			} else {
				const turn = turns.get(payload.turn_id);
				if (turn) {
					turn.completedAt = timestamp;
					turn.durationMs =
						payload.duration_ms ?? Math.max(0, Date.parse(timestamp) - Date.parse(turn.startedAt));
					turn.outcome = payload.type === "task_complete" ? "completed" : "interrupted";
				}
				if (active?.id === payload.turn_id) active = undefined;
			}
		}
		return turns;
	}

	private async reconcile(turn: UsageTurn, evidence: RolloutTurn, unbound = false): Promise<void> {
		const patch: UsageTurn = {
			...turn,
			model: turn.model ?? (turn.pricingUnavailable ? undefined : evidence.model),
			durationMs: turn.durationMs ?? evidence.durationMs,
			completedAt: turn.completedAt ?? evidence.completedAt,
			outcome: turn.outcome ?? evidence.outcome,
		};
		const first = evidence.samples.at(0);
		const last = evidence.samples.at(-1);
		if (first && last) {
			const fallback = subtract(first.total, first.last);
			const baseline =
				evidence.previousTotal && valid(subtract(fallback, evidence.previousTotal))
					? evidence.previousTotal
					: fallback;
			const total = subtract(last.total, baseline);
			if (
				valid(baseline)
				&& valid(total)
				&& total.input >= (turn.input ?? 0)
				&& total.cached >= (turn.cached ?? 0)
				&& total.output >= (turn.output ?? 0)
			) {
				let previous = baseline;
				const samplePricing: UsageSnapshot = { ...patch, longContext: undefined };
				for (const sample of evidence.samples) {
					const delta = subtract(sample.total, previous);
					if (!valid(delta)) break;
					recordRequestPricing(samplePricing, delta, sample.last);
					previous = sample.total;
				}
				if (empty(subtract(last.total, previous))) {
					Object.assign(patch, total, {
						longContext: samplePricing.longContext ?? turn.longContext,
						requestPricingIncomplete: samplePricing.requestPricingIncomplete,
					});
				}
			}
		}
		if (unbound || JSON.stringify(patch) !== JSON.stringify(turn)) await this.store.save(patch);
	}
}

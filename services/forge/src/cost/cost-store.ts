import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";
import type { SqlValue } from "../database/types.ts";
import {
	apiCostUsd,
	defaultOllamaBenchmark,
	hasLongContextPricing,
	longContextThreshold,
	longContextModels,
	modelRates,
	pricingModels,
} from "./api-pricing.ts";
import type { CostWindow, UsageSnapshot, UsageTurn } from "./types.ts";

const tokenRates = z.object({
	input: z.number().nonnegative(),
	cached: z.number().nonnegative(),
	output: z.number().nonnegative(),
});
const recordSchema = z
	.object({
		projectId: z.string(),
		providerId: z.string().optional(),
		providerKind: z.enum(["openai", "ollama"]).optional(),
		threadId: z.string(),
		turnId: z.string(),
		startedAt: z.iso.datetime(),
		completedAt: z.iso
			.datetime()
			.nullish()
			.transform((value) => value ?? undefined),
		outcome: z
			.enum(["completed", "failed", "interrupted"])
			.nullish()
			.transform((value) => value ?? undefined),
		longContext: tokenRates.nullish().transform((value) => value ?? undefined),
		requestPricingIncomplete: z.boolean().optional(),
		durationMs: z
			.int()
			.nonnegative()
			.nullish()
			.transform((value) => value ?? undefined),
		billing: z.object({
			localCurrency: z.string(),
			monthlyPlanLocal: z.number().nonnegative(),
			usdToLocal: z.number().positive().optional(),
			usdToAud: z.number().positive().optional(),
			rateDate: z.iso.date().optional(),
			fetchedAt: z.iso.datetime().optional(),
			rates: tokenRates.optional(),
			ratesBackfilled: z.boolean().optional(),
			benchmark: z
				.object({ model: z.string(), rates: tokenRates.optional(), backfilled: z.boolean().optional() })
				.optional(),
		}),
		pricingUnavailable: z.boolean().optional(),
		apiUsd: z
			.number()
			.nonnegative()
			.nullish()
			.transform((value) => value ?? undefined),
		model: z
			.string()
			.nullish()
			.transform((value) => value ?? undefined),
		input: z
			.int()
			.nonnegative()
			.nullish()
			.transform((value) => value ?? undefined),
		cached: z
			.int()
			.nonnegative()
			.nullish()
			.transform((value) => value ?? undefined),
		output: z
			.int()
			.nonnegative()
			.nullish()
			.transform((value) => value ?? undefined),
	})
	.and(
		z.discriminatedUnion("phase", [
			z.object({ phase: z.literal("chat"), ticketId: z.undefined().optional() }),
			z.object({
				phase: z.enum(["planning", "implementation", "review", "rebase", "code-review"]),
				ticketId: z.string(),
			}),
		]),
	);

export interface ICostHistory {
	read(ticketId?: string, window?: CostWindow): Promise<{ since: string; turns: UsageTurn[] }>;
}

export interface ICostStore extends ICostHistory {
	save(turn: UsageTurn): Promise<void>;
	readRecoveryCandidates(): Promise<UsageTurn[]>;
	readBackfillCandidates(providers: ReadonlyMap<string, string>): Promise<UsageTurn[]>;
	hasTurn(threadId: string, turnId: string): Promise<boolean>;
}

export class CostStore implements ICostStore {
	constructor(private readonly database: IDatabase) {}

	async initialize(since: string): Promise<void> {
		await this.database.transaction([
			{
				sql: "CREATE TABLE IF NOT EXISTS cost_tracking (id INTEGER PRIMARY KEY CHECK (id = 1), since TEXT NOT NULL)",
			},
			{ sql: "INSERT OR IGNORE INTO cost_tracking(id, since) VALUES (1, ?)", parameters: [since] },
			{
				sql: "CREATE TABLE IF NOT EXISTS codex_usage (projectId TEXT NOT NULL, threadId TEXT NOT NULL, turnId TEXT NOT NULL, ticketId TEXT, record TEXT NOT NULL, PRIMARY KEY(threadId, turnId))",
			},
			{ sql: "CREATE INDEX IF NOT EXISTS codex_usage_ticket ON codex_usage(ticketId)" },
			{ sql: "CREATE INDEX IF NOT EXISTS codex_usage_started ON codex_usage(julianday(record->>'$.startedAt'))" },
			{
				sql: "CREATE TABLE IF NOT EXISTS cost_dispatches (threadId TEXT PRIMARY KEY, startedAt TEXT NOT NULL, record TEXT NOT NULL)",
			},
			{
				sql: `CREATE TABLE IF NOT EXISTS cost_request_usage (
				threadId TEXT NOT NULL, turnId TEXT NOT NULL, sampleId TEXT NOT NULL,
				input INTEGER NOT NULL, output INTEGER NOT NULL, PRIMARY KEY(threadId, turnId, sampleId))`,
			},
		]);
	}

	async saveRequestUsage(sample: {
		threadId: string;
		turnId: string;
		sampleId: string;
		inputTokens: number;
		outputTokens?: number;
	}): Promise<void> {
		if (sample.outputTokens === undefined) return;
		await this.database.run("INSERT OR IGNORE INTO cost_request_usage VALUES(?,?,?,?,?)", [
			sample.threadId,
			sample.turnId,
			sample.sampleId,
			sample.inputTokens,
			sample.outputTokens,
		]);
	}

	async saveDispatch(snapshot: UsageSnapshot): Promise<void> {
		await this.database.run("INSERT OR REPLACE INTO cost_dispatches VALUES(?,?,?)", [
			snapshot.threadId,
			snapshot.startedAt,
			JSON.stringify(recordSchema.parse({ ...snapshot, turnId: "" })),
		]);
	}

	async clearDispatch(threadId: string, startedAt: string): Promise<void> {
		await this.database.run("DELETE FROM cost_dispatches WHERE threadId=? AND startedAt=?", [threadId, startedAt]);
	}

	async readDispatches(): Promise<UsageSnapshot[]> {
		const dispatches: UsageSnapshot[] = [];
		for (let offset = 0; ; offset += 500) {
			const rows = await this.database.all(
				"SELECT record FROM cost_dispatches ORDER BY threadId LIMIT 500 OFFSET ?",
				[offset],
			);
			for (const row of rows)
				dispatches.push(recordSchema.parse(JSON.parse(z.object({ record: z.string() }).parse(row).record)));
			if (rows.length < 500) return dispatches;
		}
	}

	/**
	 * Selects turns that still need rollout recovery in row-ID order, without request-counter summaries.
	 * This mirrors the decoder's completeness rule: absent and JSON null fields are equivalent, and zero
	 * values count as present.
	 */
	async readRecoveryCandidates(): Promise<UsageTurn[]> {
		const effectiveModel = `CASE WHEN COALESCE(record->>'$.providerKind', '') = 'ollama'
			THEN record->>'$.billing.benchmark.model' ELSE record->>'$.model' END`;
		const present = (path: string) => `json_extract(record, '${path}') IS NOT NULL`;
		const complete = `(${present("$.outcome")}
			AND (COALESCE(record->>'$.model', '') <> ''
				OR COALESCE(json_extract(record, '$.pricingUnavailable'), 0) = 1
				OR ${present("$.billing.rates")})
			AND ${present("$.durationMs")}
			AND ${present("$.input")}
			AND (COALESCE(${effectiveModel}, '') NOT IN (${longContextModels.map(() => "?").join(",")})
				OR ${present("$.longContext")}))`;
		return this.readCandidates(`NOT ${complete}`, [...longContextModels]);
	}

	/**
	 * Selects turns whose startup price backfill can still change something, in row-ID order and without
	 * request-counter summaries. Ollama rows need missing benchmark rates and a catalog-resolved comparison
	 * model; other rows need an absent price, available pricing, and either catalog rates that can fill missing
	 * rates or saved rates that can price present counters with cached input no larger than total input.
	 */
	async readBackfillCandidates(providers: ReadonlyMap<string, string>): Promise<UsageTurn[]> {
		const catalog = pricingModels()
			.map(() => "?")
			.join(",");
		// Provider IDs arrive as data, so quote the JSON path member and escape its delimiters.
		const mappedModel = `json_extract(?, '$."' || replace(replace(COALESCE(record->>'$.providerId', ''),
			'\\', '\\\\'), '"', '\\"') || '"')`;
		const ollama = `COALESCE(record->>'$.providerKind', '') = 'ollama'`;
		const priced = `json_extract(record, '$.input') IS NOT NULL AND json_extract(record, '$.cached') IS NOT NULL
			AND json_extract(record, '$.output') IS NOT NULL AND json_extract(record, '$.cached')
			<= json_extract(record, '$.input')`;
		return this.readCandidates(
			`(${ollama} AND json_extract(record, '$.billing.benchmark.rates') IS NULL
				AND COALESCE(record->>'$.billing.benchmark.model', ${mappedModel}, ?) IN (${catalog}))
			 OR (NOT ${ollama} AND json_extract(record, '$.apiUsd') IS NULL
				AND COALESCE(json_extract(record, '$.pricingUnavailable'), 0) = 0
				AND ((json_extract(record, '$.billing.rates') IS NULL
					AND COALESCE(record->>'$.model', '') IN (${catalog}))
					OR (json_extract(record, '$.billing.rates') IS NOT NULL AND ${priced})))`,
			[
				JSON.stringify(Object.fromEntries(providers)),
				defaultOllamaBenchmark,
				...pricingModels(),
				...pricingModels(),
			],
		);
	}

	/** Decodes candidate rows a page at a time in row-ID order. */
	private async readCandidates(where: string, parameters: readonly SqlValue[]): Promise<UsageTurn[]> {
		const turns: UsageTurn[] = [];
		for (let offset = 0; ; offset += 500) {
			const rows = await this.database.all(
				`SELECT record FROM codex_usage WHERE ${where} ORDER BY rowid LIMIT 500 OFFSET ?`,
				[...parameters, offset],
			);
			for (const row of rows)
				turns.push(recordSchema.parse(JSON.parse(z.object({ record: z.string() }).parse(row).record)));
			if (rows.length < 500) return turns;
		}
	}

	async hasTurn(threadId: string, turnId: string): Promise<boolean> {
		const rows = await this.database.all("SELECT 1 FROM codex_usage WHERE threadId=? AND turnId=? LIMIT 1", [
			threadId,
			turnId,
		]);
		return rows.length > 0;
	}

	async read(ticketId?: string, window?: CostWindow): Promise<{ since: string; turns: UsageTurn[] }> {
		const metadata = await this.database.all("SELECT since FROM cost_tracking WHERE id=1");
		const { since } = z.object({ since: z.iso.datetime() }).parse(metadata.at(0));
		const turns: UsageTurn[] = [];
		const conditions = [
			...(ticketId ? ["ticketId=?"] : []),
			...(window ? ["julianday(record->>'$.startedAt') BETWEEN julianday(?) AND julianday(?)"] : []),
		];
		const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
		const parameters = [...(ticketId ? [ticketId] : []), ...(window ? [window.from, window.to] : [])];
		for (let offset = 0; ; offset += 500) {
			const rows = await this.database.all(
				`SELECT record, CASE WHEN codex_usage.record->>'$.input' IS NULL
					OR codex_usage.record->>'$.cached' IS NULL OR codex_usage.record->>'$.output' IS NULL THEN (
					SELECT CASE WHEN count(*)>0 THEN json_object('requests',count(*),'input',sum(input),'output',sum(output)) END
					FROM cost_request_usage r WHERE r.threadId=codex_usage.threadId AND r.turnId=codex_usage.turnId
					) END AS requestUsage FROM codex_usage ${where} ORDER BY rowid LIMIT 500 OFFSET ?`,
				[...parameters, offset],
			);
			for (const row of rows) {
				const { record, requestUsage } = z
					.object({ record: z.string(), requestUsage: z.string().nullable() })
					.parse(row);
				const turn: UsageTurn = recordSchema.parse(JSON.parse(record));
				if (requestUsage)
					turn.requestUsage = tokenRates
						.omit({ cached: true })
						.extend({ requests: z.int().positive() })
						.parse(JSON.parse(requestUsage));
				turns.push(turn);
			}
			if (rows.length < 500) return { since, turns };
		}
	}

	async save(turn: UsageTurn): Promise<void> {
		const record = recordSchema.parse(turn);
		record.apiUsd = this.estimate(record);
		await this.database.run(
			// Keep dispatch metadata immutable even when writers overlap or settings change.
			`INSERT INTO codex_usage(projectId, threadId, turnId, ticketId, record) VALUES(?, ?, ?, ?, ?)
    ON CONFLICT(threadId, turnId) DO UPDATE SET record=json_set(codex_usage.record,
     '$.input', COALESCE(excluded.record->>'$.input', codex_usage.record->>'$.input'),
     '$.cached', COALESCE(excluded.record->>'$.cached', codex_usage.record->>'$.cached'),
     '$.output', COALESCE(excluded.record->>'$.output', codex_usage.record->>'$.output'),
     '$.durationMs', COALESCE(json_extract(excluded.record, '$.durationMs'), json_extract(codex_usage.record, '$.durationMs')),
     '$.completedAt', COALESCE(excluded.record->>'$.completedAt', codex_usage.record->>'$.completedAt'),
     '$.outcome', COALESCE(excluded.record->>'$.outcome', codex_usage.record->>'$.outcome'),
     '$.model', COALESCE(codex_usage.record->>'$.model', excluded.record->>'$.model'),
     '$.longContext', COALESCE(excluded.record->'$.longContext', codex_usage.record->'$.longContext'),
     '$.requestPricingIncomplete', json(CASE WHEN excluded.record->>'$.requestPricingIncomplete'
       OR codex_usage.record->>'$.requestPricingIncomplete' THEN 'true' ELSE 'false' END),
     '$.pricingUnavailable', json(CASE WHEN json_extract(excluded.record, '$.pricingUnavailable') OR json_extract(codex_usage.record, '$.pricingUnavailable') THEN 'true' ELSE 'false' END),
     '$.apiUsd', CASE WHEN json_extract(codex_usage.record, '$.billing.rates') IS NULL
       OR json_extract(codex_usage.record, '$.providerKind') = 'ollama'
       OR json_extract(excluded.record, '$.pricingUnavailable')
       OR json_extract(codex_usage.record, '$.pricingUnavailable') THEN NULL
       WHEN excluded.record->>'$.input' IS NULL THEN codex_usage.record->>'$.apiUsd'
      ELSE ((excluded.record->>'$.input' - excluded.record->>'$.cached'
         + COALESCE(excluded.record->>'$.longContext.input', codex_usage.record->>'$.longContext.input', 0)
         - COALESCE(excluded.record->>'$.longContext.cached', codex_usage.record->>'$.longContext.cached', 0)) * (codex_usage.record->>'$.billing.rates.input')
       + (excluded.record->>'$.cached' + COALESCE(excluded.record->>'$.longContext.cached', codex_usage.record->>'$.longContext.cached', 0)) * (codex_usage.record->>'$.billing.rates.cached')
       + (excluded.record->>'$.output' + COALESCE(excluded.record->>'$.longContext.output', codex_usage.record->>'$.longContext.output', 0) / 2.0) * (codex_usage.record->>'$.billing.rates.output')) / 1000000.0 END)
    WHERE projectId=excluded.projectId
     AND (excluded.record->>'$.input' IS NULL OR (
      excluded.record->>'$.input' >= COALESCE(codex_usage.record->>'$.input',0)
      AND excluded.record->>'$.cached' >= COALESCE(codex_usage.record->>'$.cached',0)
      AND excluded.record->>'$.output' >= COALESCE(codex_usage.record->>'$.output',0)))`,
			[record.projectId, record.threadId, record.turnId, record.ticketId ?? null, JSON.stringify(record)],
		);
	}

	/**
	 * Fills absent snapshots before collection starts. The whole candidate set is read before any update is
	 * written, so backfill writes cannot shift later pages out of the result. Existing prices and exchange
	 * rates are retained.
	 */
	async backfillPrices(providers: ReadonlyMap<string, string>): Promise<void> {
		for (const turn of await this.readBackfillCandidates(providers)) {
			if (turn.providerKind === "ollama") {
				if (turn.billing.benchmark?.rates) continue;
				const model =
					turn.billing.benchmark?.model ?? providers.get(turn.providerId ?? "") ?? defaultOllamaBenchmark;
				const rates = modelRates(model);
				if (!rates) continue;
				turn.billing.benchmark = { model, rates, backfilled: true };
			} else {
				if (turn.pricingUnavailable || turn.apiUsd !== undefined) continue;
				const hadRates = turn.billing.rates !== undefined;
				const rates = turn.billing.rates ?? modelRates(turn.model);
				if (!rates) continue;
				if (!turn.billing.rates) {
					turn.billing.rates = rates;
					turn.billing.ratesBackfilled = true;
					if (
						hasLongContextPricing(turn.model)
						&& (turn.input ?? 0) > longContextThreshold
						&& !turn.longContext
					)
						turn.requestPricingIncomplete = true;
				}
				turn.apiUsd = this.estimate(turn);
				if (hadRates && turn.apiUsd === undefined) continue;
			}
			await this.database.run(
				"UPDATE codex_usage SET record=json_patch(record,?) WHERE threadId=? AND turnId=?",
				[
					JSON.stringify({
						billing: turn.billing,
						apiUsd: turn.apiUsd,
						requestPricingIncomplete: turn.requestPricingIncomplete,
					}),
					turn.threadId,
					turn.turnId,
				],
			);
		}
	}

	private estimate(turn: UsageTurn): number | undefined {
		const { input, cached, output } = turn;
		if (
			turn.providerKind === "ollama"
			|| turn.pricingUnavailable
			|| input === undefined
			|| cached === undefined
			|| output === undefined
			|| cached > input
		)
			return undefined;
		return apiCostUsd(turn.billing.rates, { input, cached, output }, turn.longContext);
	}
}

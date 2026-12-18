import { weeklyObservationSchema, type WeeklyObservation } from "@forge/contracts";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";
import type { ICostHistory } from "./cost-store.ts";
import { allocateQuota, turnKey, type QuotaSample, type QuotaInterval } from "./quota-attribution.ts";
import type { CostWindow, UsageTurn } from "./types.ts";
import { sameQuotaCycle } from "./weekly-budget.ts";

const storedSample = z.object({
	observedAt: z.iso.datetime(),
	observations: z.array(weeklyObservationSchema).optional(),
	weekly: weeklyObservationSchema.optional(),
});

export interface IQuotaStore {
	save(observation: WeeklyObservation): Promise<void>;
	read(since: string): Promise<{ observations: WeeklyObservation[]; completions: string[] }>;
	capture?(observations: WeeklyObservation[], observedAt: string, selectable?: boolean): Promise<void>;
	intervals?(window?: CostWindow): Promise<QuotaInterval[]>;
}
export class QuotaStore implements IQuotaStore {
	private pending: Promise<unknown> = Promise.resolve();
	constructor(
		private readonly database: IDatabase,
		private readonly costs?: ICostHistory,
	) {}
	async initialize(): Promise<void> {
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS quota_baselines (bucketId TEXT PRIMARY KEY, observedAt TEXT NOT NULL, record TEXT NOT NULL)",
		);
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS quota_samples (observedAt TEXT PRIMARY KEY, record TEXT NOT NULL, allocation TEXT)",
		);
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS quota_observations (bucketId TEXT NOT NULL, observedAt TEXT NOT NULL, record TEXT NOT NULL, PRIMARY KEY(bucketId,observedAt))",
		);
	}

	/** Rebuild observation intervals from retained observations and independently timed turns. */
	async repairResetJitter(): Promise<void> {
		const version = "cost-quota-replay-v1";
		await this.database.run("CREATE TABLE IF NOT EXISTS forge_migrations (version TEXT PRIMARY KEY)");
		if ((await this.database.all("SELECT version FROM forge_migrations WHERE version=?", [version])).length) return;
		const allocated = new Set((await this.intervals()).flatMap((interval) => interval.allocations.map(turnKey)));
		const turns = (await this.costs?.read())?.turns.filter((turn) => turn.providerKind !== "ollama") ?? [];
		const baseline = new Map<string, WeeklyObservation>();
		let previous: z.infer<typeof storedSample> | undefined;
		let cursor = "";
		while (true) {
			const rows = z
				.array(z.object({ observedAt: z.string(), record: z.string(), allocation: z.string().nullable() }))
				.parse(
					await this.database.all(
						"SELECT observedAt, record, allocation FROM quota_samples WHERE observedAt>? ORDER BY observedAt LIMIT 80",
						[cursor],
					),
				);
			const updates = [];
			for (const row of rows) {
				cursor = row.observedAt;
				const sample = storedSample.parse(JSON.parse(row.record));
				const existing = JSON.parse(row.allocation ?? "[]") as QuotaInterval[];
				for (const observation of sample.observations ?? (sample.weekly ? [sample.weekly] : [])) {
					const prior = baseline.get(observation.bucketId);
					baseline.set(observation.bucketId, observation);
					if (!prior || !sameQuotaCycle(prior, observation)) continue;
					const interval = existing.find(
						(candidate) =>
							candidate.bucketId === observation.bucketId && candidate.start === prior.observedAt,
					);
					if (!interval || interval.allocations.length) continue;
					if (prior.resetsAt !== observation.resetsAt) {
						interval.consumption = Math.max(0, observation.usedPercent - prior.usedPercent);
						interval.unallocated = interval.consumption;
					}
					if (
						interval.consumption <= 0
						|| previous?.observedAt !== prior.observedAt
						|| previous.weekly?.bucketId !== observation.bucketId
						|| sample.weekly?.bucketId !== observation.bucketId
					)
						continue;
					const candidates = this.turnsInInterval(turns, interval);
					if (!candidates.length || candidates.some((turn) => allocated.has(turnKey(turn)))) continue;
					const recovered = allocateQuota(
						{ observedAt: prior.observedAt, weekly: prior, turns: [] },
						{ observedAt: sample.observedAt, weekly: observation, turns: candidates },
					);
					if (!recovered?.allocations.length) continue;
					interval.allocations = recovered.allocations.map((allocation) => ({
						...allocation,
						backfilled: true,
					}));
					interval.unallocated = recovered.unallocated;
					for (const candidate of candidates) allocated.add(turnKey(candidate));
				}
				previous = sample;
				if (row.allocation !== null && JSON.stringify(existing) !== row.allocation)
					updates.push({
						sql: "UPDATE quota_samples SET allocation=? WHERE observedAt=?",
						parameters: [JSON.stringify(existing), cursor],
					});
			}
			if (rows.length < 80) {
				await this.database.transaction([
					...updates,
					{ sql: "INSERT OR IGNORE INTO forge_migrations VALUES(?)", parameters: [version] },
				]);
				return;
			}
			if (updates.length) await this.database.transaction(updates);
		}
	}

	private turnsInInterval(turns: UsageTurn[], interval: QuotaInterval): UsageTurn[] {
		const start = Date.parse(interval.start),
			end = Date.parse(interval.end);
		const overlapping = turns.filter((turn) => {
			const began = Date.parse(turn.startedAt);
			const ended = turn.completedAt
				? Date.parse(turn.completedAt)
				: turn.durationMs === undefined
					? undefined
					: began + turn.durationMs;
			return began <= end && (ended === undefined || ended > start);
		});
		// The original quota samples have no saved counter snapshots. Only infer weights
		// when every overlapping turn has a complete, independently timed lifetime.
		if (
			overlapping.some(
				(turn) =>
					turn.outcome !== "completed"
					|| !turn.completedAt
					|| turn.requestPricingIncomplete
					|| !(turn.apiUsd && turn.apiUsd > 0)
					|| Date.parse(turn.startedAt) < start
					|| Date.parse(turn.completedAt) > end,
			)
		)
			return [];
		return overlapping;
	}
	capture(observations: WeeklyObservation[], observedAt: string, selectable = true): Promise<void> {
		const work = this.pending.then(async () => {
			if (
				(await this.database.all("SELECT observedAt FROM quota_samples WHERE observedAt=?", [observedAt]))
					.length
			)
				return;
			const stable = observations.filter((value) => value.bucketId === "codex");
			const selected = !selectable
				? undefined
				: observations.length === 1
					? observations[0]
					: stable.length === 1
						? stable[0]
						: undefined;
			const current: QuotaSample = {
				observedAt,
				observations,
				weekly: selected,
				turns: this.costs
					? (await this.costs.read()).turns.filter((turn) => turn.providerKind !== "ollama")
					: [],
			};
			const rows = await this.database.all(
				"SELECT record FROM quota_samples WHERE observedAt < ? ORDER BY observedAt DESC LIMIT 1",
				[observedAt],
			);
			const previous = rows.length
				? (JSON.parse(z.object({ record: z.string() }).parse(rows[0]).record) as QuotaSample)
				: undefined;
			const intervals: QuotaInterval[] = [];
			for (const observation of observations) {
				const priorRows = await this.database.all(
					"SELECT record FROM quota_baselines WHERE bucketId=? AND observedAt < ?",
					[observation.bucketId, observedAt],
				);
				if (!priorRows.length) continue;
				const prior = JSON.parse(z.object({ record: z.string() }).parse(priorRows[0]).record) as QuotaSample;
				const baseline = prior.observations?.find((value) => value.bucketId === observation.bucketId);
				const interval = allocateQuota({ ...prior, weekly: baseline }, { ...current, weekly: observation });
				if (!interval) continue;
				if (
					selected?.bucketId !== observation.bucketId
					|| previous?.weekly?.bucketId !== observation.bucketId
					|| prior.observedAt !== previous?.observedAt
				) {
					interval.allocations = [];
					interval.unallocated = interval.consumption;
				}
				intervals.push(interval);
			}
			await this.database.transaction([
				...observations.map((observation) => ({
					sql: "INSERT OR IGNORE INTO quota_observations VALUES(?,?,?)",
					parameters: [
						observation.bucketId,
						observation.observedAt,
						JSON.stringify(weeklyObservationSchema.parse(observation)),
					],
				})),
				...observations.map((observation) => ({
					sql: "INSERT INTO quota_baselines VALUES(?,?,?) ON CONFLICT(bucketId) DO UPDATE SET observedAt=excluded.observedAt, record=excluded.record WHERE observedAt < excluded.observedAt",
					parameters: [observation.bucketId, observedAt, JSON.stringify(current)],
				})),
				{
					sql: "INSERT OR IGNORE INTO quota_samples VALUES(?,?,?)",
					parameters: [observedAt, JSON.stringify({ ...current, turns: [] }), JSON.stringify(intervals)],
				},
			]);
		});
		this.pending = work.catch(() => {});
		return work;
	}
	async latestObservations(): Promise<WeeklyObservation[]> {
		const [row] = await this.database.all("SELECT record FROM quota_samples ORDER BY observedAt DESC LIMIT 1");
		if (!row) return [];
		const { record } = z.object({ record: z.string() }).parse(row);
		const { observations, weekly } = storedSample.parse(JSON.parse(record));
		return observations ?? (weekly ? [weekly] : []);
	}
	async intervals(window?: CostWindow): Promise<QuotaInterval[]> {
		const result: QuotaInterval[] = [];
		for (let offset = 0; ; offset += 500) {
			const rows = await this.database.all(
				`SELECT allocation FROM quota_samples WHERE allocation IS NOT NULL
				 ${window ? "AND observedAt > ? AND observedAt <= ?" : ""} ORDER BY observedAt LIMIT 500 OFFSET ?`,
				window ? [window.from, window.to, offset] : [offset],
			);
			result.push(
				...rows.flatMap(
					(row) => JSON.parse(z.object({ allocation: z.string() }).parse(row).allocation) as QuotaInterval[],
				),
			);
			if (rows.length < 500) return result;
		}
	}
	async save(observation: WeeklyObservation): Promise<void> {
		const value = weeklyObservationSchema.parse(observation);
		await this.database.run("INSERT OR IGNORE INTO quota_observations VALUES(?,?,?)", [
			value.bucketId,
			value.observedAt,
			JSON.stringify(value),
		]);
	}
	async read(since: string): ReturnType<IQuotaStore["read"]> {
		const observations: WeeklyObservation[] = [],
			completions: string[] = [];
		for (let offset = 0; ; offset += 500) {
			const rows = await this.database.all(
				"SELECT record FROM quota_observations WHERE observedAt>=? ORDER BY observedAt,bucketId LIMIT 500 OFFSET ?",
				[since, offset],
			);
			observations.push(
				...rows.map((row) =>
					weeklyObservationSchema.parse(JSON.parse(z.object({ record: z.string() }).parse(row).record)),
				),
			);
			if (rows.length < 500) break;
		}
		for (let offset = 0; ; offset += 500) {
			const rows = await this.database.all(
				"SELECT completedAt FROM ticket_completions WHERE completedAt>=? ORDER BY completedAt,ticketId LIMIT 500 OFFSET ?",
				[since, offset],
			);
			completions.push(...rows.map((row) => z.object({ completedAt: z.string() }).parse(row).completedAt));
			if (rows.length < 500) break;
		}
		return { observations, completions };
	}
}

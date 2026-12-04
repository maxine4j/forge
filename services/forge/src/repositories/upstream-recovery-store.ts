import { gitShaSchema, upstreamRecoveryStatusSchema } from "@forge/contracts";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";

const recordSchema = upstreamRecoveryStatusSchema.unwrap().extend({
	projectId: z.uuid(),
	url: z.string(),
	localHead: gitShaSchema,
	remoteHead: gitShaSchema,
	workspaceId: z.uuid().optional(),
	agentId: z.uuid().optional(),
	turnId: z.string().optional(),
});
export type UpstreamRecoveryRecord = z.infer<typeof recordSchema>;

export interface IUpstreamRecoveryStore {
	get(projectId: string): Promise<UpstreamRecoveryRecord | undefined>;
	save(record: UpstreamRecoveryRecord): Promise<void>;
	claim(record: UpstreamRecoveryRecord): Promise<boolean>;
	active(): Promise<UpstreamRecoveryRecord[]>;
}

export class UpstreamRecoveryStore implements IUpstreamRecoveryStore {
	constructor(private readonly database: IDatabase) {}
	async initialize(): Promise<void> {
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS upstream_recoveries (projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, record TEXT NOT NULL)",
		);
	}
	async get(projectId: string): Promise<UpstreamRecoveryRecord | undefined> {
		const rows = await this.database.all("SELECT record FROM upstream_recoveries WHERE projectId=?", [projectId]);
		return rows.map((row) => this.parse(row)).at(0);
	}
	async save(record: UpstreamRecoveryRecord): Promise<void> {
		await this.database.run(
			"INSERT INTO upstream_recoveries VALUES (?,?) ON CONFLICT(projectId) DO UPDATE SET record=excluded.record",
			[record.projectId, JSON.stringify(recordSchema.parse(record))],
		);
	}
	async claim(record: UpstreamRecoveryRecord): Promise<boolean> {
		return (
			(await this.database.run(
				"UPDATE upstream_recoveries SET record=? WHERE projectId=? AND json_extract(record,'$.id')=? AND json_extract(record,'$.phase')='offered'",
				[JSON.stringify(recordSchema.parse(record)), record.projectId, record.id],
			)) === 1
		);
	}
	async active(): Promise<UpstreamRecoveryRecord[]> {
		return (
			await this.database.all(
				"SELECT record FROM upstream_recoveries WHERE json_extract(record,'$.phase') IN ('starting','running','publishing')",
			)
		).map((row) => this.parse(row));
	}
	private parse(row: unknown): UpstreamRecoveryRecord {
		return recordSchema.parse(JSON.parse(z.object({ record: z.string() }).parse(row).record));
	}
}

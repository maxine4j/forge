import { defaultForgeSettings, forgeSettingsSchema, type ForgeSettings } from "@forge/contracts/settings";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";

export interface ISettingsStore {
	load(): Promise<ForgeSettings>;
	save(settings: ForgeSettings, ciRevision?: number): Promise<void>;
	loadCiRevision?(): Promise<number>;
}

export class SettingsStore implements ISettingsStore {
	constructor(private readonly database: IDatabase) {}

	async initialize(): Promise<void> {
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS forge_settings (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL)",
		);
	}

	async load(): Promise<ForgeSettings> {
		const rows = await this.database.all("SELECT payload FROM forge_settings WHERE id=1");
		if (!rows.length) return { ...defaultForgeSettings, ciProvider: { ...defaultForgeSettings.ciProvider } };
		const { payload } = z.object({ payload: z.string() }).parse(rows.at(0));
		const stored: unknown = JSON.parse(payload);
		const {
			inferenceProvider: _provider,
			ollamaEndpoint: _endpoint,
			ollamaModel: _model,
			defaultAgentModel: _defaultModel,
			defaultAgentReasoningEffort: _effort,
			ciRevision: _ciRevision,
			...settings
		} = stored as Record<string, unknown>;
		return forgeSettingsSchema.parse(settings);
	}

	async loadCiRevision(): Promise<number> {
		const [row] = await this.database.all(
			"SELECT COALESCE(payload->>'$.ciRevision',0) AS revision FROM forge_settings WHERE id=1",
		);
		return row ? z.object({ revision: z.int().nonnegative() }).parse(row).revision : 0;
	}

	async save(settings: ForgeSettings, ciRevision = 0): Promise<void> {
		await this.database.run(
			"INSERT INTO forge_settings(id,payload) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload",
			[JSON.stringify({ ...settings, ciRevision })],
		);
	}
}

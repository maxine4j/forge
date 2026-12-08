import { boardSettingsSchema, defaultBoardSettings, type BoardSettings } from "@forge/contracts/tickets";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";
import { TicketError } from "./errors.ts";

export interface IBoardSettingsStore {
	load(): Promise<BoardSettings>;
	save(settings: BoardSettings): Promise<void>;
}

export class BoardSettingsStore implements IBoardSettingsStore {
	constructor(private readonly database: IDatabase) {}
	async initialize(): Promise<void> {
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS board_settings (id INTEGER PRIMARY KEY CHECK(id=1), dispatch TEXT NOT NULL, maxInProgressTickets INTEGER NOT NULL DEFAULT 3)",
		);
		const columns = z
			.array(z.object({ name: z.string() }))
			.parse(await this.database.all("PRAGMA table_info(board_settings)"));
		if (columns.some(({ name }) => name === "maxAgents"))
			await this.database.run("ALTER TABLE board_settings DROP COLUMN maxAgents");
		if (!columns.some(({ name }) => name === "maxInProgressTickets"))
			await this.database.run(
				"ALTER TABLE board_settings ADD COLUMN maxInProgressTickets INTEGER NOT NULL DEFAULT 3",
			);
		if (!columns.some(({ name }) => name === "autoSyncMain"))
			await this.database.run("ALTER TABLE board_settings ADD COLUMN autoSyncMain INTEGER NOT NULL DEFAULT 0");
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS project_board_settings (projectId TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, requiredWorkflowPath TEXT, revision INTEGER NOT NULL)",
		);
	}
	async loadProject(projectId: string) {
		const [row] = await this.database.all(
			"SELECT requiredWorkflowPath, revision FROM project_board_settings WHERE projectId=?",
			[projectId],
		);
		return row
			? z.object({ requiredWorkflowPath: z.string().nullable(), revision: z.int().positive() }).parse(row)
			: { requiredWorkflowPath: null, revision: 0 };
	}
	async saveProject(projectId: string, path: string | null): Promise<void> {
		await this.database.run(
			`INSERT INTO project_board_settings(projectId,requiredWorkflowPath,revision) VALUES(?,?,1)
			 ON CONFLICT(projectId) DO UPDATE SET requiredWorkflowPath=excluded.requiredWorkflowPath,revision=revision+1
			 WHERE project_board_settings.requiredWorkflowPath IS NOT excluded.requiredWorkflowPath`,
			[projectId, path],
		);
	}
	async load(): Promise<BoardSettings> {
		const rows = await this.database.all(
			"SELECT dispatch, maxInProgressTickets, autoSyncMain FROM board_settings WHERE id=1",
		);
		if (!rows.length) return { ...defaultBoardSettings };
		const row = z
			.object({
				dispatch: z.string(),
				maxInProgressTickets: z.int().positive(),
				autoSyncMain: z.union([z.literal(0), z.literal(1)]),
			})
			.parse(rows[0]);
		return boardSettingsSchema.parse({ ...row, autoSyncMain: row.autoSyncMain === 1 });
	}
	async save(settings: BoardSettings): Promise<void> {
		try {
			await this.database.run(
				"INSERT INTO board_settings(id,dispatch,maxInProgressTickets,autoSyncMain) VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET dispatch=excluded.dispatch, maxInProgressTickets=excluded.maxInProgressTickets, autoSyncMain=excluded.autoSyncMain",
				[settings.dispatch, settings.maxInProgressTickets, settings.autoSyncMain ? 1 : 0],
			);
		} catch (cause) {
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
}

import { pipelineRunSchema, type PipelineRun } from "@forge/contracts/pipelines";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";

export interface IDiskCatalog {
	pinnedWorkspaces(): Promise<ReadonlySet<string>>;
	pipelineState(id: string): Promise<PipelineRun["state"] | undefined>;
}

export class DiskCatalog implements IDiskCatalog {
	constructor(private readonly database: IDatabase) {}
	async pinnedWorkspaces(): Promise<ReadonlySet<string>> {
		const rows = await this.database.all(
			`SELECT id FROM workspaces WHERE EXISTS (
				SELECT 1 FROM agent_threads a WHERE a.workspaceId = workspaces.id
					AND json_extract(a.record, '$.status') IN ('creating', 'running', 'waiting', 'uncertain')
			) OR EXISTS (
				SELECT 1 FROM ticket_workflows w JOIN tickets t ON t.id = w.ticketId
				WHERE (json_extract(w.record, '$.workspaceId') = workspaces.id AND t.status <> 'done')
					OR json_extract(w.record, '$.abandonment.workspaceId') = workspaces.id
			)`,
		);
		return new Set(rows.map((row) => z.object({ id: z.uuid() }).parse(row).id));
	}
	async pipelineState(id: string): Promise<PipelineRun["state"] | undefined> {
		const row = (await this.database.all("SELECT state FROM pipeline_runs WHERE id = ?", [id])).at(0);
		return row === undefined ? undefined : z.object({ state: pipelineRunSchema.shape.state }).parse(row).state;
	}
}

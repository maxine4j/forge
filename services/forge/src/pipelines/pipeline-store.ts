import { pipelineRunSchema, type PipelineBuildLogs, type PipelineRun } from "@forge/contracts/pipelines";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";

const logRetentionMs = 30 * 24 * 60 * 60 * 1000;
const maxLogLines = 2000;
const maxLogText = 128 * 1024;
const logRowSchema = z.object({ payload: z.string(), truncated: z.int() });

function boundLog(text: string): { payload: string; truncated: boolean } {
	const lines: string[] = [];
	let offset = 0;
	let remaining = maxLogText;
	while (offset < text.length && lines.length < maxLogLines) {
		const newline = text.indexOf("\n", offset);
		const end = newline === -1 ? text.length : newline;
		const lineEnd = end > offset && text[end - 1] === "\r" ? end - 1 : end;
		const length = lineEnd - offset;
		const line = text.slice(offset, Math.min(lineEnd, offset + remaining));
		lines.push(line.toWellFormed().replaceAll("\0", "\uFFFD"));
		if (length > remaining) break;
		remaining -= length;
		offset = end + 1;
	}
	return { payload: lines.length ? lines.join("\n") + "\n" : "", truncated: offset < text.length };
}

export interface IPipelineStore {
	save(run: PipelineRun): Promise<void>;
	get(id: string): Promise<PipelineRun | undefined>;
	list(projectId: string, offset: number): Promise<PipelineRun[]>;
	unfinished(afterId?: string): Promise<PipelineRun[]>;
	cleaned(id: string): Promise<void>;
}
export interface IRemotePipelineLogStore {
	saveRemoteLog(runId: string, githubJobId: number, text: string, savedAt: Date): Promise<void>;
	getRemoteLog(runId: string, githubJobId: number, now: Date): Promise<PipelineBuildLogs>;
	purgeRemoteLogs(now: Date): Promise<number>;
}
export class PipelineStore implements IPipelineStore, IRemotePipelineLogStore {
	constructor(private readonly database: IDatabase) {}
	async initialize(): Promise<void> {
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS pipeline_runs (id TEXT PRIMARY KEY, projectId TEXT NOT NULL REFERENCES projects(id), createdAt TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, cleaned INTEGER NOT NULL DEFAULT 0)",
		);
		await this.database.run(
			"CREATE INDEX IF NOT EXISTS pipeline_runs_project ON pipeline_runs(projectId, createdAt DESC)",
		);
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS pipeline_remote_logs (runId TEXT NOT NULL REFERENCES pipeline_runs(id) ON DELETE CASCADE, githubJobId INTEGER NOT NULL, expiresAt INTEGER NOT NULL, payload TEXT NOT NULL, truncated INTEGER NOT NULL, PRIMARY KEY (runId, githubJobId))",
		);
		await this.database.run(
			"CREATE INDEX IF NOT EXISTS pipeline_remote_logs_expiry ON pipeline_remote_logs(expiresAt)",
		);
	}
	async save(run: PipelineRun): Promise<void> {
		await this.database.run(
			"INSERT INTO pipeline_runs(id, projectId, createdAt, state, data) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET state=excluded.state, data=excluded.data",
			[run.id, run.projectId, run.createdAt, run.state, JSON.stringify(pipelineRunSchema.parse(run))],
		);
	}
	private async read(sql: string, parameters: (string | number)[] = []): Promise<PipelineRun[]> {
		return (await this.database.all(sql, parameters)).map((row) =>
			pipelineRunSchema.parse(JSON.parse(z.object({ data: z.string() }).parse(row).data)),
		);
	}
	async get(id: string): Promise<PipelineRun | undefined> {
		return (await this.read("SELECT data FROM pipeline_runs WHERE id=?", [id]))[0];
	}
	list(projectId: string, offset: number): Promise<PipelineRun[]> {
		return this.read(
			"SELECT data FROM pipeline_runs WHERE projectId=? ORDER BY createdAt DESC, id DESC LIMIT 21 OFFSET ?",
			[projectId, offset],
		);
	}
	unfinished(afterId = ""): Promise<PipelineRun[]> {
		return this.read(
			"SELECT data FROM pipeline_runs WHERE (state IN ('pending','running') OR cleaned=0) AND id > ? ORDER BY id LIMIT 1000",
			[afterId],
		);
	}
	async cleaned(id: string): Promise<void> {
		await this.database.run("UPDATE pipeline_runs SET cleaned=1 WHERE id=?", [id]);
	}
	async saveRemoteLog(runId: string, githubJobId: number, text: string, savedAt: Date): Promise<void> {
		const { payload, truncated } = boundLog(text);
		await this.database.run(
			"INSERT INTO pipeline_remote_logs(runId, githubJobId, expiresAt, payload, truncated) VALUES(?,?,?,?,?) ON CONFLICT(runId, githubJobId) DO NOTHING",
			[runId, githubJobId, savedAt.getTime() + logRetentionMs, payload, Number(truncated)],
		);
	}
	async getRemoteLog(runId: string, githubJobId: number, now: Date): Promise<PipelineBuildLogs> {
		const [row] = await this.database.all(
			"SELECT payload, truncated FROM pipeline_remote_logs WHERE runId=? AND githubJobId=? AND expiresAt>?",
			[runId, githubJobId, now.getTime()],
		);
		if (!row) return { available: false, truncated: false, lines: [] };
		const { payload, truncated } = logRowSchema.parse(row);
		// Each stored line includes its delimiter, including empty lines.
		const lines = payload
			.split("\n")
			.slice(0, -1)
			.map((text) => ({ stepId: null, phase: "", text }));
		return { available: true, truncated: Boolean(truncated), lines };
	}
	purgeRemoteLogs(now: Date): Promise<number> {
		return this.database.run("DELETE FROM pipeline_remote_logs WHERE expiresAt<=?", [now.getTime()]);
	}
}

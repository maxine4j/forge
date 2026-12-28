import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";

const jobSchema = z.object({
	id: z.string(),
	threadId: z.string(),
	ticketId: z.string(),
	projectId: z.string(),
	worktreePath: z.string(),
	repository: z.string(),
	branch: z.string(),
	workflowPath: z.string(),
	createdAt: z.string(),
	deadlineAt: z.string(),
	commit: z.string().optional(),
	pushPhase: z.enum(["pending", "pushing", "pushed"]),
	runId: z.int().optional(),
	attempt: z.int().optional(),
	githubJobId: z.int().optional(),
	runnerResult: z
		.object({
			state: z.enum(["succeeded", "failed", "cancelled", "skipped"]),
			conclusion: z.string().optional(),
			failure: z.string().nullable(),
			deadlineExceeded: z.boolean(),
		})
		.optional(),
	status: z.enum([
		"capturing",
		"pending",
		"running",
		"succeeded",
		"failed",
		"cancelled",
		"timed-out",
		"setup-failed",
		"interrupted",
	]),
	exitCode: z.int().nullable(),
	detail: z.string().nullable(),
	finishedAt: z.string().optional(),
	completionDecided: z.literal(true).optional(),
});

export type RemoteTestJob = z.infer<typeof jobSchema>;

export class RemoteTestStore {
	constructor(private readonly database: IDatabase) {}

	async initialize(): Promise<void> {
		await this.database.run(`CREATE TABLE IF NOT EXISTS remote_test_jobs (
			id TEXT PRIMARY KEY, threadId TEXT NOT NULL, finishedAt TEXT,
			cleaned INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL
		)`);
		await this.database.run(`CREATE UNIQUE INDEX IF NOT EXISTS remote_test_jobs_outstanding
			ON remote_test_jobs(threadId) WHERE finishedAt IS NULL`);
	}

	async reserve(job: RemoteTestJob): Promise<boolean> {
		return (
			(await this.database.run(
				`INSERT INTO remote_test_jobs(id, threadId, data) VALUES(?, ?, ?)
			ON CONFLICT(threadId) WHERE finishedAt IS NULL DO NOTHING`,
				[job.id, job.threadId, this.encode(job)],
			)) === 1
		);
	}

	async save(job: RemoteTestJob): Promise<void> {
		const changed = await this.database.run(
			"UPDATE remote_test_jobs SET finishedAt=?, data=? WHERE id=? AND finishedAt IS NULL",
			[job.finishedAt ?? null, this.encode(job), job.id],
		);
		if (changed !== 1) throw new Error("Remote test checkpoint could not be saved.");
	}

	async get(threadId: string, id: string): Promise<RemoteTestJob | undefined> {
		return (await this.read("SELECT data FROM remote_test_jobs WHERE id=? AND threadId=?", [id, threadId]))[0];
	}

	/** Consume the one notification decision before any attempt to steer. */
	async decideCompletion(threadId: string, id: string): Promise<boolean> {
		return (
			(await this.database.run(
				`UPDATE remote_test_jobs SET data=json_set(data, '$.completionDecided', json('true'))
				WHERE id=? AND threadId=? AND finishedAt IS NOT NULL
					AND json_type(data, '$.completionDecided') IS NULL`,
				[id, threadId],
			)) === 1
		);
	}

	unfinished(afterId = ""): Promise<RemoteTestJob[]> {
		return this.read(
			"SELECT data FROM remote_test_jobs WHERE id > ? AND (finishedAt IS NULL OR cleaned=0) ORDER BY id LIMIT 1000",
			[afterId],
		);
	}

	async cleaned(id: string): Promise<void> {
		await this.database.run("UPDATE remote_test_jobs SET cleaned=1 WHERE id=? AND finishedAt IS NOT NULL", [id]);
	}

	private encode(job: RemoteTestJob): string {
		return JSON.stringify(jobSchema.parse(job));
	}

	private async read(sql: string, params: string[]): Promise<RemoteTestJob[]> {
		return (await this.database.all(sql, params)).map((row) =>
			jobSchema.parse(JSON.parse(z.object({ data: z.string() }).parse(row).data)),
		);
	}
}

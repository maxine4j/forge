import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { pipelineHistorySchema, type PipelineRun } from "@forge/contracts/pipelines";
import { afterEach, expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { PipelineStore } from "./pipeline-store.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const legacy: PipelineRun = {
	id: "123e4567-e89b-42d3-a456-426614174001",
	projectId,
	branch: "main",
	commit: "a".repeat(40),
	workflowPath: ".github/workflows/ci.yml",
	workflowName: "CI",
	event: "push",
	state: "succeeded",
	createdAt: "2026-11-03T00:00:00.000Z",
	startedAt: null,
	finishedAt: null,
	failure: null,
	jobs: [],
};
const remote = {
	...legacy,
	id: "123e4567-e89b-42d3-a456-426614174002",
	provider: "github-actions",
	state: "running",
	remoteRun: {
		repository: "owner/runner",
		branch: "forge/ci/run",
		deadlineAt: "2026-11-03T00:15:00.000Z",
		pushPhase: "pending",
	},
	jobs: [
		{
			id: "test",
			githubJobId: 42,
			name: "Test",
			matrix: {},
			state: "running",
			startedAt: null,
			finishedAt: null,
			steps: [],
		},
	],
} satisfies PipelineRun;
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function open(path = ":memory:") {
	const db = new SqliteDatabase(path);
	cleanups.push(() => db.close());
	await db.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	if (!(await projects.get(projectId))) {
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt: legacy.createdAt });
	}
	const store = new PipelineStore(db);
	await store.initialize();
	return { db, store };
}

test("defaults legacy run rows and history to local act and recovers remote checkpoints after reopening", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-pipeline-store-"));
	cleanups.push(() => rm(root, { recursive: true, force: true }));
	const path = join(root, "forge.sqlite");
	let { db, store } = await open(path);
	await db.run("INSERT INTO pipeline_runs(id,projectId,createdAt,state,data) VALUES(?,?,?,?,?)", [
		legacy.id,
		projectId,
		legacy.createdAt,
		legacy.state,
		JSON.stringify(legacy),
	]);
	expect(await store.get(legacy.id)).toEqual({ ...legacy, provider: "local-act" });
	const { jobs: _jobs, ...legacySummary } = legacy;
	expect(pipelineHistorySchema.parse({ runs: [legacySummary], hasMore: false }).runs).toEqual([
		{ ...legacySummary, provider: "local-act" },
	]);
	await store.save(remote);
	const pushing: PipelineRun = { ...remote, remoteRun: { ...remote.remoteRun, pushPhase: "pushing" } };
	await store.save(pushing);
	await db.close();
	({ db, store } = await open(path));
	expect(await store.get(remote.id)).toEqual(pushing);
	const matched: PipelineRun = {
		...remote,
		ticketId: "TASK-118",
		requiredCheck: { policyRevision: "2:3" },
		remoteRun: { ...remote.remoteRun, pushPhase: "pushed", runId: 123, attempt: 2 },
	};
	await store.save(matched);
	await db.close();
	({ store } = await open(path));
	expect(await store.list(projectId, 0)).toEqual([matched, { ...legacy, provider: "local-act" }]);
	expect(await store.unfinished(legacy.id)).toEqual([matched]);
});

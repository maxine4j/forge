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
	await store.saveRemoteLog(remote.id, 42, "persisted", new Date(remote.createdAt));
	await db.close();
	({ store } = await open(path));
	expect(await store.list(projectId, 0)).toEqual([matched, { ...legacy, provider: "local-act" }]);
	expect(await store.unfinished(legacy.id)).toEqual([matched]);
	expect((await store.getRemoteLog(remote.id, 42, new Date(remote.createdAt))).lines[0]?.text).toBe("persisted");
});

test("keeps one log per Forge run and GitHub job and expires it at exactly 30 days", async () => {
	const { db, store } = await open();
	const otherRun = { ...remote, id: legacy.id };
	await store.save(remote);
	await store.save(otherRun);
	const savedAt = new Date("2026-11-03T00:00:00.123Z");
	const cutoff = new Date("2026-12-03T00:00:00.123Z");
	const beforeCutoff = new Date(cutoff.getTime() - 1);
	await store.saveRemoteLog(remote.id, 42, "first\r\n\nlast\n", savedAt);
	await store.saveRemoteLog(remote.id, 42, "retry", beforeCutoff);
	await store.saveRemoteLog(remote.id, 43, "another job", beforeCutoff);
	await store.saveRemoteLog(otherRun.id, 42, "", beforeCutoff);
	expect(await store.getRemoteLog(remote.id, 42, beforeCutoff)).toEqual({
		available: true,
		truncated: false,
		lines: ["first", "", "last"].map((text) => ({ stepId: null, phase: "", text })),
	});
	expect(await store.getRemoteLog(otherRun.id, 42, cutoff)).toEqual({ available: true, truncated: false, lines: [] });
	expect(await store.purgeRemoteLogs(beforeCutoff)).toBe(0);
	expect(await store.getRemoteLog(remote.id, 42, cutoff)).toEqual({ available: false, truncated: false, lines: [] });
	expect(await store.purgeRemoteLogs(cutoff)).toBe(1);
	expect(await store.purgeRemoteLogs(cutoff)).toBe(0);
	expect(await db.all("SELECT runId, githubJobId FROM pipeline_remote_logs ORDER BY runId")).toEqual([
		{ runId: otherRun.id, githubJobId: 42 },
		{ runId: remote.id, githubJobId: 43 },
	]);
	expect(await store.get(remote.id)).toEqual(remote);
});

test("bounds persisted log lines and UTF-16 message text", async () => {
	const { db, store } = await open();
	await store.save(remote);
	const now = new Date(remote.createdAt);
	const maxText = 128 * 1024;
	await store.saveRemoteLog(remote.id, 42, "x\n".repeat(2001), now);
	await store.saveRemoteLog(remote.id, 43, "🟢".repeat(maxText), now);
	await store.saveRemoteLog(remote.id, 44, "x\n".repeat(1999) + "y".repeat(maxText - 1999), now);
	const byLine = await store.getRemoteLog(remote.id, 42, now);
	expect(byLine.lines).toHaveLength(2000);
	expect(byLine.truncated).toBe(true);
	const byText = await store.getRemoteLog(remote.id, 43, now);
	expect(byText.lines[0]?.text).toHaveLength(maxText);
	expect(byText.truncated).toBe(true);
	const exact = await store.getRemoteLog(remote.id, 44, now);
	expect(exact.lines).toHaveLength(2000);
	expect(exact.truncated).toBe(false);
	expect(await db.all("SELECT length(payload) AS size FROM pipeline_remote_logs WHERE githubJobId=42")).toEqual([
		{ size: 4000 },
	]);
});

import { sleep } from "@forge/backend-infrastructure/sleep";
import type { PipelineRun } from "@forge/contracts/pipelines";
import { expect, test, vi } from "vitest";

import type { IProjectService } from "../projects/project-service.ts";
import type { IActProcess } from "./act-process.ts";
import type { IGithubActionsClient } from "./github-actions-client.ts";
import { GithubActionsProvider } from "./github-actions-provider.ts";
import { LocalActProvider } from "./local-act-provider.ts";
import { PipelineService } from "./pipeline-service.ts";
import { parseWorkflow } from "./workflow.ts";

function setup(deadlineMs = 1000, ci?: ConstructorParameters<typeof PipelineService>[8]) {
	const saved = new Map<string, PipelineRun>();
	const run: PipelineRun = {
		id: "123e4567-e89b-42d3-a456-426614174000",
		projectId: "123e4567-e89b-42d3-a456-426614174001",
		branch: "main",
		workflowPath: ".github/workflows/ci.yml",
		event: "push",
		commit: "a".repeat(40),
		workflowName: "CI",
		state: "pending",
		createdAt: "2026-11-12T00:00:00.000Z",
		startedAt: null,
		finishedAt: null,
		failure: null,
		jobs: [],
	};
	const store = {
		save: async (r: PipelineRun) => {
			saved.set(r.id, structuredClone(r));
		},
		get: async (id: string) => saved.get(id),
		list: async () => [...saved.values()],
		unfinished: async (afterId = "") => [...saved.values()].filter((run) => run.id > afterId),
		cleaned: vi.fn().mockResolvedValue(undefined),
	};
	const workflow = parseWorkflow(
		"on: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps: [{run: echo ok}]",
		run.workflowPath,
	);
	const snapshots = {
		discover: vi.fn().mockResolvedValue({ commit: run.commit, workflows: [workflow] }),
		readDiagnostics: vi.fn().mockResolvedValue(undefined),
		create: vi.fn().mockResolvedValue({
			root: "/tmp/run",
			source: "/tmp/run/source",
			workflow: "/tmp/run/workflow.yml",
			payload: "/tmp/run/event.json",
		}),
		remove: vi.fn().mockResolvedValue(undefined),
	};
	let finish!: (code: number) => void;
	let record!: (line: string) => void;
	const execution = new Promise<number>((resolve) => {
		finish = resolve;
	});
	const process: IActProcess = {
		available: vi.fn().mockResolvedValue(undefined),
		run: vi.fn(async (_e, _i, signal, receive) => {
			record = receive;
			signal.addEventListener("abort", () => finish(-1));
			return execution;
		}),
		cleanup: vi.fn().mockResolvedValue(undefined),
	};
	const projects = { get: vi.fn().mockResolvedValue({ status: "ready" }) } as unknown as IProjectService;
	const now = () => new Date(run.createdAt);
	const provider = new LocalActProvider(snapshots, process, now);
	const makeService = () =>
		new PipelineService(projects, store, snapshots, provider, () => run.id, now, sleep, deadlineMs, ci);
	const service = makeService();
	return {
		service,
		makeService,
		saved,
		store,
		snapshots,
		process,
		provider,
		finish,
		run,
		record: (line: object) => record(JSON.stringify(line)),
	};
}
const input = { branch: "main", workflowPath: ".github/workflows/ci.yml", event: "push" };

test("discovers only push workflows and queues required checks in the shared slot with an immutable source", async () => {
	let settings: "local-act" | "github-actions" = "local-act";
	const github = {
		check: vi.fn(async () => {}),
		execute: vi.fn<NonNullable<ConstructorParameters<typeof PipelineService>[8]>["github"]["execute"]>(
			async (_run, _dispatch, signal) => sleep(60_000, signal).catch(() => {}),
		),
		buildLogs: vi.fn(),
		purgeLogs: vi.fn(),
	};
	const workflow = parseWorkflow("name: Pinned CI\non: {push: {branches: [main]}}", input.workflowPath);
	const readWorkflow = vi.fn(async () => workflow);
	const f = setup(1000, {
		provider: () => (settings === "local-act" ? { kind: settings } : { kind: settings, repository: "owner/ci" }),
		github,
		snapshots: { readWorkflow },
	});
	const { projectId } = f.run;
	const owner = { username: "owner" };
	const required = {
		id: "123e4567-e89b-42d3-a456-426614174002",
		projectId,
		ticketId: "TASK-118",
		commit: "b".repeat(40),
		workflowPath: input.workflowPath,
		repository: "owner/ci",
		policyRevision: "1:2",
	};
	const local = await f.service.submit(owner, projectId, input);
	settings = "github-actions";
	f.snapshots.discover.mockResolvedValueOnce({
		commit: f.run.commit,
		workflows: [workflow, parseWorkflow("on: pull_request", ".github/workflows/review.yml")],
	});
	expect(await f.service.requiredWorkflows(owner, projectId)).toEqual({
		workflows: [{ path: input.workflowPath, name: "Pinned CI" }],
		unavailableReason: null,
	});
	expect(await f.service.submitRequired(required)).toBeUndefined();
	expect(await f.store.get(required.id)).toBeUndefined();
	f.finish(0);
	await vi.waitFor(() => expect(f.service.storageBusy()).toBe(false));
	const first = await f.service.submitRequired(required);
	expect(await f.service.submitRequired(required)).toEqual(first);
	await vi.waitFor(() => expect(github.execute).toHaveBeenCalledTimes(1));
	expect(readWorkflow).toHaveBeenCalledWith(projectId, required.commit, required.workflowPath);
	expect(github.execute).toHaveBeenCalledWith(
		expect.objectContaining({
			id: required.id,
			ticketId: required.ticketId,
			commit: required.commit,
			workflowName: "Pinned CI",
			requiredCheck: { policyRevision: required.policyRevision },
		}),
		true,
		expect.any(AbortSignal),
	);
	await expect(f.service.submit(owner, projectId, input)).rejects.toMatchObject({ code: "pipeline-busy" });
	await f.service.shutdown();
	const pending = (await f.store.get(required.id))!;
	await f.store.save({
		...pending,
		remoteRun: { ...pending.remoteRun!, pushPhase: "pushing", runId: 12, attempt: 1 },
	});
	const restarted = f.makeService();
	await restarted.recover();
	expect(github.execute).toHaveBeenLastCalledWith(
		expect.objectContaining({
			remoteRun: expect.objectContaining({
				repository: "owner/ci",
				runId: 12,
				attempt: 1,
				deadlineAt: pending.remoteRun?.deadlineAt,
			}),
		}),
		false,
		expect.any(AbortSignal),
	);
	expect((await restarted.history(owner, projectId, 0)).runs.map(({ id }) => id)).toEqual([local.id, required.id]);
	await restarted.shutdown();
});

test("a required run persists the GitHub cancellation without retrying its push", async () => {
	const f = setup();
	const { id, projectId, commit, workflowPath } = f.run;
	const branch = `forge-ci/${id}`;
	const repository = "owner/ci";
	const push = vi.fn(async () => `*\t${commit}:refs/heads/${branch}\t[new branch]\n`);
	const peer: IGithubActionsClient = {
		check: vi.fn(async () => {}),
		read: async (path, schema) =>
			schema.parse(
				path.includes("/jobs")
					? { total_count: 0, jobs: [] }
					: {
							total_count: 1,
							workflow_runs: [
								{
									id: 1,
									run_attempt: 1,
									path: workflowPath,
									event: "push",
									head_branch: branch,
									head_sha: commit,
									repository: { full_name: repository },
									status: "completed",
									conclusion: "cancelled",
								},
							],
						},
			),
		jobLog: vi.fn(),
	};
	const now = () => new Date(f.run.createdAt);
	const provider = new GithubActionsProvider(
		"/data",
		{ run: push },
		peer,
		{
			...f.store,
			getRemoteLog: vi.fn(),
			saveRemoteLog: vi.fn(),
			purgeRemoteLogs: vi.fn(),
		},
		now,
		sleep,
	);
	const service = new PipelineService(
		{ get: vi.fn().mockResolvedValue({ status: "ready" }) },
		f.store,
		f.snapshots,
		f.provider,
		() => id,
		now,
		sleep,
		1000,
		{
			provider: () => ({ kind: "github-actions", repository }),
			github: provider,
			snapshots: { readWorkflow: async () => parseWorkflow("on: push", workflowPath) },
		},
	);
	const required = { id, projectId, ticketId: "TASK-118", commit, workflowPath, repository, policyRevision: "1:1" };
	await service.submitRequired(required);
	await vi.waitFor(async () =>
		expect(await service.requiredRun(id)).toMatchObject({
			state: "cancelled",
			remoteRun: { conclusion: "cancelled", runId: 1 },
		}),
	);
	await service.submitRequired(required);
	expect(push).toHaveBeenCalledTimes(1);
	await service.shutdown();
});

test("exposes only the requested matrix build logs after project authorization", async () => {
	const { service, saved, snapshots, provider, run } = setup();
	const actor = { username: "owner" };
	const job = provider.validate(
		parseWorkflow("on: push\njobs: {test: {runs-on: ubuntu-latest, steps: [{run: ok}]}}", run.workflowPath),
	).jobs[0]!;
	run.jobs = [{ ...job, matrix: { runtime: 24 } }];
	saved.set(run.id, run);
	snapshots.readDiagnostics.mockResolvedValue(
		[
			{ msg: "unscoped diagnostics" },
			{ jobID: "test", matrix: { runtime: 22 }, msg: "other build" },
			{ jobID: "test", matrix: { runtime: 24 }, stepID: ["0", "child"], stage: "Main", msg: "test output" },
		]
			.map((record) => JSON.stringify(record))
			.join("\n"),
	);
	await expect(service.logs(actor, "another-project", run.id, 0)).rejects.toMatchObject({
		code: "pipeline-not-found",
	});
	expect(snapshots.readDiagnostics).not.toHaveBeenCalled();
	await expect(service.logs(actor, run.projectId, run.id, 0)).resolves.toEqual({
		available: true,
		truncated: false,
		lines: [{ stepId: "0", phase: "Main", text: "test output" }],
	});
});
test("global conflict and timeout terminate even with no status output", async () => {
	const { service, run, saved, process } = setup(15);
	await service.submit({ username: "owner" }, run.projectId, input);
	await expect(service.submit({ username: "owner" }, run.projectId, input)).rejects.toMatchObject({
		code: "pipeline-busy",
	});
	await vi.waitFor(() => expect(saved.get(run.id)?.state).toBe("failed"));
	expect(saved.get(run.id)?.failure).toMatch(/deadline/u);
	expect(process.cleanup).toHaveBeenCalledWith(run.id);
	await service.shutdown();
});
test("missing selection rejects before launch and Docker unavailability is explicit", async () => {
	const { service, snapshots, run, process } = setup();
	snapshots.discover.mockResolvedValueOnce({ commit: run.commit, workflows: [] });
	await expect(service.submit({ username: "owner" }, run.projectId, input)).rejects.toMatchObject({
		code: "pipeline-invalid",
	});
	vi.mocked(process.available).mockRejectedValueOnce(new Error());
	await expect(service.submit({ username: "owner" }, run.projectId, input)).rejects.toMatchObject({
		code: "docker-unavailable",
	});
	expect(process.run).not.toHaveBeenCalled();
});
test("restart interrupts persisted work without replay and shutdown interrupts live work", async () => {
	const { service, saved, store, run, process } = setup();
	saved.set(run.id, run);
	await service.recover();
	expect(saved.get(run.id)?.state).toBe("interrupted");
	expect(process.run).not.toHaveBeenCalled();
	expect(store.cleaned).toHaveBeenCalledWith(run.id);
	await service.submit({ username: "owner" }, run.projectId, input);
	await vi.waitFor(() => expect(process.run).toHaveBeenCalled());
	await service.shutdown();
	expect(saved.get(run.id)?.state).toBe("interrupted");
});
test.each([0, 1, -1])("overall result follows act exit %s", async (code) => {
	const { service, saved, run, finish } = setup();
	await service.submit({ username: "owner" }, run.projectId, input);
	finish(code);
	await vi.waitFor(() => expect(saved.get(run.id)?.state).toBe(code === 0 ? "succeeded" : "failed"));
	await service.shutdown();
});

test("discovers workflows and applies act validation before probing Docker", async () => {
	const { service, snapshots, run, process } = setup();
	const workflow = parseWorkflow(
		"on: push\njobs: {test: {runs-on: windows-latest, steps: [{run: ok}]}}",
		run.workflowPath,
	);
	expect(workflow.messages).toEqual([]);
	snapshots.discover.mockResolvedValue({ commit: run.commit, workflows: [workflow] });
	const actor = { username: "owner" };
	expect((await service.discover(actor, run.projectId, "main")).workflows[0]?.messages[0]).toContain(
		"Unsupported runner",
	);
	await expect(service.submit(actor, run.projectId, input)).rejects.toMatchObject({ code: "pipeline-invalid" });
	expect(process.available).not.toHaveBeenCalled();
});

test("persists normalized job progress while act is still running", async () => {
	const { service, saved, run, process, record, finish } = setup();
	const response = await service.submit({ username: "owner" }, run.projectId, input);
	await vi.waitFor(() => expect(process.run).toHaveBeenCalled());
	record({ jobID: "test", stepID: ["0"], stepResult: "success" });
	await vi.waitFor(() => expect(saved.get(run.id)?.jobs[0]?.steps[0]?.state).toBe("succeeded"));
	expect(saved.get(run.id)?.state).toBe("running");
	expect(response.jobs[0]?.steps[0]?.state).toBe("pending");
	finish(0);
	await vi.waitFor(() => expect(saved.get(run.id)?.state).toBe("succeeded"));
	await service.shutdown();
});

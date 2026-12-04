import { sleep } from "@forge/backend-infrastructure/sleep";
import type { PipelineRun } from "@forge/contracts/pipelines";
import { expect, test, vi } from "vitest";

import type { IProjectService } from "../projects/project-service.ts";
import type { IActProcess } from "./act-process.ts";
import { LocalActProvider } from "./local-act-provider.ts";
import { PipelineService } from "./pipeline-service.ts";
import { parseWorkflow } from "./workflow.ts";

function setup(deadlineMs = 1000) {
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
	const service = new PipelineService(projects, store, snapshots, provider, () => run.id, now, sleep, deadlineMs);
	return {
		service,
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

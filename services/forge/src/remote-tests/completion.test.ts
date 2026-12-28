import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import type { Ticket } from "@forge/contracts/tickets";
import { expect, onTestFinished, test, vi } from "vitest";

import type { ICodexAgentConnection } from "../accounts/codex-connection.ts";
import { AgentExecutionTracker } from "../agents/agent-execution-tracker.ts";
import { AgentService, type IAgentWorkspaces } from "../agents/agent-service.ts";
import type { IAgentThreadStore } from "../agents/agent-thread-store.ts";
import type { AgentThreadRecord } from "../agents/types.ts";
import { AccessService } from "../auth/access-service.ts";
import { CodexAgentClient } from "../codex/codex-agent-client.ts";
import { SqliteDatabase } from "../database/sqlite-database.ts";
import type { IProjectService } from "../projects/project-service.ts";
import type { ITicketPrompts } from "../tickets/ticket-prompts.ts";
import type { ITicketStore } from "../tickets/ticket-store.ts";
import { TicketWorkflowService } from "../tickets/ticket-workflow-service.ts";
import type { ITicketWorkflowStore } from "../tickets/ticket-workflow-store.ts";
import type { TicketPreemption, TicketWorkflowRecord } from "../tickets/types.ts";
import type { ITicketMergeClient } from "../workspaces/workspace-merge-client.ts";
import type { IMergedWorkspaceCleanup } from "../workspaces/workspace-service.ts";
import { remoteTestCompletionHandler } from "./completion.ts";
import type { RemoteTestCompletion } from "./service.ts";
import { type RemoteTestJob, RemoteTestStore } from "./store.ts";

const actor = { username: "owner" };
const access = new AccessService({ owner: actor.username, origin: "https://forge.example.com" });
const createdAt = "2026-01-01T00:00:00.000Z";
const remoteJob: RemoteTestJob = {
	id: "job-1",
	threadId: "forge-thread",
	ticketId: "TASK-267",
	projectId: "project",
	worktreePath: "/fixture",
	repository: "owner/runner",
	branch: "forge-remote-tests/job-1",
	workflowPath: ".github/workflows/remote.yml",
	createdAt,
	deadlineAt: "2026-01-01T01:00:00.000Z",
	status: "pending",
	pushPhase: "pending",
	exitCode: null,
	detail: null,
};
const result: RemoteTestCompletion = {
	jobId: remoteJob.id,
	threadId: remoteJob.threadId,
	ticketId: remoteJob.ticketId,
	projectId: remoteJob.projectId,
	status: "failed",
	exitCode: 23,
	detail: "Private runner details",
};

async function fixture() {
	const root = await files.mkdtemp(join(tmpdir(), "forge-remote-test-completion-"));
	const databases: SqliteDatabase[] = [];
	onTestFinished(async () => {
		await Promise.all(databases.map((database) => database.close()));
		await files.rm(root, { recursive: true, force: true });
	});
	const open = async () => {
		await databases.at(-1)?.close();
		const database = new SqliteDatabase(join(root, "test.sqlite"));
		databases.push(database);
		await database.initialize();
		const store = new RemoteTestStore(database);
		await store.initialize();
		return store;
	};
	const store = await open();
	expect(await store.reserve(remoteJob)).toBe(true);
	const finish = (completion = result) =>
		store.save({
			...remoteJob,
			status: completion.status,
			exitCode: completion.exitCode,
			detail: completion.detail,
			finishedAt: createdAt,
		});

	const record: AgentThreadRecord = {
		id: remoteJob.threadId,
		projectId: remoteJob.projectId,
		workspaceId: "workspace",
		title: "TASK-267 implementation",
		createdAt,
		managed: true,
		managedRole: "implementation",
		codexId: "codex-thread",
		status: "running",
		turnId: "turn-1",
		requests: [],
	};
	const ticket: Ticket = {
		id: remoteJob.ticketId,
		projectId: remoteJob.projectId,
		status: "in-progress",
		priority: "P3",
		createdAt,
		title: "Remote tests",
		description: "",
	};
	const job: TicketWorkflowRecord = {
		ticketId: ticket.id,
		implementerId: record.id,
		workspaceId: record.workspaceId,
		phase: "implementation",
		state: "running",
		turnId: record.turnId,
		mergeAttempts: 0,
	};
	let preemption: TicketPreemption | undefined;
	const preempt = () => {
		preemption = { ticketId: ticket.id, threadId: record.id };
	};
	let notify: (method: string, params: unknown) => void = () => {};
	let request: (id: number, method: string, params: unknown) => boolean = () => false;
	const steer = vi.fn(async (_params: unknown) => {
		expect(await store.get(result.threadId, result.jobId)).toMatchObject({ completionDecided: true });
		return { turnId: "turn-1" };
	});
	const rpc = vi.fn(async (method: string, params: unknown) => {
		switch (method) {
			case "thread/start":
				return {
					thread: {
						id: record.codexId,
						cwd: remoteJob.worktreePath,
						historyMode: "paginated",
						turns: [],
						status: { type: "idle" },
					},
				};
			case "turn/start":
				notify("turn/started", {
					threadId: record.codexId,
					turn: { id: "turn-1", status: "inProgress", items: [] },
				});
				return { turn: { id: "turn-1", status: "inProgress", items: [] } };
			case "turn/steer":
				return steer(params);
			default:
				throw new Error(`Unexpected RPC: ${method}`);
		}
	});
	const connection: ICodexAgentConnection = {
		executionEpoch: () => 0,
		initialize: async () => {},
		restart: async () => {},
		close: async () => {},
		request: rpc,
		respond: vi.fn(),
		subscribe: (listener) => {
			notify = listener;
			return () => {};
		},
		subscribeRequests: (listener) => {
			request = listener;
			return () => {};
		},
	};
	const client = new CodexAgentClient(
		connection,
		async (path) => path,
		() => "request",
	);
	const codexId = await client.start(remoteJob.worktreePath);
	await client.send(codexId, remoteJob.worktreePath, "Implement");
	rpc.mockClear();
	const settle = () =>
		notify("turn/completed", { threadId: codexId, turn: { id: "turn-1", status: "completed", items: [] } });
	const wait = () =>
		request(1, "item/commandExecution/requestApproval", {
			threadId: codexId,
			turnId: "turn-1",
			command: "wait for owner",
		});
	const workspace = {
		path: remoteJob.worktreePath,
		workspace: {
			id: record.workspaceId,
			projectId: record.projectId,
			name: "ticket-worktree",
			branch: "ticket",
			createdAt,
			status: "ready" as const,
		},
	};
	const resolve = vi.fn<IAgentWorkspaces["resolve"]>(async () => workspace);
	const agents = new AgentService(
		{
			get: async (id) => (id === record.id ? record : undefined),
			update: async () => {},
		} as Pick<IAgentThreadStore, "get" | "update"> as IAgentThreadStore,
		client,
		{ resolve, get: vi.fn(), create: vi.fn(), retry: vi.fn(), tree: vi.fn() },
		{} as IProjectService,
		access,
		() => "unused",
		() => new Date(createdAt),
		new AgentExecutionTracker(),
	);
	onTestFinished(() => agents.shutdown());
	const workflow = new TicketWorkflowService(
		{
			get: async (id) => (id === job.ticketId ? job : undefined),
			preemption: async () => preemption,
		} as Pick<ITicketWorkflowStore, "get" | "preemption"> as ITicketWorkflowStore,
		{ get: async (id) => (id === ticket.id ? ticket : undefined) } as Pick<ITicketStore, "get"> as ITicketStore,
		agents,
		{} as ITicketMergeClient,
		{} as IMergedWorkspaceCleanup,
		{} as ITicketPrompts,
		access,
	);
	return {
		open,
		store,
		finish,
		record,
		ticket,
		job,
		preempt,
		settle,
		wait,
		resolve,
		workspace,
		rpc,
		steer,
		workflow,
		deliver: remoteTestCompletionHandler(actor, store, workflow),
	};
}

test.each(["implementation", "rebase"] as const)(
	"steers once with the saved %s turn and a minimal message",
	async (phase) => {
		const f = await fixture();
		await f.deliver(result);
		expect(f.rpc).not.toHaveBeenCalled();
		f.job.phase = phase;
		await f.finish();
		await Promise.all([f.deliver(result), f.deliver(result)]);
		expect(f.rpc.mock.calls).toEqual([
			[
				"turn/steer",
				{
					threadId: f.record.codexId,
					expectedTurnId: f.job.turnId,
					input: [
						{
							type: "text",
							text: "Remote test job-1 finished with status failed. Exit code 23. Use forge_remote_tests.get_logs.",
							text_elements: [],
						},
					],
				},
			],
		]);
	},
);

test.each([
	["settled", (f) => f.settle()],
	["waiting", (f) => expect(f.wait()).toBe(true)],
	[
		"replaced",
		(f) => {
			f.job.implementerId = "replacement";
		},
	],
	["preempted", (f) => f.preempt()],
	[
		"archived",
		(f) => {
			f.ticket.archivedAt = createdAt;
		},
	],
	[
		"stale turn",
		(f) => {
			f.job.turnId = "stale";
			f.record.turnId = "stale";
		},
	],
	[
		"report turn",
		(f) => {
			f.job.reportRetrySourceTurnId = "prior";
		},
	],
] satisfies [string, (f: Awaited<ReturnType<typeof fixture>>) => void][])(
	"keeps the outcome for lookup when delivery is ineligible (%s)",
	async (_name, change) => {
		const f = await fixture();
		await f.finish();
		change(f);
		await f.deliver(result);
		expect(f.rpc).not.toHaveBeenCalled();
		expect(await f.store.get(result.threadId, result.jobId)).toMatchObject({ status: "failed", exitCode: 23 });
	},
);

test("checks preemption after acquiring the workflow lock", async () => {
	const f = await fixture();
	await f.finish();
	const { promise, resolve } = Promise.withResolvers<void>();
	const mutation = f.workflow.serialize(async () => {
		await promise;
		f.preempt();
	});
	const delivery = f.deliver(result);
	await vi.waitFor(async () => {
		expect(await f.store.get(result.threadId, result.jobId)).toMatchObject({ completionDecided: true });
	});
	expect(f.rpc).not.toHaveBeenCalled();
	resolve();
	await Promise.all([mutation, delivery]);
	expect(f.rpc).not.toHaveBeenCalled();
});

test("suppresses steering when the turn settles during workspace resolution", async () => {
	const f = await fixture();
	await f.finish();
	f.resolve.mockImplementationOnce(async () => {
		f.settle();
		return f.workspace;
	});
	await f.deliver(result);
	expect(f.rpc).not.toHaveBeenCalled();
});

test("an uncertain RPC is never replayed after reopening the database", async () => {
	const f = await fixture();
	const completion = { ...result, status: "setup-failed", exitCode: null } as const;
	await f.finish(completion);
	f.steer.mockRejectedValueOnce(new Error("Connection lost after delivery"));
	await expect(f.deliver(completion)).rejects.toThrow("agent-unavailable");
	expect(f.steer).toHaveBeenCalledWith({
		threadId: f.record.codexId,
		expectedTurnId: f.job.turnId,
		input: [
			{
				type: "text",
				text: "Remote test job-1 finished with status setup-failed. Exit code unavailable. Use forge_remote_tests.get_logs.",
				text_elements: [],
			},
		],
	});
	const reopened = await f.open();
	await remoteTestCompletionHandler(actor, reopened, f.workflow)(completion);
	expect(f.rpc).toHaveBeenCalledTimes(1);
	expect(await reopened.get(result.threadId, result.jobId)).toMatchObject({
		status: "setup-failed",
		exitCode: null,
		completionDecided: true,
	});
});

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { rename } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import * as files from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import type { AgentOptions, AgentView } from "@forge/contracts/agents";
import { defaultMaxHandoffs } from "@forge/contracts/model-providers";
import {
	ticketCheckpointSchema,
	ticketHistorySchema,
	ticketManualMergeSchema,
	ticketWorkflowSchema,
	ticketChatThreadsSchema,
	type TicketReview,
} from "@forge/contracts/tickets";
import { expect, test, vi } from "vitest";

import { AccountProcess } from "../../src/accounts/account-process.ts";
import { CodexConnection } from "../../src/accounts/codex-connection.ts";
import { AgentExecutionTracker } from "../../src/agents/agent-execution-tracker.ts";
import { AgentService, type ITicketAgents } from "../../src/agents/agent-service.ts";
import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import { CodexAgentClient } from "../../src/codex/codex-agent-client.ts";
import { CodexUsageClient } from "../../src/codex/codex-usage-client.ts";
import { CostService } from "../../src/cost/cost-service.ts";
import { CostStore } from "../../src/cost/cost-store.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { EpicStore } from "../../src/epics/epic-store.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { ModelProviderService } from "../../src/model-providers/model-provider-service.ts";
import { ModelProviderStore } from "../../src/model-providers/model-provider-store.ts";
import { releaseProviderConcurrencyLocks } from "../../src/model-providers/provider-concurrency-locks.ts";
import { GitSnapshotClient } from "../../src/pipelines/git-snapshot-client.ts";
import { GithubActionsClient, type IGithubActionsClient } from "../../src/pipelines/github-actions-client.ts";
import { GithubActionsProvider } from "../../src/pipelines/github-actions-provider.ts";
import { LocalActProvider } from "../../src/pipelines/local-act-provider.ts";
import { PipelineService } from "../../src/pipelines/pipeline-service.ts";
import { PipelineStore } from "../../src/pipelines/pipeline-store.ts";
import { ProjectRouter } from "../../src/projects/project-router.ts";
import { ProjectService } from "../../src/projects/project-service.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { GitDiffClient } from "../../src/repositories/git-diff-client.ts";
import { GitTransport } from "../../src/repositories/git-transport.ts";
import { RepositoryClient } from "../../src/repositories/repository-client.ts";
import { TaskAgentService } from "../../src/task-agents/task-agent-service.ts";
import { TaskAgentStore } from "../../src/task-agents/task-agent-store.ts";
import { BoardSettingsStore } from "../../src/tickets/board-settings-store.ts";
import { completionReportRequirements } from "../../src/tickets/completion-report.ts";
import { TicketDiffService } from "../../src/tickets/ticket-diff-service.ts";
import { TicketHistoryService } from "../../src/tickets/ticket-history-service.ts";
import { TicketHistoryStore } from "../../src/tickets/ticket-history-store.ts";
import { emergencyHandoverSteer, ticketFinalizationPrompt, TicketPrompts } from "../../src/tickets/ticket-prompts.ts";
import { TicketRouter } from "../../src/tickets/ticket-router.ts";
import { TicketService } from "../../src/tickets/ticket-service.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowService } from "../../src/tickets/ticket-workflow-service.ts";
import { providerCapacityCheck, TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";
import { WorkspaceClient } from "../../src/workspaces/workspace-client.ts";
import { WorkspaceDiffClient } from "../../src/workspaces/workspace-diff-client.ts";
import { WorkspaceMergeClient } from "../../src/workspaces/workspace-merge-client.ts";
import { WorkspaceService } from "../../src/workspaces/workspace-service.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

const reportIntro = "End your final answer with exactly one JSON object, without Markdown fences or surrounding prose.";
const reportIncomplete =
	'{"status":"incomplete","remaining":"…","summary":"…"} (remaining is required and must be nonblank text of at most 2,000 characters. summary is optional and must be nonblank text of at most 2,000 characters).';
const reportHandoff =
	'{"status":"handover","handover":"…"} (handover is required and must be nonblank text of at most 1,500 tokens).';
const reportFinish =
	"Report complete only when the full assignment is finished and the required changes are committed. Assess the full assignment even when the latest request is a diagnostic or recovery instruction.";
const reportGuidance =
	"In handover or the next-subtask summary, retain concise progress, next actions, decisions, blockers, and verification results as applicable. Omit code dumps, long logs, and repeated plan text.";
/** Files Git reports between two revisions; the expectation a merged-diff reader must reproduce. */
async function changedFiles(git: GitTransport, repository: string, from: string, to: string) {
	const output = (await git.run(["-C", repository, "diff", "--name-status", "--no-renames", from, to])).trim();
	return output
		? output.split("\n").map((line) => {
				const [status, ...paths] = line.split("\t");
				return { path: paths.join("\t"), status };
			})
		: [];
}
const reportBlock = (nonfinal = false) =>
	[
		reportIntro,
		"Use only the fields shown for your outcome.",
		nonfinal
			? '{"status":"complete","summary":"…"} (summary is required and must be nonblank text of at most 1,500 tokens).'
			: '{"status":"complete","summary":"…"} (summary is optional and must be nonblank text of at most 2,000 characters).',
		reportIncomplete,
		reportHandoff,
		reportFinish,
		"Report handover when a fresh thread should continue, including after research or with uncommitted changes. A commit is optional for handover. Report incomplete and list what remains when work should continue in this thread.",
		reportGuidance,
	].join(" ");
const legacyBlock =
	'End your final answer with exactly one JSON object, without Markdown fences or surrounding prose: {"status":"complete","summary":"Implemented and verified the assignment"} or {"status":"incomplete","remaining":"Still need to finish the integration tests"}. Summary is optional; remaining is required only for incomplete. Text must be nonblank and at most 2,000 characters. Report complete only after finishing your assigned scope and committing the required changes.';
const retryReminder =
	"The previous run may have left partial work in this worktree. Inspect the current changes and commits before continuing.";
const input = (text: string) => [{ type: "text", text, text_elements: [] }];
const reportCorrection = ticketFinalizationPrompt(completionReportRequirements(), false, [
	"The reply does not end with a valid JSON completion report.",
]);
const linkedCI = process.env["FORGE_LINKED_CI_TEST_REPOSITORY"];
const lifecycleTimeout = linkedCI ? 300_000 : 60_000;

test("provider release clears archived reservations and frees provider and agent counts", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		await db.run("CREATE TABLE tickets (id TEXT PRIMARY KEY, archivedAt TEXT, executionSettings TEXT)");
		await db.run("CREATE TABLE ticket_workflows (ticketId TEXT PRIMARY KEY, record TEXT)");
		await db.run("CREATE TABLE agent_threads (record TEXT)");
		const providerId = randomUUID();
		const agentId = randomUUID();
		const record = JSON.stringify({
			phase: "planning",
			reservation: providerId,
			planningProviderSnapshot: { agentId },
			plan: { text: "Keep" },
		});
		await db.run("INSERT INTO tickets VALUES ('active',NULL,NULL),('archived','2020-01-01',NULL)");
		await db.run("INSERT INTO ticket_workflows VALUES ('active',?),('archived',?)", [record, record]);
		const jobs = new TicketWorkflowStore(db);
		expect(await jobs.countReservations(providerId)).toBe(1);
		expect(await jobs.countAgentReservations(agentId)).toBe(1);
		const otherProvider = randomUUID();
		const snapshot = { providerId, agentId, configuration: { kind: "openai" as const }, model: "saved" };
		const taskAgents = {
			async *candidates() {
				yield {
					providerId: otherProvider,
					limit: 1,
					agentLimit: null,
					snapshot: { ...snapshot, providerId: otherProvider, model: "other" },
				};
				yield { providerId, limit: 1, agentLimit: 1, snapshot: { ...snapshot, model: "changed" } };
			},
		} as unknown as ConstructorParameters<typeof TicketWorkflowService>[11];
		const workflow = new TicketWorkflowService(
			jobs,
			{} as ConstructorParameters<typeof TicketWorkflowService>[1],
			{} as ConstructorParameters<typeof TicketWorkflowService>[2],
			{} as ConstructorParameters<typeof TicketWorkflowService>[3],
			{} as ConstructorParameters<typeof TicketWorkflowService>[4],
			new TicketPrompts(),
			new AccessService({ owner: "owner", origin: "https://forge.example" }),
			undefined,
			undefined,
			undefined,
			undefined,
			taskAgents,
		);
		const continuation = {
			ticketId: "next",
			phase: "planning",
			state: "queued",
			plannerId: randomUUID(),
			planningProviderSnapshot: snapshot,
			mergeAttempts: 0,
		};
		const evaluate = async () =>
			Reflect.apply(Reflect.get(workflow, "evaluateAdmission"), workflow, [
				{ username: "owner" },
				{ id: "next", status: "todo" },
				continuation,
				async () => false,
				async () => true,
			]) as Promise<{ next: { reservation?: string; planningProviderSnapshot: unknown }; usable: boolean }>;
		expect((await workflow.serialize(evaluate)).next.reservation).toBeUndefined();
		const release = workflow.serialize(() => releaseProviderConcurrencyLocks(db, providerId));
		const admission = workflow.serialize(evaluate);
		await release;
		expect(await jobs.countReservations(providerId)).toBe(0);
		expect(await jobs.countAgentReservations(agentId)).toBe(0);
		const admitted = await admission;
		expect(admitted.next.reservation).toBe(providerId);
		expect(admitted.next.planningProviderSnapshot).toEqual(snapshot);
		expect(
			await db.all(
				"SELECT json_extract(record,'$.reservation') AS reservation, json_extract(record,'$.plan.text') AS plan FROM ticket_workflows ORDER BY ticketId",
			),
		).toEqual([
			{ reservation: null, plan: "Keep" },
			{ reservation: null, plan: "Keep" },
		]);
	} finally {
		await db.close();
	}
});

test("a verified replacement releases a persisted Backlog reservation before workspace cleanup", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-abandonment-"));
	const open = async () => {
		const db = new SqliteDatabase(join(root, "forge.sqlite"));
		await db.initialize();
		return db;
	};
	let db = await open();
	const owner = { username: "owner" };
	const access = new AccessService({ owner: owner.username, origin: "https://forge.example" });
	const createdAt = new Date().toISOString();
	const project = { id: randomUUID(), name: "Project", status: "ready" as const, createdAt };
	const workspaceId = randomUUID();
	const agentId = randomUUID();
	const providerId = randomUUID();
	const resolveWorkspace = vi.fn(async () => {
		throw new Error("Workspace cannot be resolved");
	});
	const cleanupAbandoned = vi.fn<WorkspaceService["cleanupAbandoned"]>().mockRejectedValue(new Error("Disk busy"));
	const spawn = vi.fn(() => {
		throw new Error("Saved Codex thread cannot be resumed");
	});
	const makeConnection = (containerLifetime?: string) =>
		new CodexConnection({ initialize: async () => {}, spawn }, sleep, undefined, undefined, containerLifetime);
	const coldStart = (connection: CodexConnection) => {
		const records = new AgentThreadStore(db);
		const tickets = new TicketStore(db);
		const jobs = new TicketWorkflowStore(db);
		const agents = new AgentService(
			records,
			new CodexAgentClient(connection, files.realpath, randomUUID),
			{ get: vi.fn(), create: vi.fn(), retry: vi.fn(), resolve: resolveWorkspace, tree: vi.fn() },
			{
				get: async () => project,
				list: async () => [project],
				create: vi.fn(),
				retry: vi.fn(),
				recover: vi.fn(),
			},
			access,
			randomUUID,
			() => new Date(),
			new AgentExecutionTracker(),
		);
		const workflow = new TicketWorkflowService(
			jobs,
			tickets,
			agents,
			{ merge: vi.fn(), isMerged: vi.fn(), reviewBase: vi.fn(), candidate: vi.fn(), base: vi.fn() },
			{ cleanupMerged: vi.fn() },
			new TicketPrompts(),
			access,
			undefined,
			() => "stopped",
			{ cleanupAbandoned },
		);
		return { records, tickets, jobs, agents, workflow, capacity: providerCapacityCheck(jobs, records) };
	};
	const unverified = makeConnection();
	const replacement = makeConnection("replacement-container");
	const rpc = vi.spyOn(replacement, "request");
	let run = coldStart(unverified);
	try {
		const projects = new ProjectStore(db);
		const workspaces = new WorkspaceStore(db);
		await projects.initialize();
		await projects.insert(project);
		await workspaces.initialize();
		await workspaces.insert({
			id: workspaceId,
			projectId: project.id,
			name: "Old work",
			branch: `forge/workspace/${workspaceId}`,
			status: "failed",
			createdAt,
		});
		await run.tickets.initialize();
		await run.records.initialize();
		await run.jobs.initialize();
		const ticket = await run.tickets.insert(
			{ title: "Canceled", description: "", projectId: project.id },
			createdAt,
		);
		await run.records.insert({
			id: agentId,
			projectId: project.id,
			workspaceId,
			managed: true,
			managedRole: "implementation",
			ticketOwnership: { ticketId: ticket.id },
			title: "Canceled execution",
			createdAt,
			status: "uncertain",
			codexId: "unresumable",
			requests: [],
			executionOwner: `previous-container/${randomUUID()}`,
		});
		const plan = { revision: 1, text: "Retained plan" };
		await run.jobs.save({
			ticketId: ticket.id,
			phase: "implementation",
			state: "resetting",
			resetStage: "stopping",
			mergeAttempts: 0,
			abandonment: { workspaceId, implementerId: agentId },
			reservation: providerId,
			plan,
		});
		expect(ticket.status).toBe("backlog");
		await run.agents.seed(owner, (await run.jobs.agentRecoveryThreads()).ticketThreadIds);
		await run.workflow.recover(owner, ticket.id);
		expect(await run.capacity(providerId, 1)).toBe(false);
		expect(cleanupAbandoned).not.toHaveBeenCalled();

		const restart = async () => {
			await run.agents.shutdown();
			await db.close();
			db = await open();
			run = coldStart(replacement);
			await run.records.recover();
			const recovery = await run.jobs.agentRecoveryThreads();
			await run.agents.seed(owner, recovery.ticketThreadIds);
			await run.agents.recover(owner, recovery);
			await run.workflow.recover(owner, ticket.id);
		};
		await restart();
		expect(await run.records.get(agentId)).toMatchObject({ codexId: "unresumable", status: "interrupted" });
		expect(await run.jobs.get(ticket.id)).toMatchObject({ state: "resetting", resetStage: "cleanup", plan });
		expect(await run.capacity(providerId, 1)).toBe(true);
		expect(cleanupAbandoned).toHaveBeenCalledOnce();
		await restart();
		expect(await run.capacity(providerId, 1)).toBe(true);
		expect(cleanupAbandoned).toHaveBeenCalledTimes(2);
		cleanupAbandoned.mockResolvedValue(undefined);
		await run.workflow.recover(owner, ticket.id);
		expect(await run.jobs.get(ticket.id)).toMatchObject({ state: "idle", plan });
		expect(await run.workflow.chatThreads(owner, ticket)).toEqual([
			{ id: agentId, phase: "implementation", createdAt },
		]);
		expect(resolveWorkspace).not.toHaveBeenCalled();
		expect(rpc).not.toHaveBeenCalled();
		expect(spawn).not.toHaveBeenCalled();
	} finally {
		await run.agents.shutdown();
		await unverified.close();
		await replacement.close();
		await db.close();
		await files.rm(root, { recursive: true, force: true });
	}
}, 15_000);

test(
	"real Git, SQLite and controlled app-server execute the ticket lifecycle and recover a committed merge",
	runTicketLifecycle,
	lifecycleTimeout,
);

async function runTicketLifecycle() {
	const root = await files.mkdtemp(join(tmpdir(), "forge-workflow-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	const git = new GitTransport();
	const executable = join(root, "agent-peer");
	await files.writeFile(
		executable,
		`#!${process.execPath}\n${await files.readFile(fileURLToPath(new URL("../fixtures/agent-peer.mjs", import.meta.url)))}`,
		{ mode: 0o700 },
	);
	const connection = new CodexConnection(
		new AccountProcess(
			{
				dataDirectory: root,
				path: process.env["PATH"] ?? "",
				codexExecutable: executable,
				githubExecutable: "gh",
			},
			sleep,
		),
		sleep,
	);
	let agents: AgentService | undefined;
	let usage: CodexUsageClient | undefined;
	let pipelines: PipelineService | undefined;
	let githubGit: GitTransport | undefined;
	try {
		await db.initialize();
		const access = new AccessService({ owner: "owner", origin: "https://forge.example" });
		const owner = { username: "owner" };
		const projectsStore = new ProjectStore(db);
		await projectsStore.initialize();
		const repositories = new RepositoryClient(root, [], files, git);
		const projects = new ProjectService(projectsStore, repositories, access, randomUUID, () => new Date());
		const project = await projects.create(owner, { name: "Project" });
		const other = await projects.create(owner, { name: "Other" });
		const workspaceStore = new WorkspaceStore(db);
		await workspaceStore.initialize();
		const workspaceClient = new WorkspaceClient(root, files, git, repositories);
		const workspaces = new WorkspaceService(
			workspaceStore,
			workspaceClient,
			projects,
			access,
			randomUUID,
			() => new Date(),
			new WorkspaceDiffClient(workspaceClient, git, files, new GitDiffClient(git)),
		);
		const agentStore = new AgentThreadStore(db);
		await agentStore.initialize();
		let pool = new AgentExecutionTracker();
		const costStore = new CostStore(db);
		await costStore.initialize(new Date().toISOString());
		usage = new CodexUsageClient(
			connection,
			(turn) => costStore.save(turn),
			() => new Date(),
			async () => ({ localCurrency: "AUD", monthlyPlanLocal: 30, usdToLocal: 1.44 }),
			async () => {},
		);
		const rpc = vi.spyOn(connection, "request");
		const turns = (offset = 0) =>
			rpc.mock.calls
				.slice(offset)
				.filter(([method]) => method === "turn/start" || method === "turn/steer")
				.map(([method, params]) => [method, params] as const);
		const codexId = async (id: string) => (await agentStore.get(id))!.codexId;
		const expectAssignment = (text: string, nonfinal = false) => {
			expect(text.split(reportIntro)).toHaveLength(2);
			expect(text.endsWith(`\n\n${reportBlock(nonfinal)}`)).toBe(true);
		};
		const turnText = (params: unknown) => (params as { input: { text: string }[] }).input[0]!.text;
		let defaults: Pick<AgentOptions, "defaultModel" | "defaultReasoningEffort"> = {};
		const makeClient = () => {
			const client = new CodexAgentClient(connection, files.realpath, randomUUID, usage);
			const options = client.options.bind(client);
			client.options = async (...args) => ({ ...(await options(...args)), ...defaults });
			return client;
		};
		agents = new AgentService(
			agentStore,
			makeClient(),
			workspaces,
			projects,
			access,
			randomUUID,
			() => new Date(),
			pool,
		);
		const ticketStore = new TicketStore(db);
		await ticketStore.initialize();
		const cost = new CostService(access, ticketStore, costStore, usage, () => new Date());
		const jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const providerStore = new ModelProviderStore(db);
		await providerStore.initialize();
		const catalog = makeClient();
		const providers = new ModelProviderService(providerStore, access, randomUUID, (provider) =>
			catalog.options(undefined, provider),
		);
		const provider = await providers.create(owner, { kind: "openai", name: "OpenAI" });
		const taskAgentStore = new TaskAgentStore(db);
		await taskAgentStore.initialize();
		const taskAgents = new TaskAgentService(taskAgentStore, providers, access, randomUUID, () => 0);
		const agent = await taskAgents.save(owner, {
			name: "Developer",
			models: [{ providerId: provider.id, model: "gpt-5.4", reasoningEffort: "high" }],
		});
		const executionSettings = { plannerAgentId: agent.id, implementerAgentId: agent.id };
		const merges = new WorkspaceMergeClient(workspaces, git);
		const board = new BoardSettingsStore(db);
		await board.initialize();
		const pipelineStore = new PipelineStore(db);
		await pipelineStore.initialize();
		const destination = linkedCI ?? "owner/ticket-ci";
		let dispatch: "running" | "paused" | "stopped" = "running";
		const workflowService = (service: AgentService) =>
			new TicketWorkflowService(
				jobs,
				ticketStore,
				service,
				merges,
				workspaces,
				new TicketPrompts(),
				access,
				undefined,
				() => dispatch,
				workspaces,
				providers,
				taskAgents,
				undefined,
				undefined,
				undefined,
				{
					board,
					pipelines: {
						requiredRun: (id) => pipelines!.requiredRun(id),
						submitRequired: (input) => pipelines!.submitRequired(input),
						requiredDiagnostics: (run) => pipelines!.requiredDiagnostics(run),
					},
					destination: () => ({ repository: destination, revision: 1 }),
					id: randomUUID,
				},
			);
		let workflow = workflowService(agents);
		let tickets = new TicketService(
			ticketStore,
			projectsStore,
			access,
			() => new Date(),
			workflow,
			new EpicStore(db),
		);
		const restart = async () => {
			await agents!.shutdown();
			await agentStore.recover();
			await jobs.initialize();
			pool = new AgentExecutionTracker();
			agents = new AgentService(
				agentStore,
				makeClient(),
				workspaces,
				projects,
				access,
				randomUUID,
				() => new Date(),
				pool,
			);
			const recovery = await jobs.agentRecoveryThreads();
			await agents.seed(owner, recovery.ticketThreadIds);
			await agents.recover(owner, recovery);
			workflow = workflowService(agents);
			tickets = new TicketService(
				ticketStore,
				projectsStore,
				access,
				() => new Date(),
				workflow,
				new EpicStore(db),
			);
			await workflow.recover(owner);
		};
		const ticket = await tickets.create(owner, {
			projectId: project.id,
			title: "Implement search",
			description: "Find files",
			executionSettings,
		});
		const standalone = await Promise.all([1, 2, 3].map((n) => agents!.create(owner, other.id, `Standalone ${n}`)));
		for (const view of standalone) await agents.send(owner, view.thread.id, "Keep working");
		dispatch = "paused";
		await tickets.move(owner, ticket.id, { status: "todo" });
		await workflow.tick(owner);
		expect((await jobs.get(ticket.id))?.plannerId).toBeUndefined();
		expect((await tickets.list(owner)).at(0)).toMatchObject({
			agentStatus: "queued",
			assignee: { name: agent.name, avatarColour: "Coral" },
		});
		await agents.interrupt(owner, standalone[0]!.thread.id);
		dispatch = "paused";
		await workflow.tick(owner);
		expect((await ticketStore.get(ticket.id))?.status).toBe("todo");
		expect((await jobs.get(ticket.id))?.plannerId).toBeUndefined();
		expect((await jobs.get(ticket.id))?.workspaceId).toBeUndefined();
		dispatch = "running";
		const resolve = workspaces.resolve.bind(workspaces);
		expect((await tickets.list(owner)).at(0)?.agentStatus).toBe("queued");
		vi.spyOn(workspaces, "resolve").mockImplementationOnce(async (...args) => {
			dispatch = "stopped";
			return resolve(...args);
		});
		await workflow.tick(owner);
		const preparedPlanner = (await jobs.get(ticket.id))?.plannerId;
		expect(preparedPlanner).toBeDefined();
		expect((await jobs.get(ticket.id))?.executionRepositoryId).toBe(project.id);
		expect((await workspaces.get(owner, (await jobs.get(ticket.id))!.workspaceId!)).projectId).toBe(project.id);
		expect((await ticketStore.get(ticket.id))?.status).toBe("in-progress");
		await restart();
		expect((await ticketStore.get(ticket.id))?.projectId).toBe(project.id);
		expect((await jobs.get(ticket.id))?.executionRepositoryId).toBe(project.id);
		await workflow.tick(owner);
		expect((await ticketStore.get(ticket.id))?.status).toBe("in-progress");
		expect((await jobs.get(ticket.id))?.state).toBe("queued");
		dispatch = "running";
		defaults = { defaultModel: "gpt-5.4", defaultReasoningEffort: "high" };
		await workflow.recover(owner, ticket.id);
		await workflow.tick(owner);
		const planning = (await jobs.get(ticket.id))!;
		const planningCheckout = await workspaces.resolve(owner, planning.workspaceId!);
		await git.run(["-C", planningCheckout.path, "switch", "--detach", "HEAD"]);
		expect(planning.plannerId).toBe(preparedPlanner);
		const planningCall = turns().at(-1)!;
		expect(planningCall).toEqual([
			"turn/start",
			expect.objectContaining({
				threadId: await codexId(planning.plannerId!),
				input: input(turnText(planningCall[1])),
			}),
		]);
		expect(turnText(planningCall[1])).toContain("Return a complete native Markdown plan");
		expect(turnText(planningCall[1])).not.toContain(reportIntro);
		dispatch = "paused";
		const idle = async () => {
			await workflow.tick(owner);
			return (await jobs.get(ticket.id))?.state;
		};
		await expect.poll(idle).toBe("idle");
		expect((await git.run(["-C", planningCheckout.path, "symbolic-ref", "HEAD"])).trim()).toBe(
			`refs/heads/${planningCheckout.workspace.branch}`,
		);
		expect((await jobs.get(ticket.id))?.plan?.revision).toBe(1);
		expect((await jobs.get(ticket.id))?.plan?.structured?.subtasks[1]).toMatchObject({
			number: 2,
			dependencies: "1",
		});
		const next = await tickets.create(owner, {
			projectId: project.id,
			title: "Next",
			description: "Wait for capacity",
			executionSettings,
		});
		await tickets.move(owner, next.id, { status: "todo" });
		dispatch = "running";
		await workflow.tick(owner);
		expect((await ticketStore.get(next.id))?.status).toBe("todo");
		await restart();
		expect((await jobs.get(ticket.id))?.plan?.structured?.subtasks[1]?.files).toBe("src/filter.ts");
		await workflow.tick(owner);
		expect((await ticketStore.get(next.id))?.status).toBe("todo");
		await tickets.archive(owner, next.id);
		const extraChat = await agents.create(owner, other.id, "At board capacity");
		await agents.send(owner, extraChat.thread.id, "Keep working");
		dispatch = "paused";
		expect(turns()).toContainEqual([
			"turn/start",
			expect.objectContaining({
				model: "gpt-5.4",
				effort: "high",
				collaborationMode: {
					mode: "plan",
					settings: { model: "gpt-5.4", reasoning_effort: "high", developer_instructions: null },
				},
			}),
		]);
		defaults = { defaultModel: "gpt-5.4", defaultReasoningEffort: "medium" };
		const { path: retryPath } = planningCheckout;
		const planBeforeRetry = (await jobs.get(ticket.id))!.plan;
		const previousTurn = (await agents.get(owner, planning.plannerId!)).thread.turnId;
		await git.run(["-C", retryPath, "switch", "--detach", "HEAD"]);
		await files.writeFile(join(retryPath, "local-notes"), "Preserve these notes");
		const beforeRejectedRetry = turns().length;
		await workflow.message(owner, (await ticketStore.get(ticket.id))!, "Rejected feedback");
		await workflow.tick(owner);
		expect(await jobs.get(ticket.id)).toMatchObject({
			state: "failed",
			previousTurnId: previousTurn,
			executionError: expect.stringContaining("local changes"),
			plan: planBeforeRetry,
		});
		expect(turns()).toHaveLength(beforeRejectedRetry);
		expect(await files.readFile(join(retryPath, "local-notes"))).toBe("Preserve these notes");
		await files.rm(join(retryPath, "local-notes"));
		const resumedPlanning = await agents.resume(owner, planning.plannerId!);
		expect(resumedPlanning.thread.turnId).toBe(previousTurn);
		expect(resumedPlanning.items.length).toBeGreaterThan(0);
		await workflow.message(owner, (await ticketStore.get(ticket.id))!, "Include filtering");
		dispatch = "stopped";
		await workflow.tick(owner);
		expect((await jobs.get(ticket.id))?.state).toBe("queued");
		dispatch = "paused";
		await workflow.tick(owner);
		await expect.poll(idle).toBe("idle");
		expect((await jobs.get(ticket.id))?.plan?.revision).toBe(2);
		const feedbackCall = turns().at(-1)!;
		expect(feedbackCall[1]).toMatchObject({
			threadId: await codexId(planning.plannerId!),
			input: input(
				turnText(planningCall[1]).replace(
					/^.*?\n\n/,
					"Include filtering\n\nProvide a complete replacement native plan incorporating this feedback.\n\n",
				),
			),
		});
		const revisedPlan = ticketWorkflowSchema.parse(await workflow.get(owner, ticket.id)).plan!;
		expect(revisedPlan.structured?.subtasks.map((task) => task.number)).toEqual([1, 2]);
		expect((await jobs.get(ticket.id))?.plan?.structured?.subtasks[0]?.expectedChanges).toBe(
			"Implement search revision 2",
		);
		expect((await jobs.get(ticket.id))?.plannerId).toBe(planning.plannerId);
		expect(rpc.mock.calls.filter(([method]) => method === "turn/start").at(-1)?.[1]).toMatchObject({
			model: "gpt-5.4",
			effort: "high",
			collaborationMode: { settings: { model: "gpt-5.4", reasoning_effort: "high" } },
		});
		dispatch = "running";
		expect((await tickets.list(owner)).at(0)).toMatchObject({
			status: "in-progress",
			needsAttention: true,
		});
		const { path } = await workspaces.resolve(owner, planning.workspaceId!);
		const diffReader = new TicketDiffService(
			jobs,
			workspaces,
			git,
			new GitDiffClient(git),
			new WorkspaceDiffClient(workspaceClient, git, files, new GitDiffClient(git)),
		);
		const initialDiff = await diffReader.read(owner, ticket);
		expect(initialDiff).toMatchObject({
			status: "ready",
			committed: { status: "available", files: [] },
			staged: { status: "available", files: [] },
			unstaged: { status: "available", files: [] },
			untracked: { status: "available", files: [] },
		});
		await files.writeFile(join(path, "diff-fixture"), "staged\n");
		await git.run(["-C", path, "add", "diff-fixture"]);
		await files.writeFile(join(path, "diff-fixture"), "unstaged\n");
		await files.writeFile(join(path, "diff-untracked"), "untracked\n");
		const before = await git.run(["-C", path, "status", "--porcelain=v1"]);
		const localDiff = await diffReader.read(owner, ticket);
		expect(localDiff).toMatchObject({
			status: "ready",
			staged: { files: [{ path: "diff-fixture", status: "A" }] },
			unstaged: { files: [{ path: "diff-fixture", status: "M" }] },
			untracked: { files: [{ path: "diff-untracked", status: "A" }] },
		});
		expect(await git.run(["-C", path, "status", "--porcelain=v1"])).toBe(before);
		await git.run(["-C", path, "reset", "--", "diff-fixture"]);
		await files.rm(join(path, "diff-fixture"));
		await files.rm(join(path, "diff-untracked"));
		const main = (await git.run(["-C", path, "rev-parse", "main"])).trim();
		await files.writeFile(join(path, "branch-only"), "branch change\n");
		await git.run(["-C", path, "add", "branch-only"]);
		await git.run([
			"-C",
			path,
			"-c",
			"user.name=Owner",
			"-c",
			"user.email=owner@example.com",
			"commit",
			"-m",
			"Branch change",
		]);
		const branchTip = (await git.run(["-C", path, "rev-parse", "HEAD"])).trim();
		const blob = (await git.run(["-C", path, "hash-object", "-w", "--stdin"], "main change\n")).trim();
		const mainTree = (await git.run(["-C", path, "mktree"], `100644 blob ${blob}\tmain-only\n`)).trim();
		const mainTip = (
			await git.run(
				[
					"-C",
					path,
					"-c",
					"user.name=Owner",
					"-c",
					"user.email=owner@example.com",
					"commit-tree",
					mainTree,
					"-p",
					main,
				],
				"Main change\n",
			)
		).trim();
		await git.run(["-C", path, "update-ref", "refs/heads/main", mainTip, main]);
		const refsBefore = await git.run(["-C", path, "show-ref"]);
		const indexBefore = await git.run(["-C", path, "ls-files", "--stage"]);
		const comparison = await diffReader.read(owner, ticket);
		expect(comparison).toMatchObject({
			status: "ready",
			baseSha: main,
			head: branchTip,
			committed: { files: [{ path: "branch-only", status: "A" }] },
		});
		expect(JSON.stringify(comparison)).not.toContain("main-only");
		expect(await git.run(["-C", path, "show-ref"])).toBe(refsBefore);
		expect(await git.run(["-C", path, "ls-files", "--stage"])).toBe(indexBefore);
		expect(await files.readFile(join(path, "branch-only"))).toBe("branch change\n");
		await rename(path, `${path}-hidden`);
		try {
			const retained = await diffReader.read(owner, ticket);
			expect(retained).toMatchObject({
				status: "ready",
				head: branchTip,
				committed: { files: [{ path: "branch-only" }] },
			});
			expect(retained).not.toHaveProperty("staged");
		} finally {
			await rename(`${path}-hidden`, path);
		}
		const branchRef = (await git.run(["-C", path, "symbolic-ref", "HEAD"])).trim();
		await git.run(["-C", path, "update-ref", "-d", branchRef, branchTip]);
		expect(await diffReader.read(owner, ticket)).toEqual({ status: "unavailable", reason: "no-branch" });
		await git.run(["-C", path, "update-ref", branchRef, branchTip]);
		await git.run(["-C", path, "update-ref", "-d", "refs/heads/main", mainTip]);
		expect(await diffReader.read(owner, ticket)).toEqual({ status: "unavailable", reason: "git-unavailable" });
		await git.run(["-C", path, "update-ref", "refs/heads/main", main]);
		await git.run(["-C", path, "reset", "--hard", main]);
		// The concurrent change alters main's content so the ticket branch genuinely diverges from it.
		const concurrentBlob = (
			await git.run(["-C", path, "hash-object", "-w", "--stdin"], "concurrent main change\n")
		).trim();
		const mainEntries = (await git.run(["-C", path, "ls-tree", "-r", "main"])).trim();
		const tree = (
			await git.run(
				["-C", path, "mktree"],
				`${[mainEntries, `100644 blob ${concurrentBlob}\tconcurrent-main`].filter(Boolean).join("\n")}\n`,
			)
		).trim();
		const advanced = (
			await git.run(
				[
					"-C",
					path,
					"-c",
					"user.name=Owner",
					"-c",
					"user.email=owner@example.com",
					"commit-tree",
					tree,
					"-p",
					main,
				],
				"Concurrent main work\n",
			)
		).trim();
		await git.run(["-C", path, "update-ref", "refs/heads/main", advanced, main]);
		await workflow.approve(owner, (await ticketStore.get(ticket.id))!, 2);
		expect((await tickets.list(owner)).at(0)).toMatchObject({ agentStatus: "queued" });
		expect((await tickets.list(owner)).at(0)?.needsAttention).toBeUndefined();
		await restart();
		expect(ticketWorkflowSchema.parse(await workflow.get(owner, ticket.id))).toMatchObject({
			plan: revisedPlan,
			approvedRevision: 2,
		});
		await workflow.tick(owner);
		await expect.poll(idle, { timeout: 10_000 }).toBe("merge-queued");
		const implementerStarts = rpc.mock.calls.filter(
			([method, params]) => method === "turn/start" && JSON.stringify(params).includes("Implement only subtask"),
		);
		expect(implementerStarts).toHaveLength(2);
		const firstSubtaskScope = turnText(implementerStarts[0]![1]);
		const finalSubtaskScope = turnText(implementerStarts[1]![1]);
		expect(firstSubtaskScope).toContain("## Assigned subtask\n\nImplement only subtask 1: Search.");
		expect(finalSubtaskScope).toContain("## Assigned subtask\n\nImplement only subtask 2: Filter.");
		expect(finalSubtaskScope).toContain("Previous subtask summary:\nSearch checkpoint verified");
		for (const scope of [firstSubtaskScope, finalSubtaskScope]) {
			expect(scope).toMatch(/^The approved plan below describes the overall project\./);
			expect(scope).toContain("## Decisions\nUse existing search");
			expect(scope).not.toContain("## Ordered subtasks");
		}
		expectAssignment(firstSubtaskScope, true);
		expectAssignment(finalSubtaskScope);
		// The final subtask runs in a fresh conversation on the same branch.
		expect(implementerStarts[1]![1]).not.toEqual(implementerStarts[0]![1]);
		expect((await tickets.list(owner)).at(0)?.agentStatus).toBeUndefined();
		const implemented = (await jobs.get(ticket.id))!;
		expect(implemented.workspaceId).toBe(planning.workspaceId);
		expect(implemented.implementerId).not.toBe(planning.plannerId);
		await workflow.tick(owner);
		expect(await jobs.get(ticket.id)).toMatchObject({ state: "queued", phase: "rebase", mergeAttempts: 1 });
		await workflow.tick(owner);
		// Lose Forge's in-memory history after the noisy rebase finishes, before observing its result.
		await expect
			.poll(async () => (await agents!.get(owner, implemented.implementerId!)).thread.status)
			.toBe("completed");
		await jobs.save({ ...(await jobs.get(ticket.id))!, state: "uncertain" });
		const rebaseCall = turns().at(-1)!;
		expect(rebaseCall).toEqual([
			"turn/start",
			expect.objectContaining({
				threadId: await codexId(implemented.implementerId!),
				input: input(
					`Rebase this branch onto the latest local main and resolve any conflicts.\n\n${reportBlock()}`,
				),
			}),
		]);
		const beforeReconcile = turns().length;
		await restart();
		expect(turns()).toHaveLength(beforeReconcile);
		expect((await agents!.get(owner, implemented.implementerId!)).truncated).toBe(true);
		for (let attempt = 0; attempt < 3; attempt++) {
			await workflow.tick(owner);
			await expect
				.poll(async () => (await agents!.get(owner, implemented.implementerId!)).thread.status)
				.toBe("completed");
			await workflow.tick(owner);
		}
		expect(await jobs.get(ticket.id)).toMatchObject({ state: "failed", completionFailure: "incomplete" });
		expect(turns().slice(beforeReconcile)).toHaveLength(3);
		for (const [, params] of turns().slice(beforeReconcile)) {
			expect(params).toMatchObject({ threadId: await codexId(implemented.implementerId!) });
			expect(turnText(params)).toContain("You’ve made a start");
		}
		const rebaseThreadId = await codexId(implemented.implementerId!);
		const followUpOffset = rpc.mock.calls.length;
		await workflow.message(owner, (await ticketStore.get(ticket.id))!, "  Review the rebase  ");
		await expect.poll(idle).toBe("failed");
		await workflow.message(owner, (await ticketStore.get(ticket.id))!, "  Verify the rebase  ");
		await restart();
		expect(turns(followUpOffset)).toEqual([
			[
				"turn/start",
				expect.objectContaining({
					threadId: rebaseThreadId,
					input: input("Review the rebase"),
				}),
			],
		]);
		await expect.poll(idle, { timeout: 10_000 }).toBe("merge-queued");
		expect(turns(followUpOffset)).toEqual(
			["Review the rebase", "Verify the rebase", reportCorrection].map((text) => [
				"turn/start",
				expect.objectContaining({ threadId: rebaseThreadId, input: input(text) }),
			]),
		);
		const completed = (await jobs.get(ticket.id))!;
		// Reconstruct services from persisted intent at the Git/SQLite crash boundary.
		expect(completed.state).toBe("merge-queued");
		expect(await merges.isMerged(owner, planning.workspaceId!, completed.resultSha!)).toBe(false);
		const mainBeforeMerge = (await git.run(["-C", path, "rev-parse", "refs/heads/main"])).trim();
		const merge = await merges.merge(owner, planning.workspaceId!, completed.resultSha!);
		expect(merge).toMatchObject({ status: "merged", sha: expect.stringMatching(/^[a-f0-9]{40}$/u) });
		const squashed = merge.sha!;
		// The squash commit is the only new main commit: the branch tree on the previous main tip.
		expect((await git.run(["-C", path, "rev-parse", `${squashed}^`])).trim()).toBe(mainBeforeMerge);
		expect((await git.run(["-C", path, "rev-parse", `${squashed}^{tree}`])).trim()).toBe(
			(await git.run(["-C", path, "rev-parse", `${completed.resultSha}^{tree}`])).trim(),
		);
		// Only the squash commit proves the merge; the branch tip is no longer reachable from main.
		expect(await merges.isMerged(owner, planning.workspaceId!, squashed)).toBe(true);
		expect(await merges.isMerged(owner, planning.workspaceId!, completed.resultSha!)).toBe(false);
		const localFile = join(path, "local-notes.txt");
		await files.writeFile(localFile, "Uncommitted notes");
		await expect(workspaces.cleanupMerged(owner, planning.workspaceId!, completed.resultSha!)).rejects.toThrow(
			"workspace-unavailable",
		);
		expect(await files.readFile(localFile)).toBe("Uncommitted notes");
		await files.rm(localFile);
		const branch = `refs/heads/forge/workspace/${planning.workspaceId}`;
		await git.run([
			"-C",
			path,
			"-c",
			"user.name=Owner",
			"-c",
			"user.email=owner@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"Work after merge",
		]);
		const later = (await git.run(["-C", path, "rev-parse", "HEAD"])).trim();
		await expect(workspaces.cleanupMerged(owner, planning.workspaceId!, completed.resultSha!)).rejects.toThrow(
			"workspace-unavailable",
		);
		expect((await git.run(["-C", path, "rev-parse", branch])).trim()).toBe(later);
		await git.run(["-C", path, "update-ref", branch, completed.resultSha!, later]);
		await restart();
		await workflow.tick(owner);
		expect((await ticketStore.get(ticket.id))?.status).toBe("done");
		// The automatic merge's committed Done transition queued exactly one nested Docker reset.
		expect(await jobs.pendingDockerResets()).toEqual([ticket.id]);
		// The automatic merge records exactly one Merged child under the Done visit.
		const lifecycleEvents = (await new TicketHistoryStore(db).read(ticket.id)).events;
		expect(lifecycleEvents.filter(({ type }) => type === "merged")).toHaveLength(1);
		expect(lifecycleEvents.find(({ type }) => type === "merged")).toMatchObject({ status: "done" });
		// Every implementation work row settles: a finished lifecycle leaves no spinning attempt.
		const workRows = lifecycleEvents.filter(({ type }) =>
			["implementing", "implementing-subtask", "rebasing"].includes(type),
		);
		expect(workRows.length).toBeGreaterThan(0);
		expect(workRows.filter(({ outcome }) => outcome === "working")).toEqual([]);
		expect(workRows.some(({ type, outcome }) => type === "implementing-subtask" && outcome === "completed")).toBe(
			true,
		);
		expect(workRows.some(({ type }) => type === "rebasing")).toBe(true);
		expect((await jobs.get(ticket.id))?.resultSha).toBe(completed.resultSha);
		expect((await jobs.get(ticket.id))?.mergedSha).toBe(squashed);
		const repository = join(root, "repositories", `${project.id}.git`);
		expect((await git.run(["-C", repository, "rev-parse", "main"])).trim()).toBe(squashed);
		expect(await git.run(["-C", repository, "branch", "--list", `forge/workspace/${planning.workspaceId}`])).toBe(
			"",
		);
		await expect(files.lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
		expect(await workspaces.get(owner, planning.workspaceId!)).toMatchObject({ status: "archived" });
		// The Done-ticket diff survives the deleted branch ref: squash commit vs its parent.
		expect(await diffReader.read(owner, ticket)).toMatchObject({
			status: "ready",
			branch: null,
			baseSha: mainBeforeMerge,
			head: squashed,
			committed: { status: "available", files: await changedFiles(git, repository, mainBeforeMerge, squashed) },
		});
		await restart();
		const history = await agents!.resume(owner, implemented.implementerId!);
		expect(history.thread.status).toBe("completed");
		expect(history.items.some((item) => item.role === "assistant")).toBe(true);
		expect(history.contextWindow).toEqual({ used: 1100, max: 128000 });
		expect(await agents!.list(owner, project.id)).toEqual([]);
		const archived = await tickets.archive(owner, ticket.id);
		await expect.poll(async () => (await cost.read(owner)).totals.input).toBe(15000);
		const recorded = await cost.read(owner);
		expect(recorded.phases.filter(({ turns }) => turns).map(({ phase, turns }) => [phase, turns])).toEqual([
			["planning", 2],
			["implementation", 2],
			["rebase", 7],
			["chat", 4],
		]);
		expect(recorded.tickets.at(0)).toMatchObject({
			id: ticket.id,
			archivedAt: archived.archivedAt,
			cached: 5500,
			incomplete: { api: 0 },
		});
		expect(recorded.tickets.at(0)?.apiUsd).toBeCloseTo(0.02875);
		expect(recorded.limits?.windows.at(0)).toMatchObject({ minutes: 300, usedPercent: 40 });
		expect((await cost.read(owner)).phases.map(({ phase }) => phase)).toContain("chat");

		const returning = await tickets.create(owner, {
			projectId: project.id,
			title: "Restart cleanly",
			description: "Current scope",
			executionSettings,
		});
		await tickets.move(owner, returning.id, { status: "todo" });
		await workflow.tick(owner);
		await expect
			.poll(async () => {
				await workflow.tick(owner);
				return (await jobs.get(returning.id))?.plan?.revision;
			})
			.toBe(1);
		const old = (await jobs.get(returning.id))!;
		const oldPath = (await workspaces.resolve(owner, old.workspaceId!)).path;
		await files.writeFile(join(oldPath, "dirty-notes.txt"), "Discard on return");
		await expect
			.poll(async () => (await cost.read(owner)).tickets.find(({ id }) => id === returning.id)?.turns)
			.toBe(1);
		const beforeReturn = (await cost.read(owner)).tickets.find(({ id }) => id === returning.id)!;
		await tickets.move(owner, returning.id, { status: "backlog" });
		await workflow.recover(owner, returning.id);
		expect(await jobs.get(returning.id)).toMatchObject({ state: "idle", plan: old.plan });
		await expect(files.lstat(oldPath)).rejects.toMatchObject({ code: "ENOENT" });
		expect((await workspaces.get(owner, old.workspaceId!)).status).toBe("archived");
		await restart();
		expect((await jobs.get(returning.id))?.plan).toEqual(old.plan);
		expect((await cost.read(owner)).tickets.find(({ id }) => id === returning.id)).toEqual({
			...beforeReturn,
			status: "backlog",
		});
		const calls = rpc.mock.calls.filter(([method]) => method === "turn/start").length;
		await tickets.move(owner, returning.id, { status: "todo" });
		await workflow.tick(owner);
		const fresh = (await jobs.get(returning.id))!;
		expect(fresh).toMatchObject({ phase: "implementation", state: "running", approvedRevision: 1 });
		expect(fresh.workspaceId).not.toBe(old.workspaceId);
		expect(fresh.implementerId).not.toBe(old.plannerId);
		// A fresh ticket branches from the squashed main tip, not from the deleted ticket branch.
		expect(fresh.baseSha).toBe(squashed);
		expect(rpc.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(calls + 1);
		await tickets.move(owner, returning.id, { status: "backlog" });
		await workflow.recover(owner, returning.id);
		const usageBeforeClear = (await cost.read(owner)).tickets.find(({ id }) => id === returning.id);
		await workflow.clearPlan(owner, (await ticketStore.get(returning.id))!);
		expect((await jobs.get(returning.id))?.plan).toBeUndefined();
		expect((await cost.read(owner)).tickets.find(({ id }) => id === returning.id)).toEqual(usageBeforeClear);
		const prepare = workspaceClient.prepare.bind(workspaceClient);
		const partialOffset = rpc.mock.calls.length;
		const partial = await tickets.create(owner, {
			projectId: project.id,
			title: "Partial work",
			description: "TASK84_CONTROLLED",
			executionSettings: { ...executionSettings, skipPlanning: true },
		});
		const beforePartial = (await git.run(["-C", repository, "rev-parse", "main"])).trim();
		await tickets.move(owner, partial.id, { status: "todo" });
		await workflow.tick(owner);
		const partialJob = (await jobs.get(partial.id))!;
		await expect
			.poll(
				async () => {
					await workflow.tick(owner);
					return (await jobs.get(partial.id))?.incompleteRetry?.pendingSourceTurnId;
				},
				{ timeout: 10000 },
			)
			.toBeTruthy();
		await restart();
		await expect
			.poll(
				async () => {
					await workflow.tick(owner);
					return (await jobs.get(partial.id))?.completionFailure;
				},
				{ timeout: 10000 },
			)
			.toBe("incomplete");
		expect((await ticketStore.get(partial.id))?.status).toBe("in-progress");
		expect((await git.run(["-C", repository, "rev-parse", "main"])).trim()).toBe(beforePartial);
		const verdict = turns(partialOffset).find(
			([method, params]) => method === "turn/start" && turnText(params) === reportCorrection,
		);
		const initialPartial = turns(partialOffset).find(
			([method, params]) => method === "turn/start" && JSON.stringify(params).includes("TASK84_CONTROLLED"),
		);
		expect(initialPartial).toBeDefined();
		expect(verdict?.[1]).toMatchObject({ threadId: (initialPartial![1] as { threadId: string }).threadId });
		expect((await jobs.get(partial.id))?.implementerId).toBe(partialJob.implementerId);
		expect(verdict?.[1]).toMatchObject({ input: input(reportCorrection) });
		const continuations = turns(partialOffset).filter(([, params]) =>
			turnText(params).startsWith("You’ve made a start"),
		);
		expect(continuations).toHaveLength(3);
		for (const [, params] of continuations)
			expect(params).toMatchObject({ threadId: await codexId(partialJob.implementerId!) });
		expectAssignment(turnText(initialPartial![1]));
		const beforeFollowUp = rpc.mock.calls.length;
		await workflow.message(owner, (await ticketStore.get(partial.id))!, "  Finish the integration  ");
		await restart();
		expect(turns(beforeFollowUp)).toEqual([]);
		await expect
			.poll(
				async () => {
					await workflow.tick(owner);
					return (await ticketStore.get(partial.id))?.status;
				},
				{ timeout: 10000 },
			)
			.toBe("done");
		expect(turns(beforeFollowUp)).toEqual([
			[
				"turn/start",
				expect.objectContaining({
					threadId: await codexId(partialJob.implementerId!),
					input: input("Finish the integration"),
				}),
			],
		]);
		await providers.update(owner, provider.id, { compactionThresholdTokens: 8000 });
		const contextRpcStart = rpc.mock.calls.length;
		const contextTicket = await tickets.create(owner, {
			projectId: project.id,
			title: "Context handoff",
			description: "TASK67_CONTROLLED",
			executionSettings: { ...executionSettings, skipPlanning: true },
		});
		await tickets.move(owner, contextTicket.id, { status: "todo" });
		await workflow.tick(owner);
		const initialContextJob = (await jobs.get(contextTicket.id))!;
		await expect
			.poll(
				async () => {
					await workflow.tick(owner);
					return (await ticketStore.get(contextTicket.id))?.status;
				},
				{ timeout: 10000 },
			)
			.toBe("done");
		const successor = (await jobs.get(contextTicket.id))!;
		expect(successor.workspaceId).toBe(initialContextJob.workspaceId);
		expect(successor.implementerId).not.toBe(initialContextJob.implementerId);
		expect(successor.implementationProviderSnapshot).toEqual(initialContextJob.implementationProviderSnapshot);
		const contextCalls = rpc.mock.calls.slice(contextRpcStart);
		const steers = contextCalls.filter(([method]) => method === "turn/steer");
		expect(steers).toHaveLength(1);
		expect(steers[0]?.[1]).toMatchObject({
			expectedTurnId: initialContextJob.turnId,
			input: [{ type: "text", text: emergencyHandoverSteer(false) }],
		});
		expect(contextCalls.filter(([method]) => method === "turn/start")).toHaveLength(2);
		const handoverCall = rpc.mock.calls.find(
			([method, params]) => method === "turn/start" && JSON.stringify(params).includes("Finish controlled work"),
		);
		expect(JSON.stringify(handoverCall)).toContain("TASK67_CONTROLLED");
		const contextText = turnText(turns(contextRpcStart)[0]![1]);
		expectAssignment(contextText);
		const contextThreadId = await codexId(initialContextJob.implementerId!);
		expect(turns(contextRpcStart)).toEqual([
			["turn/start", expect.objectContaining({ threadId: contextThreadId, input: input(contextText) })],
			[
				"turn/steer",
				{
					threadId: contextThreadId,
					expectedTurnId: initialContextJob.turnId,
					input: input(emergencyHandoverSteer(false)),
				},
			],
			[
				"turn/start",
				expect.objectContaining({
					threadId: await codexId(successor.implementerId!),
					input: input(
						contextText.replace(
							reportBlock(),
							`Handover:\nFinish controlled work\n\nInspect the current changes and commits before continuing.\n\n${reportBlock()}`,
						),
					),
				}),
			],
		]);
		const startTicket = async (
			description: string,
			workflowPreset: "planner-implementer" | "planner-subtasks" | "one-shot",
			reviewEnabled = false,
		) => {
			const item = await tickets.create(owner, {
				projectId: project.id,
				title: description,
				description,
				executionSettings: {
					...executionSettings,
					workflowPreset,
					...(reviewEnabled && { reviewEnabled, reviewerAgentId: agent.id }),
				},
			});
			await tickets.move(owner, item.id, { status: "todo" });
			await workflow.tick(owner);
			return item.id;
		};
		const pollJob = async (id: string) => {
			await workflow.tick(owner);
			return jobs.get(id);
		};
		const assertQuiet = async () => {
			const count = turns().length;
			await restart();
			await workflow.tick(owner);
			await workflow.recover(owner);
			expect(turns()).toHaveLength(count);
		};

		const singleOffset = rpc.mock.calls.length;
		const singleId = await startTicket("TASK94_SINGLE", "planner-implementer");
		await expect.poll(() => pollJob(singleId)).toMatchObject({ phase: "planning", state: "idle" });
		const single = (await jobs.get(singleId))!;
		expect(single.plan?.structured?.subtasks).toEqual([]);
		const singlePrompt = turnText(turns(singleOffset)[0]![1]);
		expect(singlePrompt).toContain("Return a complete native Markdown plan");
		expect(singlePrompt).not.toMatch(/Ordered subtasks|exactly one JSON object/);
		await expect(workflow.approve(owner, (await ticketStore.get(singleId))!, 2)).rejects.toThrow("ticket-conflict");
		expect(turns(singleOffset)).toEqual([
			[
				"turn/start",
				expect.objectContaining({
					threadId: await codexId(single.plannerId!),
					input: input(singlePrompt),
				}),
			],
		]);
		await workflow.approve(owner, (await ticketStore.get(singleId))!, 1);
		await expect
			.poll(async () => {
				await pollJob(singleId);
				return (await ticketStore.get(singleId))!.status;
			})
			.toBe("done");
		expectAssignment(turnText(turns(singleOffset)[1]![1]));
		expect(turns(singleOffset)).toHaveLength(2);

		const invalidOffset = rpc.mock.calls.length;
		const invalidId = await startTicket("TASK94_INVALID", "one-shot");
		await expect
			.poll(() => pollJob(invalidId))
			.toMatchObject({ state: "failed", completionFailure: "invalid-report" });
		const invalid = (await jobs.get(invalidId))!;
		const invalidThreadId = await codexId(invalid.implementerId!);
		await assertQuiet();
		expect(turns(invalidOffset)).toEqual([
			["turn/start", expect.objectContaining({ threadId: invalidThreadId })],
			["turn/start", expect.objectContaining({ threadId: invalidThreadId, input: input(reportCorrection) })],
			["turn/start", expect.objectContaining({ threadId: invalidThreadId, input: input(reportCorrection) })],
		]);
		await workflow.message(owner, (await ticketStore.get(invalidId))!, "  $review Finish after invalid  ");
		await expect
			.poll(async () => {
				await pollJob(invalidId);
				return (await ticketStore.get(invalidId))!.status;
			})
			.toBe("done");
		expect(turns(invalidOffset)).toHaveLength(4);
		expect(turns(invalidOffset)[3]).toEqual([
			"turn/start",
			expect.objectContaining({
				threadId: invalidThreadId,
				input: [
					...input("$review Finish after invalid"),
					{ type: "skill", name: "review", path: "/skills/review/SKILL.md" },
				],
			}),
		]);

		const legacyOffset = rpc.mock.calls.length;
		const legacyId = await startTicket("TASK94_LOW", "one-shot");
		await expect.poll(() => pollJob(legacyId)).toMatchObject({ state: "failed", contextFailure: "headroom" });
		const legacy = (await jobs.get(legacyId))!;
		await jobs.save({
			...legacy,
			context: {
				...legacy.context!,
				prompt: `Recover legacy work\n\n${legacyBlock}\n\n${reportBlock(true)}`,
				handover: "Retain the checkpoint",
			},
		});
		await assertQuiet();
		await workflow.message(owner, (await ticketStore.get(legacyId))!, `  Recover legacy work\n\n${legacyBlock}  `);
		await restart();
		expect(turns(legacyOffset).map(([method]) => method)).toEqual(["turn/start", "turn/steer"]);
		await workflow.tick(owner);
		const legacyAssignment = `Implement ${legacyId} TASK94_LOW and commit the changes on this worktree branch.\n\nTASK94_LOW`;
		expect((await jobs.get(legacyId))?.context?.prompt).toBe(legacyAssignment);
		await expect
			.poll(async () => {
				await pollJob(legacyId);
				return (await ticketStore.get(legacyId))!.status;
			})
			.toBe("done");
		const legacyRetry = (await jobs.get(legacyId))!;
		expect(legacyRetry).toMatchObject({
			workspaceId: legacy.workspaceId,
			implementationProviderSnapshot: legacy.implementationProviderSnapshot,
		});
		expect(legacyRetry.implementerId).not.toBe(legacy.implementerId);
		expect(turns(legacyOffset).at(-1)).toEqual([
			"turn/start",
			expect.objectContaining({
				threadId: await codexId(legacyRetry.implementerId!),
				input: input(
					`${legacyAssignment}\n\n${retryReminder}\n\nRecovery instruction:\nRecover legacy work\n\nHandover:\nRetain the checkpoint\n\n${reportBlock()}`,
				),
			}),
		]);
		await assertQuiet();

		const orderedPlanningOffset = rpc.mock.calls.length;
		const orderedId = await startTicket("TASK94_ORDERED Ordered recovery", "planner-subtasks", true);
		await expect.poll(() => pollJob(orderedId)).toMatchObject({ phase: "planning", state: "idle" });
		const orderedPlanning = turns(orderedPlanningOffset);
		expect(orderedPlanning).toHaveLength(1);
		expect(turnText(orderedPlanning[0]![1])).toMatch(
			/Return a complete native Markdown plan.*Under Ordered subtasks/,
		);
		expect(turnText(orderedPlanning[0]![1])).not.toContain(reportIntro);
		const orderedOffset = rpc.mock.calls.length;
		await workflow.approve(owner, (await ticketStore.get(orderedId))!, 1);
		await workflow.tick(owner);
		await expect
			.poll(async () => {
				await workflow.tick(owner);
				return (await jobs.get(orderedId))?.subtaskIndex;
			})
			.toBe(1);
		await workflow.tick(owner);
		const ordered = (await jobs.get(orderedId))!;
		const orderedThread = await codexId(ordered.implementerId!);
		const firstScope = turnText(turns(orderedOffset)[0]![1]);
		expect(firstScope).toContain("## Assigned subtask\n\nImplement only subtask 1: Search.");
		expect(firstScope).not.toContain("Add filtering");
		expectAssignment(firstScope, true);
		const secondScope = turnText(turns(orderedOffset)[1]![1]);
		expect(secondScope).toContain("## Assigned subtask\n\nImplement only subtask 2: Filter.");
		expect(secondScope).not.toContain("Implement search revision");
		for (const scope of [firstScope, secondScope]) {
			expect(scope).toMatch(/^The approved plan below describes the overall project\./);
			expect(scope).toContain("## Decisions\nUse existing search");
			expect(scope).not.toContain("## Ordered subtasks");
		}
		expect(secondScope).toContain("Previous subtask summary:\nSearch checkpoint verified");
		expectAssignment(secondScope);
		const steeringOffset = rpc.mock.calls.length;
		const orderedTicket = (await ticketStore.get(orderedId))!;
		const orderedRows = await workflow.chatThreads(owner, orderedTicket);
		expect(orderedRows.filter(({ phase }) => phase === "implementation").map(({ subtask }) => subtask)).toEqual([
			{ revision: 1, number: 1, title: "Search" },
			{ revision: 1, number: 2, title: "Filter" },
		]);
		await expect(workflow.message(owner, orderedTicket, "Stale", "old-turn")).rejects.toThrow("ticket-conflict");
		await workflow.message(owner, orderedTicket, "  $review the changes  ", ordered.turnId);
		expect(await workflow.chatThreads(owner, orderedTicket)).toEqual(orderedRows);
		await expect.poll(async () => (await agents!.get(owner, ordered.implementerId!)).thread.status).toBe("waiting");
		await expect(workflow.message(owner, orderedTicket, "Waiting", ordered.turnId)).rejects.toThrow(
			"agent-conflict",
		);
		await workflow.tick(owner);
		await workflow.tick(owner);
		expect(turns(steeringOffset)).toEqual([
			[
				"turn/steer",
				{
					threadId: orderedThread,
					expectedTurnId: ordered.turnId,
					input: [
						...input("$review the changes"),
						{ type: "skill", name: "review", path: "/skills/review/SKILL.md" },
					],
				},
			],
		]);
		const pending = (await agents!.get(owner, ordered.implementerId!)).requests[0]!;
		await agents!.reply(owner, ordered.implementerId!, { requestId: pending.id, decision: "accept" });
		await expect.poll(() => pollJob(orderedId)).toMatchObject({ state: "failed", contextFailure: "headroom" });
		expect(turns(steeringOffset).map(([method]) => method)).toEqual(["turn/steer", "turn/steer"]);
		expect(turns(steeringOffset)[1]![1]).toMatchObject({
			threadId: orderedThread,
			expectedTurnId: ordered.turnId,
		});
		await assertQuiet();
		const orderedRetryOffset = rpc.mock.calls.length;
		await workflow.message(owner, orderedTicket, `  Recover ordered work\n\n${reportBlock(true)}  `);
		await restart();
		expect(turns(orderedRetryOffset)).toEqual([]);
		await workflow.tick(owner);
		const orderedRetry = (await jobs.get(orderedId))!;
		expect(orderedRetry).toMatchObject({
			workspaceId: ordered.workspaceId,
			subtaskIndex: 1,
			implementationProviderSnapshot: ordered.implementationProviderSnapshot,
		});
		expect(orderedRetry.implementerId).not.toBe(ordered.implementerId);
		expect(turns(orderedRetryOffset)).toEqual([
			[
				"turn/start",
				expect.objectContaining({
					threadId: await codexId(orderedRetry.implementerId!),
					input: input(
						secondScope.replace(
							"Previous subtask summary:",
							`${retryReminder}\n\nRecovery instruction:\nRecover ordered work\n\nPrevious subtask summary:`,
						),
					),
				}),
			],
		]);
		expect(orderedRetry.context?.prompt).not.toContain(reportIntro);
		expect(
			turns(orderedOffset).filter(([, params]) => turnText(params).startsWith("Review the committed changes")),
		).toHaveLength(0);
		await expect
			.poll(async () => {
				await pollJob(orderedId);
				return (await ticketStore.get(orderedId))!.status;
			})
			.toBe("done");
		const reviewed = (await jobs.get(orderedId))!;
		expect(reviewed).toMatchObject({
			subtaskIndex: 1,
			workspaceCleaned: true,
			review: {
				outcome: "approve",
				candidateSha: reviewed.resultSha,
				reviewAreas: { correctness: { score: 95 } },
			},
		});
		const reviewTurns = turns(orderedOffset).filter(([, params]) =>
			turnText(params).startsWith("Review the committed changes"),
		);
		expect(reviewTurns).toHaveLength(1);
		// Settlement clears the workflow's reviewer slot, so resolve the retired thread through the store.
		const reviewThread = (await agentStore.listTicketThreads(orderedId, [])).find(
			(record) => record.codexId === (reviewTurns[0]![1] as { threadId: string }).threadId,
		);
		expect(reviewThread).toMatchObject({ managed: true, managedRole: "code-review" });
		const settledRows = await workflow.chatThreads(owner, (await ticketStore.get(orderedId))!);
		expect(settledRows.filter(({ phase }) => phase === "code-review").map(({ id }) => id)).toEqual([
			reviewThread!.id,
		]);
		const previewRows = ticketChatThreadsSchema.parse(
			await workflow.chatThreads(owner, (await ticketStore.get(orderedId))!, true),
		);
		expect(previewRows.find(({ id }) => id === reviewThread!.id)).toMatchObject({
			status: "completed",
			preview: expect.arrayContaining([expect.objectContaining({ role: "assistant" })]),
		});
		expect(turnText(reviewTurns[0]![1])).toContain(
			`base ${reviewed.review!.baseSha} to candidate ${reviewed.resultSha}`,
		);
		await assertQuiet();
		expect(await workflow.chatThreads(owner, (await ticketStore.get(orderedId))!)).toEqual(settledRows);
		for (const [mode, failure] of [
			["REPORT", undefined],
			["UNKNOWN", "telemetry"],
			["DIRTY", undefined],
			["NO_PROGRESS", undefined],
			["AMBIGUOUS", undefined],
		] as const) {
			const offset = rpc.mock.calls.length;
			const id = await startTicket(`TASK94_CHECKPOINT_${mode}`, "one-shot");
			const initial = (await jobs.get(id))!;
			const threadId = await codexId(initial.implementerId!);
			if (mode === "DIRTY") {
				await expect.poll(() => pollJob(id)).toMatchObject({ state: "queued", context: { stage: "report" } });
				const { path } = await workspaces.resolve(owner, initial.workspaceId!);
				expect(await git.run(["-C", path, "status", "--porcelain"])).toContain("?? handover.txt");
			}
			if (failure) {
				await expect.poll(() => pollJob(id)).toMatchObject({ state: "failed", contextFailure: failure });
			} else if (mode === "REPORT" || mode === "DIRTY" || mode === "NO_PROGRESS") {
				await expect
					.poll(async () => {
						await pollJob(id);
						return (await ticketStore.get(id))!.status;
					})
					.toBe("done");
			} else {
				await pollJob(id);
			}
			await assertQuiet();
			const actual = turns(offset);
			expect(actual.map(([method]) => method)).toEqual(
				mode === "DIRTY"
					? ["turn/start", "turn/steer", "turn/start", "turn/start"]
					: mode === "REPORT" || mode === "NO_PROGRESS"
						? ["turn/start", "turn/steer", "turn/start"]
						: ["turn/start", "turn/steer"],
			);
			expect(actual[1]![1]).toMatchObject({ threadId, expectedTurnId: initial.turnId });
			if (mode === "REPORT" || mode === "DIRTY")
				expect(actual[2]![1]).toMatchObject({
					threadId,
					input: input(
						ticketFinalizationPrompt(completionReportRequirements(false, true), true, [
							"The completion report is missing.",
						]),
					),
				});
			if (mode === "NO_PROGRESS" || mode === "DIRTY") {
				const successor = (await jobs.get(id))!;
				expect(successor.implementerId).not.toBe(initial.implementerId);
				expect(successor.workspaceId).toBe(initial.workspaceId);
				expect(turnText(actual.at(-1)![1])).toContain("Handover:\nFinish controlled work");
			}
			if (mode === "AMBIGUOUS") {
				await agents!.interrupt(owner, initial.implementerId!);
				await pollJob(id);
			}
			if (failure || mode === "AMBIGUOUS") {
				await tickets.move(owner, id, { status: "backlog" });
				await workflow.recover(owner, id);
			}
		}
		for (const stage of ["before", "after"] as const) {
			const failedTicket = await tickets.create(owner, {
				projectId: project.id,
				title: `Setup failure ${stage}`,
				description: "",
				executionSettings,
			});
			vi.spyOn(workspaceClient, "prepare").mockImplementationOnce(async (record) => {
				if (stage === "after") await prepare(record);
				throw new Error("Preparation failed");
			});
			await tickets.move(owner, failedTicket.id, { status: "todo" });
			await workflow.tick(owner);
			const failedJob = (await jobs.get(failedTicket.id))!;
			expect(failedJob).toMatchObject({ state: "setup-failed", workspaceId: expect.any(String) });
			expect(failedJob.plannerId).toBeUndefined();
			await tickets.move(owner, failedTicket.id, { status: "backlog" });
			await workflow.recover(owner, failedTicket.id);
			expect((await jobs.get(failedTicket.id))?.state).toBe("idle");
			expect((await workspaces.get(owner, failedJob.workspaceId!)).status).toBe("archived");
			await expect(files.lstat(join(root, "worktrees", failedJob.workspaceId!))).rejects.toMatchObject({
				code: "ENOENT",
			});
		}
		const workflowPath = ".github/workflows/forge-required-check.yml";
		const seed = join(root, "ci-seed");
		await git.run(["-C", repository, "worktree", "add", "--detach", seed, "main"]);
		await files.mkdir(join(seed, ".github/workflows"), { recursive: true });
		await files.writeFile(
			join(seed, workflowPath),
			[
				"name: Forge required check",
				"on:",
				"  push:",
				"    branches: ['forge-ci/**']",
				"permissions:",
				"  contents: read",
				"jobs:",
				"  verify:",
				"    runs-on: ubuntu-latest",
				"    steps:",
				"      - uses: actions/checkout@v4",
				"      - name: Verify repair",
				"        run: grep -qx passing required-check.txt",
				"",
			].join("\n"),
		);
		await git.run(["-C", seed, "add", workflowPath]);
		await git.run([
			"-C",
			seed,
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.test",
			"commit",
			"-m",
			"Add required workflow",
		]);
		const seedSha = (await git.run(["-C", seed, "rev-parse", "HEAD"])).trim();
		await git.run(["-C", repository, "update-ref", "refs/heads/main", seedSha]);
		await git.run(["-C", repository, "worktree", "remove", seed]);
		const mainSha = () => git.run(["-C", repository, "rev-parse", "main"]).then((sha) => sha.trim());
		await board.saveProject(project.id, workflowPath);
		const snapshots = new GitSnapshotClient(root, git, files, repositories);
		const pushes: Array<{ branch: string; commit: string }> = [];
		const peer: IGithubActionsClient = {
			check: async () => {},
			read: async (path, schema) => {
				const url = new URL(path, "https://api.github.com/");
				const index = Number(/\/runs\/(\d+)/u.exec(url.pathname)?.[1] ?? pushes.length);
				const pushed = pushes[index - 1]!;
				const conclusion = index === 1 ? "failure" : "success";
				const status = { status: "completed", conclusion };
				const observed = {
					...status,
					id: index,
					run_attempt: 1,
					path: workflowPath,
					event: "push",
					head_branch: pushed.branch,
					head_sha: pushed.commit,
					repository: { full_name: destination },
				};
				return schema.parse(
					url.pathname.endsWith("/jobs")
						? {
								total_count: 1,
								jobs: [
									{
										...status,
										id: index,
										name: "verify",
										steps: [{ ...status, name: "Verify repair", number: 1 }],
									},
								],
							}
						: { total_count: 1, workflow_runs: [observed] },
				);
			},
		};
		const linkedDirectory = process.env["FORGE_LINKED_CI_DATA_DIRECTORY"] ?? "/data";
		const processes = new AccountProcess(
			{
				dataDirectory: linkedDirectory,
				path: process.env["PATH"] ?? "",
				codexExecutable: executable,
				githubExecutable: "gh",
			},
			sleep,
		);
		if (linkedCI) {
			await processes.initialize();
			githubGit = new GitTransport(sleep, { githubConfigDirectory: join(linkedDirectory, "github") });
		}
		const now = () => new Date();
		const github = new GithubActionsProvider(
			root,
			githubGit ?? {
				run: async (args) => {
					const [commit, ref] = args.at(-1)!.split(":") as [string, string];
					pushes.push({ commit, branch: ref.slice("refs/heads/".length) });
					return `*\t${commit}:${ref}\t[new branch]\n`;
				},
			},
			linkedCI ? new GithubActionsClient(processes, fetch, sleep, now) : peer,
			pipelineStore,
			now,
			sleep,
		);
		pipelines = new PipelineService(
			projects,
			pipelineStore,
			snapshots,
			new LocalActProvider(
				snapshots,
				{
					available: async () => {
						throw new Error("Unexpected local pipeline");
					},
					run: async () => {
						throw new Error("Unexpected local pipeline");
					},
					cleanup: async () => {},
				},
				now,
			),
			randomUUID,
			now,
			sleep,
			linkedCI ? 120_000 : undefined,
			{
				provider: () => ({ kind: "github-actions", repository: destination }),
				github,
				snapshots,
			},
		);
		const checkTicket = await startTicket("TASK118_REQUIRED_CHECK", "one-shot");
		await expect
			.poll(() => pollJob(checkTicket))
			.toMatchObject({ state: "merge-queued", resultSha: expect.any(String) });
		const firstCandidate = (await jobs.get(checkTicket))!.resultSha;
		expect(await mainSha()).toBe(seedSha);
		await expect
			.poll(() => pollJob(checkTicket), { timeout: linkedCI ? 120_000 : 5000 })
			.toMatchObject({
				state: "queued",
				ciRepairAttempts: 1,
			});
		const failedRunId = (await jobs.get(checkTicket))!.mergeCheck!.runId!;
		expect(await mainSha()).toBe(seedSha);
		const initialRepair = turns().length;
		await restart();
		expect(turns()).toHaveLength(initialRepair);
		await expect
			.poll(
				async () => {
					await pollJob(checkTicket);
					return (await ticketStore.get(checkTicket))?.status;
				},
				{ timeout: linkedCI ? 120_000 : 5000 },
			)
			.toBe("done");
		expect(turns()).toHaveLength(initialRepair + 1);
		expect(turnText(turns().at(-1)![1])).toContain(failedRunId);
		const finalSha = await mainSha();
		expect(finalSha).not.toBe(firstCandidate);
		expect(await git.run(["-C", repository, "show", "main:required-check.txt"])).toBe("passing\n");
		const historyRuns = (await pipelines.history(owner, project.id, 0)).runs;
		// CI ran on the final candidate; the squash merge then replaced main's tip with a new commit.
		const finalCandidate = (await jobs.get(checkTicket))!.resultSha;
		expect(historyRuns).toMatchObject([
			{ ticketId: checkTicket, commit: finalCandidate, state: "succeeded", remoteRun: { conclusion: "success" } },
			{
				ticketId: checkTicket,
				commit: firstCandidate,
				state: "failed",
				remoteRun: { conclusion: "failure" },
			},
		]);
		expect((await pipelines.get(owner, project.id, failedRunId)).jobs.some(({ state }) => state === "failed")).toBe(
			true,
		);
		if (linkedCI)
			console.info(
				"Linked GitHub attempts",
				historyRuns.map((run) => run.remoteRun?.runId),
			);

		const handoffOffset = rpc.mock.calls.length;
		const handoffId = await startTicket("TASK134_HANDOFF_LOOP", "one-shot");
		await expect
			.poll(async () => (await pollJob(handoffId))?.completionFailure, { timeout: 20_000 })
			.toBe("handoff-loop");
		const looped = (await jobs.get(handoffId))!;
		expect(looped).toMatchObject({ state: "failed", completionFailure: "handoff-loop" });
		expect(JSON.stringify(await workflow.get(owner, handoffId))).not.toContain("handoffAttempts");
		// The persisted default limit survives storage and reaches the public workflow read.
		expect((await workflow.get(owner, handoffId)).handoffFailureLimit).toBe(defaultMaxHandoffs);
		expect((await tickets.list(owner)).find((item) => item.id === handoffId)).toMatchObject({
			needsAttention: true,
		});
		// Three consecutive handoffs dispatch exactly three Implementer threads, never a fourth.
		const loopThreads = turns(handoffOffset).map(([, params]) => (params as { threadId: string }).threadId);
		expect(loopThreads).toHaveLength(3);
		expect(new Set(loopThreads).size).toBe(3);
		const loopRows = await workflow.chatThreads(owner, (await ticketStore.get(handoffId))!);
		expect(loopRows.map(({ predecessorId }) => predecessorId)).toEqual([
			undefined,
			loopRows[0]!.id,
			loopRows[1]!.id,
		]);
		for (const [method, params] of turns(handoffOffset))
			expect(method === "turn/start" && turnText(params)).toContain("TASK134_HANDOFF_LOOP");
		const resumed = await workflow.message(owner, (await ticketStore.get(handoffId))!, "  Finish the work  ");
		// Owner guidance clears both the failure and the limit the failure captured.
		expect(resumed).not.toHaveProperty("handoffFailureLimit");
		// Owner guidance restarts the consecutive count on a fresh Implementer thread.
		await expect
			.poll(async () => (await pollJob(handoffId))?.completionFailure, { timeout: 20_000 })
			.toBe("handoff-loop");
		expect((await workflow.get(owner, handoffId)).handoffFailureLimit).toBe(defaultMaxHandoffs);
		const resumedStarts = turns(handoffOffset).filter(([method]) => method === "turn/start");
		expect(resumedStarts).toHaveLength(6);
		expect(new Set(resumedStarts.map(([, params]) => (params as { threadId: string }).threadId)).size).toBe(6);
		expect(turnText(resumedStarts[3]![1])).toContain("Handover:\nFinish controlled work");
	} finally {
		await pipelines?.shutdown();
		await githubGit?.close();
		await agents?.shutdown();
		await usage?.close();
		await connection.close();
		await git.close();
		await db.close();
		await files.rm(root, { recursive: true, force: true });
	}
}

test("owner recovery uses real Git and SQLite without the agent runtime", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-ticket-recovery-"));
	let db = new SqliteDatabase(join(root, "forge.sqlite"));
	const git = new GitTransport(undefined, {
		identity: () => ({ name: "Recovery Owner", email: "owner@example.com" }),
	});
	try {
		await db.initialize();
		const owner = { username: "owner" };
		const access = new AccessService({ owner: owner.username, origin: "https://forge.example" });
		const projectsStore = new ProjectStore(db);
		await projectsStore.initialize();
		const repositories = new RepositoryClient(root, [], files, git);
		const projects = new ProjectService(projectsStore, repositories, access, randomUUID, () => new Date());
		const project = await projects.create(owner, { name: "Project" });
		const repository = join(root, "repositories", `${project.id}.git`);
		const workspaceStore = new WorkspaceStore(db);
		await workspaceStore.initialize();
		const workspaceClient = new WorkspaceClient(root, files, git, repositories);
		const workspaces = new WorkspaceService(
			workspaceStore,
			workspaceClient,
			projects,
			access,
			randomUUID,
			() => new Date(),
			new WorkspaceDiffClient(workspaceClient, git, files, new GitDiffClient(git)),
		);
		const ticketStore = new TicketStore(db);
		await ticketStore.initialize();
		const jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const runtimeUnavailable = vi.fn(async () => {
			throw new Error("Agent runtime unavailable");
		});
		const agents = {
			listTicketThreads: runtimeUnavailable,
			stopTicket: runtimeUnavailable,
			preemptTicket: runtimeUnavailable,
			catalogOptions: runtimeUnavailable,
			assertRepositoryReady: runtimeUnavailable,
			steer: runtimeUnavailable,
			createTicketThread: runtimeUnavailable,
			dispatch: runtimeUnavailable,
			plan: runtimeUnavailable,
			get: runtimeUnavailable,
			resume: runtimeUnavailable,
		};
		const workflowService = () =>
			new TicketWorkflowService(
				jobs,
				ticketStore,
				agents,
				new WorkspaceMergeClient(workspaces, git),
				workspaces,
				new TicketPrompts(),
				access,
				undefined,
				() => "stopped",
				workspaces,
				undefined,
				undefined,
				undefined,
				workspaces,
			);
		const workflow = workflowService();
		const tickets = new TicketService(
			ticketStore,
			projectsStore,
			access,
			() => new Date(),
			workflow,
			new EpicStore(db),
		);
		const manual = await tickets.create(owner, {
			projectId: project.id,
			title: "Recover work",
			description: "",
		});
		await ticketStore.updateSettings(manual.id, { ...manual.executionSettings, reviewEnabled: true });
		const workspace = await workspaces.create(owner, project.id, { name: manual.id });
		const { path: checkout } = await workspaces.resolve(owner, workspace.id);
		const run = (...args: string[]) => git.run(["-C", checkout, ...args]);
		await jobs.save(
			{
				ticketId: manual.id,
				phase: "implementation",
				state: "uncertain",
				mergeAttempts: 0,
				workspaceId: workspace.id,
			},
			{ status: "in-progress" },
		);
		const historyStore = new TicketHistoryStore(db);
		await using server = createServer(
			new HttpApplication(new ProjectRouter(projects), access)
				.create([
					new TicketRouter(
						tickets,
						workflow,
						new TicketHistoryService(historyStore, { get: async () => undefined }),
						undefined,
						new TicketDiffService(
							jobs,
							workspaces,
							git,
							new GitDiffClient(git),
							new WorkspaceDiffClient(workspaceClient, git, files, new GitDiffClient(git)),
						),
					),
				])
				.callback(),
		);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No listener");
		const getDiff = (username: string) =>
			fetch(`http://127.0.0.1:${address.port}/api/tickets/${manual.id}/diff`, {
				headers: { "x-webauth-user": username },
			});
		expect((await getDiff("intruder")).status).toBe(403);
		const response = await getDiff("owner");
		expect(response.headers.get("cache-control")).toBe("no-store");
		expect(await response.json()).toMatchObject({ status: "ready", committed: { status: "available", files: [] } });
		const post = (action: string, username = "owner", origin = "https://forge.example", body = {}) =>
			fetch(`http://127.0.0.1:${address.port}/api/tickets/${manual.id}/${action}`, {
				method: "POST",
				headers: { "x-webauth-user": username, origin, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const checkpoint = "commit-checkpoint";
		const land = "merge-into-main";
		for (const action of [checkpoint, land]) {
			expect((await post(action, "intruder")).status).toBe(403);
			expect((await post(action, "owner", "https://other.example")).status).toBe(403);
			expect((await post(action, "owner", "https://forge.example", { extra: true })).status).toBe(400);
		}
		await files.writeFile(join(checkout, ".gitignore"), "ignored.txt\n");
		await files.writeFile(join(checkout, "ignored.txt"), "keep me\n");
		await files.writeFile(join(checkout, "new.txt"), "indexed\n");
		await run("add", "new.txt");
		await files.writeFile(join(checkout, "new.txt"), "after staging\n");
		await files.writeFile(join(checkout, "untracked.txt"), "new file\n");
		const dirty = await post(land);
		expect(dirty.status).toBe(409);
		expect(await dirty.json()).toEqual({ error: "ticket-worktree-dirty" });
		const gitDir = (await run("rev-parse", "--absolute-git-dir")).trim();
		await files.writeFile(join(gitDir, "CHERRY_PICK_HEAD"), workspace.head!);
		for (const action of [checkpoint, land]) {
			const inProgress = await post(action);
			expect(inProgress.status).toBe(409);
			expect(await inProgress.json()).toEqual({ error: "ticket-git-in-progress" });
		}
		await files.rm(join(gitDir, "CHERRY_PICK_HEAD"));
		const first = ticketCheckpointSchema.parse(await (await post(checkpoint)).json());
		expect(first.outcome).toBe("committed");
		expect(await run("show", "HEAD:new.txt")).toBe("after staging\n");
		expect(await run("show", "HEAD:untracked.txt")).toBe("new file\n");
		expect(await run("ls-files", "ignored.txt")).toBe("");
		expect((await run("log", "-1", "--format=%an <%ae>%n%s")).trim()).toBe(
			`Recovery Owner <owner@example.com>\nCheckpoint ${manual.id}`,
		);
		expect((await run("rev-parse", "main")).trim()).toBe(workspace.head);
		expect((await jobs.get(manual.id))?.state).toBe("uncertain");
		const area = { score: 90, summary: "No issues found." };
		const review: TicketReview = {
			outcome: "request-changes",
			baseSha: workspace.head!,
			candidateSha: first.sha,
			reviewedAt: new Date().toISOString(),
			reviewAreas: {
				correctness: { score: 50, summary: "Remove the redundant new.txt file." },
				maintainability: area,
				performance: area,
				security: area,
			},
			findings: [],
		};
		await jobs.save({ ...(await jobs.get(manual.id))!, review });
		await files.rm(join(checkout, "new.txt"));
		const final = ticketCheckpointSchema.parse(await (await post(checkpoint)).json());
		expect(final.outcome).toBe("committed");
		expect(await run("diff", "--name-status", first.sha, final.sha)).toBe("D\tnew.txt\n");
		expect(ticketCheckpointSchema.parse(await (await post(checkpoint)).json())).toEqual({
			outcome: "unchanged",
			sha: final.sha,
		});
		const mainBeforeLand = (await run("rev-parse", "refs/heads/main")).trim();
		const merged = ticketManualMergeSchema.parse(await (await post(land)).json());
		expect(merged).toMatchObject({
			sha: final.sha,
			workflow: {
				state: "idle",
				cleanupPending: true,
				mergedSha: expect.stringMatching(/^[a-f0-9]{40}$/u),
				review,
			},
		});
		const mergedSha = merged.workflow.mergedSha!;
		expect(await jobs.get(manual.id)).toMatchObject({ mergedSha, review });
		// The manual merge squashes: one new main commit carrying the branch tree on the previous main tip.
		expect((await run("rev-parse", "main")).trim()).toBe(mergedSha);
		expect((await run("show", "-s", "--format=%P", mergedSha)).trim()).toBe(mainBeforeLand);
		expect((await run("rev-parse", `${mergedSha}^{tree}`)).trim()).toBe(
			(await run("rev-parse", `${final.sha}^{tree}`)).trim(),
		);
		expect((await tickets.get(owner, manual.id)).status).toBe("done");
		// The manual merge's committed Done transition queued exactly one nested Docker reset.
		expect(await jobs.pendingDockerResets()).toEqual([manual.id]);
		expect((await post(land)).status).toBe(409);
		const history = (await historyStore.read(manual.id)).events;
		expect(history.filter(({ type }) => type === "merged")).toHaveLength(1);
		expect(history.some(({ type }) => type === "implemented")).toBe(false);
		expect(runtimeUnavailable).not.toHaveBeenCalled();
		await files.writeFile(join(checkout, "after-merge.txt"), "preserve this\n");
		await workflow.tick(owner);
		await expect.poll(async () => (await jobs.get(manual.id))?.cleanupFailed).toBe(true);
		expect(runtimeUnavailable).not.toHaveBeenCalled();
		expect(await files.readFile(join(checkout, "after-merge.txt"))).toBe("preserve this\n");
		expect(await files.readFile(join(checkout, "ignored.txt"))).toBe("keep me\n");
		expect(await (await getDiff("owner")).json()).toMatchObject({
			status: "ready",
			branch: null,
			baseSha: mainBeforeLand,
			head: mergedSha,
			committed: { status: "available", files: await changedFiles(git, repository, mainBeforeLand, mergedSha) },
		});
		await files.rm(gitDir, { recursive: true });
		await workflow.recover(owner, manual.id);
		await expect.poll(async () => (await jobs.get(manual.id))?.workspaceCleaned).toBe(true);
		expect((await jobs.get(manual.id))?.cleanupFailed).toBeUndefined();
		expect(await workspaces.get(owner, workspace.id)).toMatchObject({ status: "archived" });
		expect(await files.readFile(join(checkout, "after-merge.txt"))).toBe("preserve this\n");
		const historyResponse = await fetch(`http://127.0.0.1:${address.port}/api/tickets/${manual.id}/history`, {
			headers: { "x-webauth-user": "owner" },
		});
		expect(historyResponse.status).toBe(200);
		const completedHistory = ticketHistorySchema.parse(await historyResponse.json());
		const done = completedHistory.events.find((event) => event.type === "status" && event.status === "done")!;
		expect(completedHistory.events.filter(({ id }) => id > done.id)).toMatchObject([
			{ type: "merged", phaseId: done.id },
			{ type: "failure", phaseId: done.id },
			{ type: "cleanup", phaseId: done.id },
			{ type: "worktree-cleaned-up", phaseId: done.id },
		]);

		const interrupted = await tickets.create(owner, {
			projectId: project.id,
			title: "Interrupted merge",
			description: "",
		});
		const interruptedWorkspace = await workspaces.create(owner, project.id, { name: interrupted.id });
		const { path: interruptedPath } = await workspaces.resolve(owner, interruptedWorkspace.id);
		await jobs.save(
			{
				ticketId: interrupted.id,
				phase: "implementation",
				state: "failed",
				mergeAttempts: 0,
				workspaceId: interruptedWorkspace.id,
			},
			{ status: "in-progress" },
		);
		await expect(workflow.mergeIntoMain(owner, interrupted.id)).rejects.toThrow("ticket-no-commits");
		await files.writeFile(join(interruptedPath, "recovered.txt"), "recover the exact candidate\n");
		const { sha } = await workflow.commitCheckpoint(owner, interrupted.id);
		const interruptedMain = (await git.run(["-C", repository, "rev-parse", "main"])).trim();
		const save = jobs.save.bind(jobs);
		const saveSpy = vi.spyOn(jobs, "save").mockImplementation(async (record, move) => {
			if (record.ticketId === interrupted.id && move?.status === "done")
				throw new Error("Stopped after the ref update");
			await save(record, move);
		});
		try {
			await expect(workflow.mergeIntoMain(owner, interrupted.id)).rejects.toThrow("ticket-unavailable");
		} finally {
			saveSpy.mockRestore();
		}
		expect((await jobs.get(interrupted.id))?.manualMergeSha).toBe(sha);
		expect((await ticketStore.get(interrupted.id))?.status).toBe("in-progress");
		// The interrupted merge still squashed main; the squash may coincide with the checkpoint commit.
		expect((await git.run(["-C", repository, "rev-parse", "main^"])).trim()).toBe(interruptedMain);
		expect((await git.run(["-C", repository, "rev-parse", "main^{tree}"])).trim()).toBe(
			(await git.run(["-C", repository, "rev-parse", `${sha}^{tree}`])).trim(),
		);
		const reopened = workflowService();
		await reopened.recover(owner, interrupted.id);
		await reopened.recover(owner, interrupted.id);
		await expect
			.poll(async () => (await jobs.get(interrupted.id))?.workspaceCleaned, { timeout: 5_000 })
			.toBe(true);
		expect((await ticketStore.get(interrupted.id))?.status).toBe("done");
		// Landed-merge recovery also records Done and queues one reset per ticket, in insertion order.
		expect(await jobs.pendingDockerResets()).toEqual([manual.id, interrupted.id]);
		expect((await jobs.get(interrupted.id))?.manualMergeSha).toBeUndefined();
		expect((await historyStore.read(interrupted.id)).events.filter(({ type }) => type === "merged")).toHaveLength(
			1,
		);
		// Pending resets survive a Forge restart and drain in insertion order.
		await db.close();
		db = new SqliteDatabase(join(root, "forge.sqlite"));
		await db.initialize();
		const restarted = new TicketWorkflowStore(db);
		await restarted.initialize();
		expect(await restarted.pendingDockerResets()).toEqual([manual.id, interrupted.id]);
		await restarted.completeDockerReset(manual.id);
		await restarted.completeDockerReset(interrupted.id);
		expect(await restarted.pendingDockerResets()).toEqual([]);
	} finally {
		await git.close();
		await db.close();
		await files.rm(root, { recursive: true, force: true });
	}
}, 15_000);

test("dependency gating holds the first-position Ready ticket until every prerequisite is Done", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-dependency-gating-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	await db.initialize();
	const owner = { username: "owner" };
	const access = new AccessService({ owner: owner.username, origin: "https://forge.example" });
	try {
		const projects = new ProjectStore(db);
		await projects.initialize();
		const createdAt = new Date().toISOString();
		const main = { id: randomUUID(), name: "Main", status: "ready" as const, createdAt };
		const other = { id: randomUUID(), name: "Other", status: "ready" as const, createdAt };
		await projects.insert(main);
		await projects.insert(other);
		const ticketStore = new TicketStore(db);
		await ticketStore.initialize();
		const jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const providerStore = new ModelProviderStore(db);
		await providerStore.initialize();
		const providers = new ModelProviderService(
			providerStore,
			access,
			randomUUID,
			async () => ({
				models: [
					{
						id: "local",
						name: "Local",
						isDefault: true,
						supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
					},
				],
				skills: [],
			}),
			undefined,
			undefined,
			async () => "healthy",
		);
		const provider = await providers.create(owner, {
			kind: "ollama",
			name: "Local",
			endpoint: "http://ollama.example/v1",
			maxConcurrentAgents: 5,
		});
		const taskAgentStore = new TaskAgentStore(db);
		await taskAgentStore.initialize();
		const taskAgents = new TaskAgentService(taskAgentStore, providers, access, randomUUID, () => 0);
		const agent = await taskAgents.save(owner, {
			name: "Developer",
			models: [{ providerId: provider.id, model: "local" }],
			maxConcurrentTickets: 5,
		});
		const views = new Map<string, AgentView>();
		const titles: string[] = [];
		const agents: ITicketAgents = {
			listTicketThreads: async () => [],
			stopTicket: async () => true,
			preemptTicket: async () => true,
			assertRepositoryReady: async () => {},
			catalogOptions: async () => ({
				models: [
					{
						id: "local",
						name: "Local",
						isDefault: true,
						supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
					},
				],
				skills: [],
			}),
			steer: async (_actor, id) => structuredClone(views.get(id)!),
			createTicketThread: async (_actor, projectId, title, workspaceId) => {
				titles.push(title);
				const id = randomUUID();
				const view: AgentView = {
					thread: {
						id,
						projectId,
						title,
						workspaceId: workspaceId ?? randomUUID(),
						createdAt,
						status: "idle",
					},
					items: [],
					requests: [],
					truncated: false,
				};
				views.set(id, view);
				return structuredClone(view);
			},
			dispatch: async (_actor, id) => {
				const view = views.get(id)!;
				view.thread.status = "running";
				view.thread.turnId = `turn-${views.size}`;
				return structuredClone(view);
			},
			plan: async () => undefined,
			finalAnswer: async () => '{"status":"complete"}',
			contextSample: async () => ({ used: 1000, peak: 1000, max: 128000, crossed: false }),
			get: async (_actor, id) => structuredClone(views.get(id)!),
			resume: async (_actor, id) => structuredClone(views.get(id)!),
		};
		const merges = {
			isMerged: async () => false,
			reviewBase: async () => ({ sha: "a".repeat(40), diverged: false }),
			candidate: async () => "b".repeat(40),
			merge: async () => ({ status: "merged" as const }),
			base: async () => "a".repeat(40),
		};
		const workflow = new TicketWorkflowService(
			jobs,
			ticketStore,
			agents,
			merges,
			{ cleanupMerged: async () => {} },
			new TicketPrompts(),
			access,
			() => {},
			() => "running",
			{ cleanupAbandoned: async () => {} },
			providers,
			taskAgents,
		);
		const tickets = new TicketService(ticketStore, projects, access, () => new Date(), workflow, new EpicStore(db));
		const oneShot = { implementerAgentId: agent.id, workflowPreset: "one-shot" as const };
		const first = await tickets.create(owner, {
			projectId: main.id,
			title: "First",
			description: "Cross-project prerequisite",
			executionSettings: oneShot,
		});
		const second = await tickets.create(owner, {
			projectId: other.id,
			title: "Second",
			description: "Prerequisite from another project",
			executionSettings: oneShot,
		});
		const followOn = await tickets.create(owner, {
			projectId: main.id,
			title: "Follow-on",
			description: "Eligible work behind the gated ticket",
			executionSettings: oneShot,
		});
		const dependent = await tickets.create(owner, {
			projectId: main.id,
			title: "Dependent",
			description: "Waits for both prerequisites",
			executionSettings: { plannerAgentId: agent.id, implementerAgentId: agent.id },
			dependencyIds: [first.id, second.id],
		});
		const doomed = await tickets.create(owner, { projectId: main.id, title: "Doomed", description: "" });
		const doomedDependent = await tickets.create(owner, {
			projectId: main.id,
			title: "Doomed dependent",
			description: "Prerequisite archived before Done",
			executionSettings: oneShot,
			dependencyIds: [doomed.id],
		});
		// A legacy-style reference to a missing ticket blocks admission and stays visible by ID.
		const missing = await ticketStore.insert(
			{
				projectId: main.id,
				title: "Missing reference",
				description: "",
				executionSettings: oneShot,
				dependencyIds: ["TASK-999"],
			},
			createdAt,
		);
		await tickets.archive(owner, doomed.id);
		await tickets.move(owner, first.id, { status: "todo" });
		await tickets.move(owner, second.id, { status: "todo" });
		await tickets.move(owner, followOn.id, { status: "todo" });
		await tickets.move(owner, missing.id, { status: "todo" });
		await tickets.move(owner, doomedDependent.id, { status: "todo" });
		await tickets.move(owner, dependent.id, { status: "todo", beforeId: first.id });
		const complete = (id: string) => {
			views.get(id)!.thread.status = "completed";
		};
		const idle = async (id: string) => {
			const job = await jobs.get(id);
			expect(job?.state).toBe("queued");
			expect(job?.reservation).toBeUndefined();
			expect(job?.workspaceId).toBeUndefined();
			expect(job?.executionRepositoryId).toBeUndefined();
			expect((await ticketStore.get(id))?.status).toBe("todo");
		};
		await workflow.tick(owner);
		// The gated first-position ticket reserves nothing and starts no work, while the scan continues past it.
		await idle(dependent.id);
		await idle(missing.id);
		await idle(doomedDependent.id);
		expect(titles.toSorted()).toEqual(
			[`${first.id} implementation`, `${second.id} implementation`, `${followOn.id} implementation`].toSorted(),
		);
		expect((await ticketStore.get(first.id))?.status).toBe("in-progress");
		expect((await ticketStore.get(second.id))?.status).toBe("in-progress");
		expect((await ticketStore.get(followOn.id))?.status).toBe("in-progress");
		// Partial completion leaves the dependent blocked.
		complete((await jobs.get(first.id))!.implementerId!);
		await workflow.tick(owner);
		await workflow.tick(owner);
		expect((await ticketStore.get(first.id))?.status).toBe("done");
		await tickets.archive(owner, first.id);
		await idle(dependent.id);
		expect(titles).toHaveLength(3);
		// Final completion permits admission on the next normal pass.
		complete((await jobs.get(second.id))!.implementerId!);
		await workflow.tick(owner);
		await workflow.tick(owner);
		expect((await ticketStore.get(second.id))?.status).toBe("done");
		expect((await ticketStore.get(dependent.id))?.status).toBe("in-progress");
		expect((await jobs.get(dependent.id))?.executionRepositoryId).toBe(main.id);
		expect((await jobs.get(dependent.id))?.phase).toBe("planning");
		expect(titles).toContain(`${dependent.id} planning`);
		// The archived-unfinished and missing-reference dependents remain blocked.
		await idle(missing.id);
		await idle(doomedDependent.id);
		expect(titles).toHaveLength(4);
	} finally {
		await db.close();
		await files.rm(root, { recursive: true, force: true });
	}
}, 15_000);

/**
 * Opt-in local benchmark for the scheduler's repeated reads. Seed 900 Ready tickets across two projects,
 * each blocked on an unfinished prerequisite, then measure tick duration, admission-lock entry delay and
 * database calls for 10 warm-up and 50 measured ticks. Run with FORGE_BENCH_TICKET_SCHEDULER=1 on the
 * base and implementation revisions to compare.
 */
const benchmark = process.env["FORGE_BENCH_TICKET_SCHEDULER"] === "1" ? test : test.skip;
benchmark(
	"ticket scheduler blocked queue benchmark (opt-in)",
	async () => {
		const queued = 900;
		const root = await files.mkdtemp(join(tmpdir(), "forge-scheduler-benchmark-"));
		const db = new SqliteDatabase(join(root, "forge.sqlite"));
		await db.initialize();
		const owner = { username: "owner" };
		const access = new AccessService({ owner: owner.username, origin: "https://forge.example" });
		try {
			const projects = new ProjectStore(db);
			await projects.initialize();
			const createdAt = new Date().toISOString();
			const main = { id: randomUUID(), name: "Main", status: "ready" as const, createdAt };
			const other = { id: randomUUID(), name: "Other", status: "ready" as const, createdAt };
			await projects.insert(main);
			await projects.insert(other);
			const ticketStore = new TicketStore(db);
			await ticketStore.initialize();
			const jobs = new TicketWorkflowStore(db);
			await jobs.initialize();
			const providerStore = new ModelProviderStore(db);
			await providerStore.initialize();
			const providers = new ModelProviderService(
				providerStore,
				access,
				randomUUID,
				async () => ({
					models: [
						{
							id: "local",
							name: "Local",
							isDefault: true,
							supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
						},
					],
					skills: [],
				}),
				undefined,
				undefined,
				async () => "healthy",
			);
			const provider = await providers.create(owner, {
				kind: "ollama",
				name: "Local",
				endpoint: "http://ollama.example/v1",
				maxConcurrentAgents: 5,
			});
			const taskAgentStore = new TaskAgentStore(db);
			await taskAgentStore.initialize();
			const taskAgents = new TaskAgentService(taskAgentStore, providers, access, randomUUID, () => 0);
			const agent = await taskAgents.save(owner, {
				name: "Developer",
				models: [{ providerId: provider.id, model: "local" }],
				maxConcurrentTickets: 5,
			});
			const views = new Map<string, AgentView>();
			const agents: ITicketAgents = {
				listTicketThreads: async () => [],
				stopTicket: async () => true,
				preemptTicket: async () => true,
				assertRepositoryReady: async () => {},
				catalogOptions: async () => ({
					models: [
						{
							id: "local",
							name: "Local",
							isDefault: true,
							supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
						},
					],
					skills: [],
				}),
				steer: async (_actor, id) => structuredClone(views.get(id)!),
				createTicketThread: async (_actor, projectId, title, workspaceId) => {
					const id = randomUUID();
					const view: AgentView = {
						thread: {
							id,
							projectId,
							title,
							workspaceId: workspaceId ?? randomUUID(),
							createdAt,
							status: "idle",
						},
						items: [],
						requests: [],
						truncated: false,
					};
					views.set(id, view);
					return structuredClone(view);
				},
				dispatch: async (_actor, id) => {
					const view = views.get(id)!;
					view.thread.status = "running";
					view.thread.turnId = `turn-${views.size}`;
					return structuredClone(view);
				},
				plan: async () => undefined,
				finalAnswer: async () => '{"status":"complete"}',
				contextSample: async () => ({ used: 1000, peak: 1000, max: 128000, crossed: false }),
				get: async (_actor, id) => structuredClone(views.get(id)!),
				resume: async (_actor, id) => structuredClone(views.get(id)!),
			};
			const workflow = new TicketWorkflowService(
				jobs,
				ticketStore,
				agents,
				{
					isMerged: async () => false,
					reviewBase: async () => ({ sha: "a".repeat(40), diverged: false }),
					candidate: async () => "b".repeat(40),
					merge: async () => ({ status: "merged" as const }),
					base: async () => "a".repeat(40),
				},
				{ cleanupMerged: async () => {} },
				new TicketPrompts(),
				access,
				() => {},
				() => "running",
				{ cleanupAbandoned: async () => {} },
				providers,
				taskAgents,
				async () => false,
				undefined,
				undefined,
				undefined,
				{ limit: () => 8, mayAdmitTicket: async () => true },
			);
			const tickets = new TicketService(
				ticketStore,
				projects,
				access,
				() => new Date(),
				workflow,
				new EpicStore(db),
			);
			// Two unfinished prerequisites keep the whole Ready queue dependency-gated without reaching preemption.
			const prerequisites = await Promise.all(
				[main.id, other.id].map((projectId) =>
					tickets.create(owner, {
						projectId,
						title: "Prerequisite",
						description: "Unfinished prerequisite for the benchmark queue",
						executionSettings: { implementerAgentId: agent.id, workflowPreset: "one-shot" as const },
					}),
				),
			);
			const setupStarted = performance.now();
			for (let index = 0; index < queued; index++) {
				const ticket = await tickets.create(owner, {
					projectId: index % 2 === 0 ? main.id : other.id,
					title: `Blocked ${index}`,
					description: "Dependency-gated benchmark work",
					executionSettings: { implementerAgentId: agent.id, workflowPreset: "one-shot" as const },
					dependencyIds: [prerequisites[Math.floor(index % 2)]!.id],
				});
				await tickets.move(owner, ticket.id, { status: "todo" });
			}
			const critical = await tickets.create(owner, {
				projectId: main.id,
				title: "Critical",
				description: "Dependency-gated P0 in the blocked queue",
				executionSettings: { implementerAgentId: agent.id, workflowPreset: "one-shot" as const },
				dependencyIds: [prerequisites[0]!.id],
			});
			await tickets.setPriority(owner, critical.id, "P0");
			await tickets.move(owner, critical.id, { status: "todo" });
			const setupMs = performance.now() - setupStarted;
			// Instrumentation lives in the harness so both revisions are measured identically.
			const calls = { all: 0, run: 0, transaction: 0, inLock: 0 };
			let inLock = false;
			let tickStarted = 0;
			let lockWaitMs = 0;
			let criticalMs = 0;
			const count = (key: "all" | "run" | "transaction") => {
				calls[key] += 1;
				if (inLock) calls.inLock += 1;
			};
			const countedAll = db.all.bind(db);
			const countedRun = db.run.bind(db);
			const countedTransaction = db.transaction.bind(db);
			db.all = async (sql, parameters) => {
				count("all");
				return countedAll(sql, parameters);
			};
			db.run = async (sql, parameters) => {
				count("run");
				return countedRun(sql, parameters);
			};
			db.transaction = async (statements) => {
				count("transaction");
				return countedTransaction(statements);
			};
			// The first read inside the admission callback marks lock entry; a probe enqueued there marks its exit.
			const readPreemption = jobs.preemption.bind(jobs);
			let armed = false;
			jobs.preemption = async () => {
				if (armed) {
					armed = false;
					inLock = true;
					const entered = performance.now();
					lockWaitMs = entered - tickStarted;
					void workflow
						.serialize(async () => {})
						.then(() => {
							inLock = false;
							criticalMs = performance.now() - entered;
						});
				}
				return readPreemption();
			};
			const median = (values: number[]): number => {
				const sorted = [...values].sort((left, right) => left - right);
				const middle = Math.floor(sorted.length / 2);
				return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
			};
			const percentile = (values: number[], fraction: number): number => {
				const sorted = [...values].sort((left, right) => left - right);
				return sorted[Math.min(sorted.length - 1, Math.ceil(fraction * sorted.length) - 1)]!;
			};
			const samples = { tick: [] as number[], lockWait: [] as number[], critical: [] as number[] };
			const round = (value: number): number => Math.round(value * 1000) / 1000;
			for (let index = 0; index < 10 + 50; index++) {
				tickStarted = performance.now();
				armed = true;
				await workflow.tick(owner);
				const tickMs = performance.now() - tickStarted;
				// Let the admission-exit probe drain before sampling the tick's measurements.
				await sleep(0);
				if (index >= 10) {
					samples.tick.push(tickMs);
					samples.lockWait.push(lockWaitMs);
					samples.critical.push(criticalMs);
				}
			}
			await sleep(50);
			const summary = {
				dataset: {
					queuedReady: queued,
					projects: 2,
					unfinishedPrerequisites: prerequisites.length,
					priorityZero: 1,
					boardLimit: 8,
					warmUpTicks: 10,
					measuredTicks: samples.tick.length,
					node: process.version,
				},
				setupMs: round(setupMs),
				tickMs: { median: round(median(samples.tick)), p95: round(percentile(samples.tick, 0.95)) },
				lockWaitMs: { median: round(median(samples.lockWait)), p95: round(percentile(samples.lockWait, 0.95)) },
				criticalMs: { median: round(median(samples.critical)), p95: round(percentile(samples.critical, 0.95)) },
				databaseCalls: {
					all: calls.all,
					run: calls.run,
					transaction: calls.transaction,
					total: calls.all + calls.run + calls.transaction,
					inAdmissionCriticalSection: calls.inLock,
					perTick: round((calls.all + calls.run + calls.transaction) / samples.tick.length),
				},
			};
			console.info(`FORGE_BENCH_TICKET_SCHEDULER ${JSON.stringify(summary)}`);
			expect(samples.tick.length).toBe(50);
		} finally {
			await db.close();
			await files.rm(root, { recursive: true, force: true });
		}
	},
	300_000,
);

test("quota reassignment is owner-guarded, Ollama-scoped and settles exactly once", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-quota-reassign-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	await db.initialize();
	const owner = { username: "owner" };
	const access = new AccessService({ owner: owner.username, origin: "https://forge.example" });
	const git = new GitTransport(undefined, {
		identity: () => ({ name: "Quota Owner", email: "owner@example.com" }),
	});
	try {
		const projects = new ProjectStore(db);
		await projects.initialize();
		const createdAt = new Date().toISOString();
		const main = { id: randomUUID(), name: "Main", status: "ready" as const, createdAt };
		await projects.insert(main);
		const ticketStore = new TicketStore(db);
		await ticketStore.initialize();
		const jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const providerStore = new ModelProviderStore(db);
		await providerStore.initialize();
		const providers = new ModelProviderService(providerStore, access, randomUUID, async (provider) =>
			provider.kind === "openai"
				? {
						models: [
							{
								id: "cloud-model",
								name: "Cloud",
								isDefault: true,
								supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
							},
						],
						skills: [],
					}
				: { models: [{ id: "local-model", name: "Local", isDefault: true }], skills: [] },
		);
		const cloud = await providers.create(owner, { kind: "openai", name: "Cloud" });
		const localProvider = await providers.create(owner, {
			kind: "ollama",
			name: "Local",
			endpoint: "http://local/v1",
		});
		const taskAgentStore = new TaskAgentStore(db);
		await taskAgentStore.initialize();
		const taskAgents = new TaskAgentService(taskAgentStore, providers, access, randomUUID, () => 0);
		const cloudSmart = await taskAgents.save(owner, {
			name: "cloud smart",
			models: [{ providerId: cloud.id, model: "cloud-model" }],
		});
		const cloudMid = await taskAgents.save(owner, {
			name: "cloud mid",
			models: [{ providerId: cloud.id, model: "cloud-model" }],
		});
		const localAgent = await taskAgents.save(owner, {
			name: "local",
			models: [{ providerId: localProvider.id, model: "local-model" }],
		});
		const agents: ITicketAgents = {
			listTicketThreads: async () => [],
			stopTicket: async () => true,
			preemptTicket: async () => true,
			assertRepositoryReady: async () => {},
			catalogOptions: async () => ({ models: [], skills: [] }),
			steer: async () => {
				throw new Error("no steering");
			},
			createTicketThread: async () => {
				throw new Error("no threads");
			},
			dispatch: async () => {
				throw new Error("no dispatch");
			},
			plan: async () => undefined,
			finalAnswer: async () => "{}",
			contextSample: async () => ({ used: 0, peak: 0, max: 1, crossed: false }),
			get: async () => {
				throw new Error("no views");
			},
			resume: async () => {
				throw new Error("no views");
			},
		};
		const merges = {
			isMerged: async () => false,
			candidate: async () => "b".repeat(40),
			merge: async () => ({ status: "merged" as const }),
			base: async () => "a".repeat(40),
			reviewBase: async () => ({ sha: "a".repeat(40), diverged: false }),
		};
		const workflow = new TicketWorkflowService(
			jobs,
			ticketStore,
			agents,
			merges,
			{ cleanupMerged: async () => {} },
			new TicketPrompts(),
			access,
			() => {},
			() => "stopped",
			{ cleanupAbandoned: async () => {} },
			providers,
			taskAgents,
		);
		const tickets = new TicketService(ticketStore, projects, access, () => new Date(), workflow, new EpicStore(db));
		const historyStore = new TicketHistoryStore(db);
		const repositories = new RepositoryClient(root, [], files, git);
		const projectService = new ProjectService(projects, repositories, access, randomUUID, () => new Date());
		await using server = createServer(
			new HttpApplication(new ProjectRouter(projectService), access)
				.create([
					new TicketRouter(
						tickets,
						workflow,
						new TicketHistoryService(historyStore, { get: async () => undefined }),
						undefined,
						undefined,
					),
				])
				.callback(),
		);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No listener");
		const reassign = (id: string, body: unknown, username = "owner", origin = "https://forge.example") =>
			fetch(`http://127.0.0.1:${address.port}/api/tickets/${id}/reassign-quota`, {
				method: "POST",
				headers: { "x-webauth-user": username, origin, "content-type": "application/json" },
				body: JSON.stringify(body),
			});
		const waitRecord = (
			ticketId: string,
			phase: "planning" | "implementation",
			assigneeId: string,
			turnId: string,
		): Parameters<typeof jobs.save>[0] => ({
			ticketId,
			phase,
			state: "quota-wait",
			[phase === "planning" ? "plannerId" : "implementerId"]: assigneeId,
			mergeAttempts: 0,
			quotaWait: {
				windows: [
					{ window: "five-hour", resetsAt: "2026-12-25T02:00:00.000Z" },
					{ window: "weekly", resetsAt: "2026-12-26T01:00:00.000Z" },
				],
				nextCheckAt: Date.parse(createdAt) + 900_000,
				threadId: `thread-${ticketId}`,
				turnId,
			},
		});
		const waitTicket = async (title: string) => {
			const ticket = await tickets.create(owner, { projectId: main.id, title, description: "" });
			return ticket;
		};

		// An implementation-phase wait guarded by the echoed interruption identity.
		const impl = await waitTicket("Quota implementation");
		await jobs.save(waitRecord(impl.id, "implementation", cloudSmart.id, "turn-impl"), {
			status: "in-progress",
		});
		const identity = { expectedThreadId: `thread-${impl.id}`, expectedTurnId: "turn-impl" };
		// Owner-only, origin-checked, and schema-guarded before any state is touched.
		expect((await reassign(impl.id, identity, "intruder")).status).toBe(403);
		expect((await reassign(impl.id, identity, "owner", "https://other.example")).status).toBe(403);
		expect((await reassign(impl.id, { agentId: localAgent.id, extra: true })).status).toBe(400);
		expect((await reassign(impl.id, { agentId: "not-a-uuid" })).status).toBe(400);
		// Stale identity guards and unqualified or self-targeted agents are conflicts.
		expect(
			(await reassign(impl.id, { agentId: localAgent.id, ...identity, expectedThreadId: "elsewhere" })).status,
		).toBe(409);
		expect(
			(await reassign(impl.id, { agentId: localAgent.id, ...identity, expectedTurnId: "stale-turn" })).status,
		).toBe(409);
		expect((await reassign(impl.id, { agentId: cloudMid.id, ...identity })).status).toBe(409);
		expect((await reassign(impl.id, { agentId: cloudSmart.id, ...identity })).status).toBe(409);
		// A rejected write leaves the pending wait and the original assignment intact.
		expect(await jobs.get(impl.id)).toMatchObject({
			state: "quota-wait",
			implementerId: cloudSmart.id,
			quotaWait: { threadId: `thread-${impl.id}`, turnId: "turn-impl" },
		});
		const reassigned = ticketWorkflowSchema.parse(
			await (await reassign(impl.id, { agentId: localAgent.id, ...identity })).json(),
		);
		expect(reassigned.state).toBe("queued");
		const committed = await jobs.get(impl.id);
		expect(committed).toMatchObject({
			state: "queued",
			quotaReassignmentAgentId: localAgent.id,
			handoffPredecessorId: cloudSmart.id,
		});
		expect(committed?.quotaWait).toBeUndefined();
		expect(committed?.reservation).toBeUndefined();
		expect(committed?.implementerId).toBeUndefined();
		expect(committed?.previousImplementerIds).toContain(cloudSmart.id);
		const handedOff = (await historyStore.read(impl.id)).events.filter(({ type }) => type === "handed-off");
		expect(handedOff).toHaveLength(1);
		// A duplicate submission is a stale action: it must not dispatch a second phase or record another handoff.
		expect((await reassign(impl.id, { agentId: localAgent.id, ...identity })).status).toBe(409);
		expect((await historyStore.read(impl.id)).events.filter(({ type }) => type === "handed-off")).toHaveLength(1);
		expect((await jobs.get(impl.id))?.quotaReassignmentAgentId).toBe(localAgent.id);
		const threadIndex = (username = "owner") =>
			fetch(`http://127.0.0.1:${address.port}/api/tickets/${impl.id}/chat-threads`, {
				headers: { "x-webauth-user": username },
			});
		expect((await threadIndex("intruder")).status).toBe(403);
		expect(ticketChatThreadsSchema.parse(await (await threadIndex()).json())).toEqual([
			{ id: cloudSmart.id, phase: "implementation" },
		]);
		await jobs.save({ ...committed!, state: "idle", implementerId: localAgent.id });
		const staleMessage = await fetch(`http://127.0.0.1:${address.port}/api/tickets/${impl.id}/messages`, {
			method: "POST",
			headers: { "x-webauth-user": "owner", origin: "https://forge.example", "content-type": "application/json" },
			body: JSON.stringify({ text: "Stale composer", expectedThreadId: cloudSmart.id }),
		});
		expect(staleMessage.status).toBe(409);

		// A retired Ollama-capable agent is no longer a valid target.
		const retired = await taskAgents.save(owner, {
			name: "retired local",
			models: [{ providerId: localProvider.id, model: "local-model" }],
		});
		await taskAgents.retire(owner, retired.id);
		const plan = await waitTicket("Quota planning");
		await jobs.save(waitRecord(plan.id, "planning", cloudMid.id, "turn-plan"), { status: "in-progress" });
		expect((await reassign(plan.id, { agentId: retired.id })).status).toBe(409);
		// A mixed-provider agent qualifies through its Ollama entry; planning reassignment records no handoff.
		const mixed = await taskAgents.save(owner, {
			name: "aaa mixed",
			models: [
				{ providerId: cloud.id, model: "cloud-model" },
				{ providerId: localProvider.id, model: "local-model" },
			],
		});
		expect(ticketWorkflowSchema.parse(await (await reassign(plan.id, { agentId: mixed.id })).json()).state).toBe(
			"queued",
		);
		const planned = await jobs.get(plan.id);
		expect(planned).toMatchObject({ state: "queued", quotaReassignmentAgentId: mixed.id });
		expect(planned?.quotaWait).toBeUndefined();
		expect(planned?.plannerId).toBeUndefined();
		expect(planned?.previousImplementerIds ?? []).not.toContain(cloudMid.id);
		expect((await historyStore.read(plan.id)).events.filter(({ type }) => type === "handed-off")).toHaveLength(0);

		// Recovery settling the wait first wins the race: a later reassignment is a stale conflict.
		const raced = await waitTicket("Quota race");
		await jobs.save(waitRecord(raced.id, "implementation", cloudMid.id, "turn-race"), { status: "in-progress" });
		await jobs.save(
			{
				ticketId: raced.id,
				phase: "implementation",
				state: "queued",
				implementerId: cloudMid.id,
				mergeAttempts: 0,
			},
			{ status: "in-progress" },
		);
		expect((await reassign(raced.id, { agentId: localAgent.id })).status).toBe(409);
		expect((await jobs.get(raced.id))?.state).toBe("queued");
	} finally {
		await git.close();
		await db.close();
		await files.rm(root, { recursive: true, force: true });
	}
});

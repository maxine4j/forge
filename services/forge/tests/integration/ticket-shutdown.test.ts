import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { expect, test, vi } from "vitest";

import { CodexConnection } from "../../src/accounts/codex-connection.ts";
import { AgentService } from "../../src/agents/agent-service.ts";
import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import { CodexAgentClient } from "../../src/codex/codex-agent-client.ts";
import type { AgentRuntimeView } from "../../src/codex/types.ts";
import { Configuration } from "../../src/config/configuration.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { Lifecycle } from "../../src/http/lifecycle.ts";
import { StaticAssets } from "../../src/http/static-assets.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { GitTransport } from "../../src/repositories/git-transport.ts";
import { RepositoryClient } from "../../src/repositories/repository-client.ts";
import { start } from "../../src/start.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowService } from "../../src/tickets/ticket-workflow-service.ts";
import { TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";
import type { TicketWorkflowRecord } from "../../src/tickets/types.ts";
import { WorkspaceClient } from "../../src/workspaces/workspace-client.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

test("shutdown drains an in-flight ticket observation and restart redispatches the same subtask once", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-ticket-shutdown-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	const git = new GitTransport();
	const jobs = new TicketWorkflowStore(db);
	const createdAt = new Date().toISOString();
	const project = { id: randomUUID(), name: "Project", status: "ready" as const, createdAt };
	const workspaceId = randomUUID();
	const workspace = {
		id: workspaceId,
		projectId: project.id,
		name: "Ticket checkout",
		branch: `forge/workspace/${workspaceId}`,
		status: "ready" as const,
		createdAt,
	};
	const path = join(root, "worktrees", workspaceId);
	const threadId = randomUUID();
	const pin = { providerId: randomUUID(), configuration: { kind: "openai" as const }, model: "pinned-model" };
	let runtime: AgentRuntimeView = {
		status: "running",
		turnId: "old-turn",
		items: [],
		requests: [],
		truncated: false,
	};
	let lifecycle = new Lifecycle();
	const umask = process.umask();
	let observing = false;
	const seeded = Promise.withResolvers<void>();
	const releaseObservation = Promise.withResolvers<void>();
	try {
		vi.spyOn(Configuration.prototype, "load").mockReturnValue({
			owner: "owner",
			origin: "https://forge.test",
			dataDirectory: root,
			port: 0,
			importHosts: [],
		});
		vi.spyOn(StaticAssets.prototype, "read").mockResolvedValue({
			bytes: Buffer.from("<!doctype html>"),
			type: "text/html",
			immutable: false,
		});
		vi.spyOn(CodexConnection.prototype, "initialize").mockResolvedValue();
		vi.spyOn(CodexConnection.prototype, "request").mockResolvedValue({ account: null, requiresOpenaiAuth: true });
		const reconcile = vi.spyOn(CodexAgentClient.prototype, "reconcile").mockResolvedValue({ state: "inactive" });
		vi.spyOn(CodexAgentClient.prototype, "read").mockImplementation(() => runtime);
		vi.spyOn(CodexAgentClient.prototype, "resume").mockImplementation(async () => runtime);
		vi.spyOn(CodexAgentClient.prototype, "options").mockResolvedValue({
			models: [{ id: pin.model, name: pin.model, isDefault: true, supportedReasoningEfforts: [] }],
			skills: [],
		});
		const send = vi.spyOn(CodexAgentClient.prototype, "send").mockImplementation(async () => {
			runtime = { ...runtime, status: "running", turnId: "new-turn" };
		});

		// The idle wait after the first tick exposes the scheduler's lifetime signal.
		// Release the next observation when that signal aborts, or after premature agent closure.
		const tick = TicketWorkflowService.prototype.tick;
		const any = AbortSignal.any.bind(AbortSignal);
		const get = AgentService.prototype.get;
		const observations = vi.spyOn(AgentService.prototype, "get");
		const ticks = vi.spyOn(TicketWorkflowService.prototype, "tick").mockImplementationOnce(async function (
			this: TicketWorkflowService,
			actor,
		) {
			await seeded.promise;
			await tick.call(this, actor);
			vi.spyOn(AbortSignal, "any").mockImplementationOnce((signals) => {
				signals[0]?.addEventListener("abort", () => releaseObservation.resolve(), { once: true });
				return any(signals);
			});
			observations.mockImplementationOnce(async function (this: AgentService, owner, id) {
				observing = true;
				await releaseObservation.promise;
				return get.call(this, owner, id);
			});
		});
		const shutdown = AgentService.prototype.shutdown;
		vi.spyOn(AgentService.prototype, "shutdown").mockImplementation(async function (this: AgentService) {
			await shutdown.call(this);
			releaseObservation.resolve();
		});
		await start(lifecycle);
		await expect.poll(() => ticks.mock.calls.length).toBe(1);
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.insert(project);
		const repositories = new RepositoryClient(root, [], files, git);
		await repositories.prepare(project.id);
		const baseSha = await new WorkspaceClient(root, files, git, repositories).prepare(workspace);
		const workspaces = new WorkspaceStore(db);
		await workspaces.insert(workspace);
		const tickets = new TicketStore(db);
		const agents = new AgentThreadStore(db);
		const ticket = await tickets.insert(
			{
				title: "Ordered work",
				description: "",
				projectId: project.id,
				executionSettings: { workflowPreset: "planner-subtasks" },
			},
			createdAt,
		);
		await agents.insert({
			id: threadId,
			projectId: project.id,
			workspaceId,
			managed: true,
			managedRole: "implementation",
			title: "Subtask 2",
			createdAt,
			status: "running",
			turnId: "old-turn",
			codexId: "saved-thread",
			provider: pin.configuration,
			providerId: pin.providerId,
			requests: [],
		});
		const job: TicketWorkflowRecord = {
			ticketId: ticket.id,
			phase: "implementation",
			state: "running",
			implementerId: threadId,
			turnId: "old-turn",
			executionRepositoryId: project.id,
			workspaceId,
			baseSha,
			subtaskIndex: 1,
			reservation: pin.providerId,
			implementationProviderSnapshot: pin,
			mergeAttempts: 0,
			approvedRevision: 1,
			plan: {
				revision: 1,
				text: "Approved plan",
				structured: {
					goals: "Implement search and filtering",
					scope: "Results",
					decisions: "Use existing search",
					acceptanceCriteria: "Filtering works",
					tests: "Test filtering",
					subtasks: ["Search", "Filter"].map((title, index) => ({
						number: index + 1,
						title,
						files: "src/results.ts",
						dependencies: index ? "1" : "None",
						expectedChanges: title,
						exclusions: "None",
						completionCriteria: `${title} works`,
					})),
				},
			},
		};
		await jobs.save(job, { status: "in-progress" });

		seeded.resolve();
		await expect.poll(() => observing).toBe(true);
		await lifecycle.shutdown();
		expect(await jobs.get(ticket.id)).toMatchObject({
			state: "running",
			turnId: "old-turn",
			subtaskIndex: 1,
		});

		lifecycle = new Lifecycle();
		runtime = { ...runtime, status: "interrupted" };
		ticks.mockClear();
		await start(lifecycle);
		await expect
			.poll(() => jobs.get(ticket.id))
			.toMatchObject({
				phase: "implementation",
				state: "running",
				turnId: "new-turn",
				subtaskIndex: 1,
				implementerId: threadId,
				workspaceId,
				implementationProviderSnapshot: pin,
			});
		await expect.poll(() => ticks.mock.calls.length).toBeGreaterThanOrEqual(2);
		await lifecycle.shutdown();
		expect(reconcile).toHaveBeenCalledOnce();
		expect(reconcile).toHaveBeenCalledWith("saved-thread", path, pin.configuration, project.id, undefined);
		expect(send).toHaveBeenCalledExactlyOnceWith(
			"saved-thread",
			path,
			expect.stringContaining("Implement only subtask 2: Filter."),
			expect.objectContaining({ model: pin.model }),
			expect.objectContaining({ providerId: pin.providerId }),
			expect.any(Function),
			undefined,
		);
	} finally {
		seeded.resolve();
		releaseObservation.resolve();
		try {
			await lifecycle.shutdown();
		} finally {
			vi.restoreAllMocks();
			process.umask(umask);
			await git.close();
			await db.close();
			await files.rm(root, { recursive: true, force: true });
		}
	}
}, 15_000);

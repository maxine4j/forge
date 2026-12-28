import type { Ticket } from "@forge/contracts/tickets";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, vi } from "vitest";

import { AgentExecutionTracker } from "../agents/agent-execution-tracker.ts";
import { AgentService, type IAgentWorkspaces } from "../agents/agent-service.ts";
import type { IAgentThreadStore } from "../agents/agent-thread-store.ts";
import type { AgentThreadRecord } from "../agents/types.ts";
import { AccessService } from "../auth/access-service.ts";
import type { ICodexAgentClient } from "../codex/codex-agent-client.ts";
import type { AgentRuntimeView } from "../codex/types.ts";
import type { IProjectService } from "../projects/project-service.ts";
import type { TicketPreemption, TicketWorkflowRecord } from "../tickets/types.ts";
import { RemoteTestMcpListener } from "./mcp.ts";
import type { RemoteTestResult, RemoteTestService } from "./service.ts";

test("remote test MCP validates input, checks live ownership and scopes log lookup to the bearer thread", async () => {
	const actor = { username: "owner" };
	const scope = { threadId: "forge-thread", ticketId: "TASK-267", projectId: "project", worktreePath: "/fixture" };
	const record: AgentThreadRecord = {
		id: scope.threadId,
		projectId: scope.projectId,
		workspaceId: "workspace",
		title: "TASK-267 implementation",
		createdAt: "2026-01-01T00:00:00.000Z",
		managed: true,
		managedRole: "implementation",
		codexId: "codex-thread",
		status: "running",
		requests: [],
		ticketOwnership: { ticketId: scope.ticketId },
	};
	const runtime: AgentRuntimeView = {
		status: "running",
		turnId: "turn",
		items: [],
		requests: [],
		truncated: false,
	};
	const workflow: TicketWorkflowRecord = {
		ticketId: scope.ticketId,
		implementerId: scope.threadId,
		workspaceId: record.workspaceId,
		executionRepositoryId: scope.projectId,
		phase: "implementation",
		state: "dispatching",
		previousTurnId: "previous",
		mergeAttempts: 0,
	};
	const workspace = {
		id: record.workspaceId,
		projectId: scope.projectId,
		name: "ticket-worktree",
		branch: "ticket",
		createdAt: record.createdAt,
		status: "ready" as const,
	};
	const workspaceLookup = vi.fn<IAgentWorkspaces["resolve"]>(async () => ({
		path: scope.worktreePath,
		workspace,
	}));
	const agents = new AgentService(
		{ get: async (id) => (id === record.id ? record : undefined) } as IAgentThreadStore,
		{ subscribe: () => () => {}, read: () => runtime } as Pick<
			ICodexAgentClient,
			"subscribe" | "read"
		> as ICodexAgentClient,
		{ resolve: workspaceLookup, get: vi.fn(), create: vi.fn(), retry: vi.fn(), tree: vi.fn() },
		{} as IProjectService,
		new AccessService({ owner: actor.username, origin: "https://forge.example.com" }),
		() => "unused",
		() => new Date(record.createdAt),
		new AgentExecutionTracker(),
	);
	const ticket: Ticket = {
		id: scope.ticketId,
		projectId: "ticket-project",
		status: "in-progress",
		priority: "P3",
		createdAt: record.createdAt,
		title: "Remote tests",
		description: "",
	};
	let preemption: TicketPreemption | undefined;
	const stores = {
		tickets: { get: async () => ticket },
		workflows: { get: async () => workflow, preemption: async () => preemption },
	};
	let credential = 0;
	const jobId = "remote-job";
	const pending: RemoteTestResult = { status: "pending", exitCode: null, output: "", truncated: false, detail: null };
	let log = pending;
	const runCommand = vi.fn<RemoteTestService["runCommand"]>(async () => ({ jobId }));
	const getLogs = vi.fn<RemoteTestService["getLogs"]>(async (threadId, id) => {
		if (threadId !== scope.threadId || id !== jobId) throw new Error("Remote test job not found.");
		return log;
	});
	const listener = new RemoteTestMcpListener(
		{
			resolveScope: (threadId) => agents.remoteTestScope(actor, threadId, stores),
			remoteTests: { runCommand, getLogs },
		},
		() => String(++credential),
	);
	const first = new Client({ name: "implementer", version: "1" });
	const second = new Client({ name: "other-thread", version: "1" });
	await listener.listen();
	try {
		for (const [client, id] of [
			[first, scope.threadId],
			[second, "other-thread"],
		] as const) {
			const options = listener.options(id);
			await client.connect(
				new StreamableHTTPClientTransport(new URL(options.url), {
					requestInit: { headers: options.http_headers },
				}),
			);
		}
		expect(first.getServerVersion()?.name).toBe("forge_remote_tests");
		expect((await first.listTools()).tools).toMatchObject([
			{ name: "run_command", inputSchema: { required: ["command"], additionalProperties: false } },
			{ name: "get_logs", inputSchema: { required: ["jobId"], additionalProperties: false } },
		]);
		const run = (args: Record<string, unknown>) => first.callTool({ name: "run_command", arguments: args });
		const logs = (client = first, args: Record<string, unknown> = { jobId }) =>
			client.callTool({ name: "get_logs", arguments: args });
		const command = "  printf 'hello\\n'\nexit 23\n";
		for (const args of [
			{},
			{ command: 12 },
			{ command: " \n" },
			{ command: "a".repeat(8193) },
			{ command: "é".repeat(4097) },
			{ command, threadId: "spoofed" },
		])
			expect(await run(args)).toMatchObject({ isError: true, structuredContent: { code: "invalid-request" } });
		expect(await logs(first, { jobId, threadId: "spoofed" })).toMatchObject({ isError: true });
		expect(runCommand).not.toHaveBeenCalled();
		expect(getLogs).not.toHaveBeenCalled();

		expect(await run({ command })).toMatchObject({ structuredContent: { jobId } });
		expect(runCommand).toHaveBeenLastCalledWith(scope, command);
		expect(await logs()).toMatchObject({ structuredContent: pending });
		expect(await logs(second)).toMatchObject({ isError: true, structuredContent: { code: "not-found" } });
		expect(getLogs).toHaveBeenLastCalledWith("other-thread", jobId);

		workflow.phase = "rebase";
		workflow.state = "running";
		const providerError = "Configure a GitHub Actions destination in Forge settings or run tests locally.";
		runCommand.mockRejectedValueOnce(new Error(providerError));
		expect(await run({ command })).toMatchObject({
			isError: true,
			structuredContent: { code: "unavailable", message: providerError },
		});
		expect(runCommand).toHaveBeenCalledTimes(2);
		workflow.implementerId = "replacement";
		expect(await run({ command })).toMatchObject({
			isError: true,
			structuredContent: { code: "inactive-implementer" },
		});
		workflow.implementerId = scope.threadId;
		workflow.previousTurnId = runtime.turnId!;
		expect(await run({ command })).toMatchObject({
			isError: true,
			structuredContent: { code: "inactive-implementer" },
		});
		workflow.previousTurnId = "previous";
		preemption = { ticketId: scope.ticketId, threadId: scope.threadId };
		expect(await run({ command })).toMatchObject({
			isError: true,
			structuredContent: { code: "inactive-implementer" },
		});
		preemption = undefined;
		ticket.archivedAt = record.createdAt;
		expect(await run({ command })).toMatchObject({
			isError: true,
			structuredContent: { code: "inactive-implementer" },
		});
		delete ticket.archivedAt;
		workspaceLookup.mockRejectedValueOnce(new Error("Workspace gone"));
		expect(await run({ command })).toMatchObject({
			isError: true,
			structuredContent: { code: "inactive-implementer" },
		});
		runtime.status = "completed";
		expect(await run({ command })).toMatchObject({
			isError: true,
			structuredContent: { code: "inactive-implementer" },
		});
		expect(runCommand).toHaveBeenCalledTimes(2);

		log = { status: "failed", exitCode: 23, output: "command tail", truncated: true, detail: null };
		expect(await logs()).toMatchObject({ structuredContent: log });
		log = { ...log, output: "", truncated: false, detail: "Logs expired." };
		expect(await logs()).toMatchObject({ structuredContent: log });
	} finally {
		await Promise.allSettled([first.close(), second.close()]);
		await listener.close();
		await agents.shutdown();
	}
});

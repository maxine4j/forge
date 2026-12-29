import type { AgentOptions } from "@forge/contracts/agents";
import { expect, test, vi } from "vitest";

import type { ICodexAgentConnection } from "../accounts/codex-connection.ts";
import { CodexRequestNotSent, CodexRpcError } from "../accounts/codex-connection.ts";
import type { BacklogMcpOptions } from "../backlog-mcp/types.ts";
import { SqliteDatabase } from "../database/sqlite-database.ts";
import type { PrivateMcpOptions } from "../mcp/private-http-listener.ts";
import { AgentRuntimeMetrics, AgentRuntimeMetricsStore } from "./agent-runtime-metrics.ts";
import { CodexAgentClient } from "./codex-agent-client.ts";

const setup = (
	tracker?: { track: ReturnType<typeof vi.fn> },
	typescriptMcp?: { command: string; bridge: string },
	backlogMcp?: (projectId: string) => BacklogMcpOptions,
	previewMcp?: (chatId: string) => PrivateMcpOptions,
	ollamaModels?: (endpoint: string) => Promise<AgentOptions["models"]>,
	runtimeMetrics?: AgentRuntimeMetrics,
	remoteTestsMcp?: (threadId: string) => PrivateMcpOptions | undefined,
) => {
	let notify: (method: string, params: unknown) => void = () => {};
	let request: (id: string | number, method: string, params: unknown) => boolean = () => false;
	let sequence = 0;
	let requestSequence = 0;
	let epoch = 0;
	const rpc = vi.fn(async (method: string, params: unknown): Promise<unknown> => {
		if (method === "thread/start")
			return {
				model: "runtime-default",
				thread: {
					id: `codex-${++sequence}`,
					historyMode: "paginated",
					turns: [],
					status: { type: "idle" },
					cwd: (params as { cwd: string }).cwd,
				},
			};
		if (method === "thread/resume" || method === "thread/read")
			return {
				thread: {
					id: "codex-1",
					cwd: "/data/worktrees/one",
					historyMode: "paginated",
					status: { type: "idle" },
					turns: [],
				},
			};
		if (method === "thread/turns/list")
			return {
				data: [
					{
						id: "old",
						status: "completed",
						items: [{ id: "a", type: "agentMessage", text: "Previous answer" }],
					},
				],
				nextCursor: null,
			};
		if (method === "thread/items/list")
			return {
				data: [{ turnId: "old", item: { id: "a", type: "agentMessage", text: "Previous answer" } }],
				nextCursor: null,
			};
		if (method === "turn/start") {
			const { threadId } = params as { threadId: string };
			notify("turn/started", { threadId, turn: { id: "turn-1", status: "inProgress", items: [] } });
			return { turn: { id: "turn-1", status: "inProgress", items: [] } };
		}
		return {};
	});
	const respond = vi.fn();
	const initialize = vi.fn(async () => {});
	const connection: ICodexAgentConnection = {
		executionEpoch: () => epoch,
		initialize,
		restart: async () => {},
		close: async () => {},
		request: rpc,
		respond,
		subscribe: (listener) => {
			notify = listener;
			return () => {};
		},
		subscribeRequests: (listener) => {
			request = listener;
			return () => {};
		},
	};
	return {
		client: new CodexAgentClient(
			connection,
			async (path) => path,
			() => `request-${++requestSequence}`,
			tracker,
			typescriptMcp,
			backlogMcp,
			previewMcp,
			ollamaModels,
			runtimeMetrics,
			remoteTestsMcp,
		),
		initialize,
		rpc,
		respond,
		notify: (method: string, params: unknown) => {
			if (method === "connection/lost") epoch++;
			notify(method, params);
		},
		request: (id: string | number, method: string, params: unknown) => request(id, method, params),
	};
};

test("records exclusive tool and wait time, and retains retries on a successful turn", async () => {
	const database = new SqliteDatabase(":memory:");
	await database.initialize();
	try {
		let now = 1000;
		const store = new AgentRuntimeMetricsStore(database);
		await store.initialize();
		const failed = vi.fn();
		const metrics = new AgentRuntimeMetrics(
			store,
			() => now,
			() => now,
			failed,
		);
		const { client, notify, request } = setup(undefined, undefined, undefined, undefined, undefined, metrics);
		const path = "/data/worktrees/one";
		const threadId = await client.start(path);
		await client.send(threadId, path, "Work", undefined, { projectId: "repo", phase: "chat" });
		const turn = { threadId, turnId: "turn-1" };
		notify("item/started", { ...turn, item: { id: "one", type: "commandExecution" } });
		now += 100;
		notify("item/started", { ...turn, item: { id: "two", type: "mcpToolCall" } });
		now += 100;
		expect(request(1, "item/commandExecution/requestApproval", turn)).toBe(true);
		now += 150;
		expect(
			request(2, "item/tool/requestUserInput", {
				...turn,
				questions: [{ id: "question", question: "Proceed?", isSecret: false }],
			}),
		).toBe(true);
		now += 150;
		client.reply(threadId, { requestId: "request-1", decision: "accept" });
		now += 50;
		notify("serverRequest/resolved", { threadId, requestId: 2 });
		now += 150;
		const failure = { ...turn, item: { id: "one", type: "commandExecution", exitCode: 1 } };
		notify("item/completed", failure);
		notify("item/completed", failure);
		notify("error", {
			...turn,
			willRetry: true,
			error: { codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } },
		});
		now += 100;
		notify("item/completed", { ...turn, item: { id: "two", type: "mcpToolCall" } });
		notify("turn/completed", { threadId, turn: { id: turn.turnId, status: "completed", items: [] } });
		await metrics.close();
		expect(failed).not.toHaveBeenCalled();
		expect(await store.read(0, now)).toEqual({
			activity: [
				{ providerId: null, providerKind: "openai", phase: "chat", activity: "approval", seconds: 0.3 },
				{ providerId: null, providerKind: "openai", phase: "chat", activity: "clarification", seconds: 0.05 },
				{ providerId: null, providerKind: "openai", phase: "chat", activity: "tool", seconds: 0.45 },
			],
			issues: [
				{
					providerId: null,
					providerKind: "openai",
					phase: "chat",
					event: "provider-retry",
					cause: "rate-limit",
					count: 1,
				},
				{
					providerId: null,
					providerKind: "openai",
					phase: "chat",
					event: "tool-failure",
					cause: "tool",
					count: 1,
				},
			],
		});
	} finally {
		await database.close();
	}
});

/** Minimal JPEG whose first start-of-frame marker declares the given dimensions. */
const jpegBase64 = (width: number, height: number): string =>
	Buffer.from([
		0xff,
		0xd8, // SOI
		0xff,
		0xc0,
		0x00,
		0x0b,
		0x08, // SOF0 with one component
		(height >> 8) & 0xff,
		height & 0xff,
		(width >> 8) & 0xff,
		width & 0xff,
		0x01,
		0x01,
		0x11,
		0x00,
		0xff,
		0xd9, // EOI
	]).toString("base64");

test("reserved MCP options accompany start, resume and recovery with fresh project credentials", async () => {
	let revision = 0;
	const backlog = vi.fn((projectId: string): BacklogMcpOptions => ({
		url: "http://127.0.0.1:12345/mcp",
		http_headers: { Authorization: `Bearer fixture-${projectId}-${++revision}` },
		enabled: true,
		required: false,
	}));
	const preview = vi.fn((chatId: string): PrivateMcpOptions => ({
		url: "http://127.0.0.1:54321/mcp",
		http_headers: { Authorization: `Bearer fixture-${chatId}` },
		enabled: true,
		required: false,
	}));
	const { client, rpc, notify } = setup(
		undefined,
		{
			command: "/runtime/node",
			bridge: "/app/dist/typescript-lsp/main.js",
		},
		backlog,
		preview,
	);
	const path = "/data/worktrees/one";
	const projectId = "project-one";
	const expected = {
		cwd: path,
		config: expect.objectContaining({
			"mcp_servers.forge_typescript": {
				command: "/runtime/node",
				args: ["/app/dist/typescript-lsp/main.js", path],
				cwd: path,
				enabled: true,
				required: false,
				startup_timeout_sec: 30,
				tool_timeout_sec: 35,
			},
		}),
	};
	const chatId = "chat-one";
	const id = await client.start(path, undefined, projectId, chatId);
	expect(rpc).toHaveBeenCalledWith("thread/start", expect.objectContaining(expected));
	await client.resume(id, path, undefined, projectId, chatId);
	notify("connection/lost", {});
	await client.reconcile(id, path, undefined, projectId, chatId);
	const resumes = rpc.mock.calls.filter(([method]) => method === "thread/resume");
	expect(resumes).toHaveLength(2);
	for (const [, options] of resumes) expect(options).toMatchObject(expected);
	expect(backlog.mock.calls).toEqual([[projectId], [projectId], [projectId]]);
	const runtimeCalls = rpc.mock.calls.filter(([method]) => ["thread/start", "thread/resume"].includes(method));
	for (const [index, [, options]] of runtimeCalls.entries())
		expect(options).toMatchObject({
			config: {
				"mcp_servers.forge_backlog": {
					...backlog.mock.results[index]!.value,
					default_tools_approval_mode: "approve",
				},
				"mcp_servers.forge_web_preview": {
					...preview.mock.results[index]!.value,
					default_tools_approval_mode: "approve",
				},
			},
		});
	await client.start(path, undefined, projectId);
	expect(rpc.mock.lastCall?.[1]).not.toHaveProperty(["config", "mcp_servers.forge_web_preview"]);
	expect(preview.mock.calls).toEqual([[chatId], [chatId], [chatId]]);
});

test("remote test configuration uses the durable Implementer ID on start, resume and recovery", async () => {
	let revision = 0;
	const remote = vi.fn((threadId: string): PrivateMcpOptions | undefined => ({
		url: "http://127.0.0.1:12345/mcp",
		http_headers: { Authorization: `Bearer ${threadId}-${++revision}` },
		enabled: true,
		required: false,
	}));
	const { client, rpc, notify } = setup(undefined, undefined, undefined, undefined, undefined, undefined, remote);
	const path = "/data/worktrees/one";
	const project = "project-one";
	const thread = "forge-thread-one";
	const implementer = { role: "implementation" as const, threadId: thread };
	const provider = { kind: "openai" as const, compactionThresholdTokens: 10000 };
	const id = await client.start(path, provider, project, undefined, undefined, implementer);
	await client.resume(id, path, provider, project, undefined, implementer);
	notify("connection/lost", {});
	await client.reconcile(id, path, provider, project, undefined, undefined, implementer);
	const runtimeCalls = rpc.mock.calls.filter(([method]) => ["thread/start", "thread/resume"].includes(method));
	expect(runtimeCalls).toHaveLength(3);
	for (const [index, [, params]] of runtimeCalls.entries())
		expect(params).toMatchObject({
			config: {
				model_auto_compact_token_limit: 10000,
				"mcp_servers.forge_remote_tests": {
					url: "http://127.0.0.1:12345/mcp",
					http_headers: { Authorization: `Bearer ${thread}-${index + 1}` },
					enabled: true,
					required: false,
					default_tools_approval_mode: "approve",
				},
			},
		});
	const remoteConfig = ["config", "mcp_servers.forge_remote_tests"];
	for (const role of ["planning", "code-review", undefined] as const) {
		await client.start(path, undefined, project, undefined, undefined, role);
		expect(rpc.mock.lastCall?.[1]).not.toHaveProperty(remoteConfig);
	}
	await client.start(path, undefined, project, "standalone");
	expect(rpc.mock.lastCall?.[1]).not.toHaveProperty(remoteConfig);
	await client.start(path, undefined, project, undefined, undefined, "implementation");
	expect(rpc.mock.lastCall?.[1]).not.toHaveProperty(remoteConfig);
	expect(remote.mock.calls).toEqual([[thread], [thread], [thread]]);
	remote.mockReturnValueOnce(undefined);
	await client.start(path, undefined, project, undefined, undefined, implementer);
	expect(rpc.mock.lastCall?.[1]).not.toHaveProperty(remoteConfig);
});

test("code-review role enforces read-only runtime options at start, resume and recovery", async () => {
	const backlog = vi.fn((projectId: string): BacklogMcpOptions => ({
		url: "http://127.0.0.1:12345/mcp",
		http_headers: { Authorization: `Bearer fixture-${projectId}` },
		enabled: true,
		required: false,
	}));
	const { client, rpc } = setup(undefined, undefined, backlog);
	const path = "/data/worktrees/one";
	const projectId = "project-one";
	const chatId = "chat-one";
	const id = await client.start(path, undefined, projectId, chatId, undefined, "code-review");
	await client.resume(id, path, undefined, projectId, chatId, "code-review");
	await client.reconcile(id, path, undefined, projectId, chatId, undefined, "code-review");
	const runtimeCalls = rpc.mock.calls.filter(([method]) => ["thread/start", "thread/resume"].includes(method));
	expect(runtimeCalls).toHaveLength(3);
	for (const [, options] of runtimeCalls) {
		expect(options).toMatchObject({
			sandbox: "read-only",
			approvalPolicy: "never",
			config: {
				web_search: "disabled",
				"mcp_servers.forge_backlog": expect.objectContaining({
					disabled_tools: [
						"create_ticket",
						"update_ticket",
						"set_ticket_priority",
						"create_epic",
						"update_epic",
					],
				}),
			},
		});
	}
	// A non-review role keeps the previous unrestricted runtime options.
	await client.start(path, undefined, projectId, chatId, undefined, "implementation");
	expect(rpc).toHaveBeenLastCalledWith(
		"thread/start",
		expect.objectContaining({
			sandbox: "danger-full-access",
			approvalPolicy: "on-request",
		}),
	);
	const last = rpc.mock.lastCall?.[1] as { config: Record<string, unknown> };
	expect(last.config).not.toHaveProperty("web_search");
	expect(last.config["mcp_servers.forge_backlog"]).not.toHaveProperty("disabled_tools");
});

test("code-review send forces never approvals without settings, and role does not alter other turns", async () => {
	const { client, rpc, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Review", undefined, undefined, undefined, undefined, "code-review");
	expect(rpc).toHaveBeenLastCalledWith("turn/start", expect.objectContaining({ approvalPolicy: "never" }));
	const review = rpc.mock.lastCall?.[1] as Record<string, unknown>;
	expect(review).not.toHaveProperty("approvalsReviewer");
	expect(review).not.toHaveProperty("model");
	notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "completed", items: [] } });
	await client.send(id, "/data/worktrees/one", "Work");
	const plain = rpc.mock.lastCall?.[1] as Record<string, unknown>;
	expect(plain).not.toHaveProperty("approvalPolicy");
});

test("MCP activity includes tool identity, completion and bounded errors", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	notify("item/completed", {
		threadId: id,
		item: {
			id: "tool",
			type: "mcpToolCall",
			server: "forge_typescript",
			tool: "hover",
			status: "failed",
			error: { message: "Compiler missing" },
		},
	});
	expect(client.read(id).items).toContainEqual(
		expect.objectContaining({
			title: "forge_typescript/hover",
			status: "failed",
			text: "forge_typescript/hover: failed\nCompiler missing",
		}),
	);
	notify("item/completed", {
		threadId: id,
		item: {
			id: "backlog-rejected",
			type: "mcpToolCall",
			server: "forge_backlog",
			tool: "update_ticket",
			status: "completed",
			result: {
				isError: true,
				content: [],
				structuredContent: { code: "not-found", message: "No item in this project." },
			},
		},
	});
	expect(client.read(id).items).toContainEqual(
		expect.objectContaining({
			id: "backlog-rejected",
			status: "failed",
			text: "forge_backlog/update_ticket: failed\nNo item in this project.",
		}),
	);
	notify("item/completed", {
		threadId: id,
		item: {
			id: "unavailable",
			type: "mcpToolCall",
			server: "forge_typescript",
			tool: "diagnostics",
			status: "completed",
			result: {
				content: [],
				structuredContent: { status: "unavailable", message: "Install package dependencies" },
			},
		},
	});
	expect(client.read(id).items).toContainEqual(
		expect.objectContaining({
			id: "unavailable",
			status: "failed",
			text: "forge_typescript/diagnostics: failed\nInstall package dependencies",
		}),
	);
});

test("worktree release blocks racing runtime requests while preserving history and unrelated checkouts", async () => {
	const { client, rpc } = setup();
	const original = rpc.getMockImplementation()!;
	let started = () => {};
	let finish = () => {};
	const starting = new Promise<void>((resolve) => {
		started = resolve;
	});
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	rpc.mockImplementation(async (method, params) => {
		if (method === "thread/start") {
			started();
			await pending;
		}
		return original(method, params);
	});
	const start = client.start("/data/worktrees/one");
	await starting;
	const release = vi.fn(async () => {});
	const released = client.releaseWorktree("/data/worktrees/one", release);
	expect(release).not.toHaveBeenCalled();
	finish();
	const id = await start;
	await released;
	expect(release).toHaveBeenCalledOnce();
	await expect(client.resume(id, "/data/worktrees/one")).rejects.toThrow("agent-unavailable");
	await expect(client.start("/data/worktrees/one")).rejects.toThrow("agent-unavailable");
	await expect(client.start("/data/worktrees/two")).resolves.toBeTruthy();
	await expect(client.loadHistory(id)).resolves.toMatchObject({ items: expect.any(Array) });
});

test("routes Ollama start and resume overrides, rejects mismatched reconciliation, and keeps OpenAI requests compatible", async () => {
	const { client, rpc } = setup();
	const path = "/data/worktrees/one";
	const model = "local:latest";
	const provider = {
		kind: "ollama",
		endpoint: "http://ollama.internal/v1",
		model,
		compactionThresholdTokens: 8000,
	} as const;
	const thread = {
		id: "codex-1",
		cwd: path,
		historyMode: "paginated",
		status: { type: "idle" },
		turns: [],
		modelProvider: "forge_ollama",
	};
	const result = { thread, model, modelProvider: "forge_ollama" };
	const runtimeOptions = {
		cwd: path,
		sandbox: "danger-full-access",
		approvalPolicy: "on-request",
		config: { features: { multi_agent: false } },
	};
	rpc.mockResolvedValueOnce(result);
	const id = await client.start(path, provider);
	const ollamaOptions = {
		...runtimeOptions,
		model,
		modelProvider: "forge_ollama",
		config: {
			...runtimeOptions.config,
			model_auto_compact_token_limit: 8000,
			web_search: "disabled",
			model_providers: {
				forge_ollama: {
					name: "Ollama",
					base_url: provider.endpoint,
					wire_api: "responses",
					requires_openai_auth: false,
				},
			},
		},
	};
	expect(rpc).toHaveBeenLastCalledWith("thread/start", ollamaOptions);
	const resumeOptions = { ...ollamaOptions, threadId: id, excludeTurns: true };
	rpc.mockResolvedValueOnce(result);
	await client.resume(id, path, provider);
	expect(rpc).toHaveBeenCalledWith("thread/resume", resumeOptions);
	rpc.mockResolvedValueOnce({ ...result, modelProvider: "openai" });
	expect(await client.reconcile(id, path, provider)).toEqual({ state: "unavailable" });
	expect(rpc).toHaveBeenLastCalledWith("thread/resume", resumeOptions);
	rpc.mockResolvedValueOnce(result);
	expect(await client.reconcile(id, path, provider)).toEqual({ state: "inactive" });
	await client.start(path, { kind: "openai" });
	expect(rpc).toHaveBeenLastCalledWith("thread/start", runtimeOptions);
});

test.each([
	[new CodexRpcError(-32600, "no rollout found for thread id codex-1"), "missing"],
	[new CodexRpcError(-32600, "thread not loaded: codex-1"), "unavailable"],
	[new CodexRpcError(-32603, "no rollout found for thread id codex-1"), "unavailable"],
	[new CodexRpcError(-32600, "authentication required"), "unavailable"],
	[new Error("request deadline exceeded"), "unavailable"],
])("reconciliation requires authoritative missing-thread evidence: %s", async (error, state) => {
	const f = setup();
	f.rpc.mockRejectedValueOnce(error);
	expect(await f.client.reconcile("codex-1", "/data/worktrees/one")).toEqual({ state });
});

test("inactive execution settles independently of failing history and ignores stale notifications", async () => {
	const f = setup();
	const id = await f.client.start("/data/worktrees/one");
	await f.client.send(id, "/data/worktrees/one", "Work");
	const rpc = f.rpc.getMockImplementation()!;
	f.rpc.mockImplementation(async (method, params) => {
		if (method === "thread/items/list") throw new Error("history unavailable");
		return rpc(method, params);
	});
	expect(await f.client.reconcile(id, "/data/worktrees/one")).toEqual({ state: "inactive" });
	expect(f.rpc.mock.calls.some(([method]) => method === "thread/items/list")).toBe(false);
	f.notify("turn/started", { threadId: id, turn: { id: "turn-1", status: "inProgress", items: [] } });
	f.notify("thread/status/changed", { threadId: id, status: { type: "notLoaded" } });
	expect(f.client.read(id).status).toBe("interrupted");
	// A later history load must not replace the settled execution with historical completion.
	f.rpc.mockImplementation(rpc);
	expect((await f.client.resume(id, "/data/worktrees/one")).status).toBe("interrupted");
});

test("ambiguous creation needs process lifecycle evidence before releasing an unidentified slot", async () => {
	const f = setup();
	f.rpc.mockRejectedValueOnce(new Error("ambiguous creation"));
	await expect(f.client.start("/data/worktrees/one")).rejects.toThrow("agent-unavailable");
	expect(await f.client.reconcile()).toEqual({ state: "unavailable" });
	f.notify("connection/lost", {});
	expect(await f.client.reconcile()).toEqual({ state: "inactive" });
	expect(f.rpc).toHaveBeenCalledTimes(1);
});

test("active reconciliation uses the current turn; interruption alone retains execution", async () => {
	const f = setup();
	f.rpc
		.mockResolvedValueOnce({
			thread: {
				id: "codex-1",
				cwd: "/data/worktrees/one",
				historyMode: "paginated",
				status: { type: "active" },
				turns: [],
			},
		})
		.mockResolvedValueOnce({ data: [{ id: "current", status: "inProgress", items: [] }], nextCursor: null });
	expect(await f.client.reconcile("codex-1", "/data/worktrees/one")).toEqual({ state: "active", turnId: "current" });
	await f.client.interrupt("codex-1", "current");
	expect(f.client.read("codex-1").status).toBe("running");
	f.notify("turn/completed", { threadId: "codex-1", turn: { id: "current", status: "interrupted", items: [] } });
	expect(f.client.read("codex-1").status).toBe("interrupted");
});

test("registers usage attribution and the runtime default model before submitting the turn", async () => {
	const track = vi.fn();
	const { client, rpc } = setup({ track });
	const id = await client.start("/data/worktrees/one");
	const scope = { projectId: "project", ticketId: "TASK-1", phase: "implementation" } as const;
	await client.send(id, "/data/worktrees/one", "Work", undefined, scope);
	expect(track).toHaveBeenCalledWith(id, { ...scope, providerKind: "openai" }, "runtime-default");
	expect(track.mock.invocationCallOrder[0]).toBeLessThan(rpc.mock.invocationCallOrder[1]!);
});

test("context usage follows the latest window sample and can decrease after compaction", async () => {
	const { client, notify } = setup();
	const listener = vi.fn();
	client.subscribe(listener);
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Work");
	const update = (used: number, turnId = "turn-1") =>
		notify("thread/tokenUsage/updated", {
			threadId: id,
			turnId,
			tokenUsage: { last: { totalTokens: used }, total: { totalTokens: 99000 }, modelContextWindow: 128000 },
		});
	update(32000);
	expect(client.read(id).contextWindow).toEqual({ used: 32000, max: 128000 });
	expect(listener).toHaveBeenLastCalledWith(id, true, undefined);
	update(64000, "older-turn");
	expect(client.read(id).contextWindow?.used).toBe(32000);
	update(4000);
	expect(client.read(id).contextWindow?.used).toBe(4000);
	await client.resume(id, "/data/worktrees/one");
	expect(client.read(id).contextWindow).toEqual({ used: 4000, max: 128000 });
});

test("turn context retains a threshold crossing after compaction", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Work");
	for (const used of [96000, 4000])
		notify("thread/tokenUsage/updated", {
			threadId: id,
			turnId: "turn-1",
			tokenUsage: { last: { totalTokens: used }, modelContextWindow: 128000 },
		});
	expect(client.contextSample(id, "turn-1")).toEqual({ used: 4000, peak: 96000, max: 128000, crossed: true });
	expect(client.contextSample(id, "other")).toBeUndefined();
});

test("equal samples retain their turn identity even before a start reply", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	for (const turnId of ["old", "new"])
		notify("thread/tokenUsage/updated", {
			threadId: id,
			turnId,
			tokenUsage: { last: { totalTokens: 96000 }, modelContextWindow: 128000 },
		});
	expect(client.contextSample(id, "new")).toEqual({ used: 96000, peak: 96000, max: 128000, crossed: true });
	expect(client.contextSample(id, "old")).toEqual({ used: 96000, peak: 96000, max: 128000, crossed: true });
});

test("retains current-turn usage without a model window and isolates delayed samples", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Work");
	const update = (turnId: string, totalTokens: number) =>
		notify("thread/tokenUsage/updated", { threadId: id, turnId, tokenUsage: { last: { totalTokens } } });
	update("turn-1", 8000);
	update("older-turn", 32000);
	update("turn-1", 2000);
	expect(client.contextSample(id, "turn-1")).toEqual({ used: 2000, peak: 8000, crossed: false });
	expect(client.contextSample(id, "older-turn")?.peak).toBe(32000);
	expect(client.read(id).contextWindow).toBeUndefined();
});

test("captures only the completed turn's final answer", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Report");
	notify("item/completed", {
		threadId: id,
		turnId: "turn-1",
		item: { id: "a", type: "agentMessage", phase: "commentary", text: "Working" },
	});
	notify("item/completed", {
		threadId: id,
		turnId: "turn-1",
		item: { id: "b", type: "agentMessage", phase: "final_answer", text: '{"status":"complete"}' },
	});
	expect(client.read(id).finalAnswer).toBe('{"status":"complete"}');
	expect(client.read(id).items.find((item) => item.id === "a")?.finalAnswer).toBeUndefined();
	expect(client.read(id).items.find((item) => item.id === "b")?.finalAnswer).toBe(true);
	notify("item/agentMessage/delta", { threadId: id, itemId: "b", delta: " " });
	expect(client.read(id).items.find((item) => item.id === "b")?.finalAnswer).toBeUndefined();
	notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "completed", items: [] } });
});

test("history captures the final answer belonging to the latest completed turn", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", turns: [], status: { type: "idle" } },
	});
	rpc.mockResolvedValueOnce({
		data: [
			{ id: "new", status: "completed", items: [] },
			{ id: "old", status: "completed", items: [] },
		],
		nextCursor: null,
	});
	rpc.mockResolvedValueOnce({
		data: [
			{ turnId: "new", item: { id: "new-answer", type: "agentMessage", phase: "final_answer", text: "new" } },
			{ turnId: "old", item: { id: "old-answer", type: "agentMessage", phase: "final_answer", text: "old" } },
		],
		nextCursor: null,
	});
	const restored = await client.resume(id, "/data/worktrees/one");
	expect(restored.finalAnswer).toBe("new");
	expect(restored.items.map((item) => item.finalAnswer)).toEqual([true, true]);
});

test.each([undefined, null, "commentary"])("marks terminal JSON with phase %s after completion", async (phase) => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Report");
	const text = 'I found the implementation files.\n\n{"status":"complete","summary":"Done"}';
	notify("item/completed", {
		threadId: id,
		turnId: "turn-1",
		item: { id: "report", type: "agentMessage", phase, text },
	});
	notify("item/completed", {
		threadId: id,
		turnId: "older-turn",
		item: { id: "stale", type: "agentMessage", text: '{"status":"complete"}' },
	});
	expect(client.read(id).items.find((item) => item.id === "report")?.finalAnswer).toBeUndefined();
	notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "completed", items: [] } });
	expect(client.read(id).finalAnswer).toBeUndefined();
	expect(client.read(id).terminalItem).toEqual({ turnId: "turn-1", itemId: "report", text });
	const marked = client.read(id).items.filter((item) => item.finalAnswer);
	expect(marked.map((item) => item.id)).toEqual(["report"]);
	await client.send(id, "/data/worktrees/one", "New turn");
	expect(client.read(id).terminalItem).toBeUndefined();
});

test("history formats only terminal JSON and limits report capture to the latest turn", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	const text = '{"status":"handoff","handover":"Located the tests"}';
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", turns: [], status: { type: "idle" } },
	});
	rpc.mockResolvedValueOnce({
		data: [
			{ id: "new", status: "completed", items: [] },
			{ id: "old", status: "completed", items: [] },
		],
		nextCursor: null,
	});
	rpc.mockResolvedValueOnce({
		data: [
			{ turnId: "new", item: { id: "tool", type: "commandExecution", command: "git status" } },
			{ turnId: "new", item: { id: "report", type: "agentMessage", text } },
			{ turnId: "old", item: { id: "old-answer", type: "agentMessage", phase: null, text } },
			{ turnId: "old", item: { id: "old-progress", type: "agentMessage", phase: "commentary", text } },
		],
		nextCursor: null,
	});
	const restored = await client.resume(id, "/data/worktrees/one");
	expect(restored.finalAnswer).toBeUndefined();
	expect(restored.terminalItem).toEqual({ turnId: "new", itemId: "tool" });
	expect(restored.items.filter((item) => item.finalAnswer).map((item) => item.id)).toEqual(["old-answer"]);
});

test("reads paginated history without resuming or needing a working directory", async () => {
	const { client, rpc } = setup();
	const view = await client.loadHistory("codex-1");
	expect(view.items).toEqual([{ id: "a", role: "assistant", text: "Previous answer" }]);
	expect(rpc.mock.calls.map(([method]) => method)).toEqual(["thread/read", "thread/turns/list", "thread/items/list"]);
});

test("reads bounded ticket chat excerpts in order without loading a transcript", async () => {
	const { client, rpc } = setup();
	rpc.mockResolvedValueOnce({
		data: [
			{ turnId: "turn", item: { id: "latest", type: "agentMessage", text: "Latest\nmessage" } },
			{ turnId: "turn", item: { id: "tool", type: "commandExecution", aggregatedOutput: "Tool output" } },
		],
		nextCursor: "older",
	});
	rpc.mockResolvedValueOnce({
		data: [
			{ turnId: "turn", item: { id: "progress", type: "agentMessage", text: "a".repeat(300) } },
			{
				turnId: "turn",
				item: { id: "prompt", type: "userMessage", content: [{ type: "text", text: "Prompt" }] },
			},
			{ turnId: "older", item: { id: "older", type: "agentMessage", text: "Older answer" } },
		],
		nextCursor: "oldest",
	});
	await expect(client.readChatPreview("codex-1")).resolves.toEqual([
		{ role: "user", text: "Prompt" },
		{ role: "assistant", text: `${"a".repeat(239)}…` },
		{ role: "assistant", text: "Latest message" },
	]);
	expect(rpc.mock.calls.map(([method]) => method)).toEqual(["thread/items/list", "thread/items/list"]);
	expect(rpc).toHaveBeenLastCalledWith("thread/items/list", {
		threadId: "codex-1",
		limit: 20,
		sortDirection: "desc",
		cursor: "older",
	});
	expect(() => client.read("codex-1")).toThrow("agent-unavailable");
});

test("loads a preview, prefers the Codex name, and accepts a name update after settlement", async () => {
	const { client, rpc, notify } = setup();
	const thread = {
		id: "codex-1",
		cwd: "/data/worktrees/one",
		historyMode: "paginated",
		turns: [],
		status: { type: "idle" },
		preview: "First message",
	};
	rpc.mockResolvedValueOnce({ thread });
	const id = await client.start(thread.cwd);
	expect(client.read(id).displayTitle).toBe("First message");
	rpc.mockResolvedValueOnce({ thread: { ...thread, name: "Saved title" } });
	expect((await client.loadHistory(id)).displayTitle).toBe("Saved title");
	await client.send(id, thread.cwd, "New turn");
	notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "completed", items: [] } });
	const changed = vi.fn();
	client.subscribe(changed);
	notify("thread/name/updated", { threadId: id, threadName: "  Updated\n title  " });
	expect(client.read(id)).toMatchObject({ status: "completed", displayTitle: "Updated  title" });
	expect(changed).toHaveBeenCalledWith(id, undefined, undefined);
});

test("a name update during resume preserves the restored execution state", async () => {
	const { client, rpc, notify } = setup();
	const request = rpc.getMockImplementation()!;
	rpc.mockImplementationOnce(request).mockImplementationOnce((method, params) => {
		notify("thread/name/updated", { threadId: "codex-1", threadName: "Live title" });
		return request(method, params);
	});
	expect(await client.resume("codex-1", "/data/worktrees/one")).toMatchObject({
		status: "completed",
		displayTitle: "Live title",
	});
});

test("steering uses the pinned active-turn protocol without starting or reviving a turn", async () => {
	const track = vi.fn();
	const { client, rpc, notify } = setup({ track });
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Implement", undefined, {
		projectId: "project",
		ticketId: "TASK-1",
		phase: "implementation",
	});
	await expect(client.steer(id, "stale", "Feedback")).rejects.toThrow("agent-conflict");
	const before = client.read(id);
	rpc.mockResolvedValueOnce({ turnId: "turn-1" });
	await client.steer(id, "turn-1", "Focus on tests");
	expect(rpc).toHaveBeenLastCalledWith("turn/steer", {
		threadId: id,
		expectedTurnId: "turn-1",
		input: [{ type: "text", text: "Focus on tests", text_elements: [] }],
	});
	expect(rpc.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
	expect(client.read(id)).toEqual(before);
	expect(track).toHaveBeenCalledTimes(1);
	rpc.mockImplementationOnce(async () => {
		notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "completed", items: [] } });
		return { turnId: "turn-1" };
	});
	await client.steer(id, "turn-1", "A racing message");
	expect(client.read(id).status).toBe("completed");
	await expect(client.steer(id, "turn-1", "Too late")).rejects.toThrow("agent-conflict");
	expect(rpc.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
});

test("ticket steering resolves structured skills without replacing active settings", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Implement", {
		model: "catalog",
		reasoningEffort: "high",
		permissions: "full-access",
	});
	rpc.mockResolvedValueOnce({
		data: [
			{
				cwd: "/data/worktrees/one",
				skills: [{ name: "review", description: "Review", path: "/skills/review/SKILL.md", enabled: true }],
				errors: [],
			},
		],
	});
	rpc.mockResolvedValueOnce({ turnId: "turn-1" });
	await client.steer(id, "turn-1", "$review tests", "/data/worktrees/one");
	expect(rpc).toHaveBeenLastCalledWith("turn/steer", {
		threadId: id,
		expectedTurnId: "turn-1",
		input: [
			{ type: "text", text: "$review tests", text_elements: [] },
			{ type: "skill", name: "review", path: "/skills/review/SKILL.md" },
		],
	});
	expect(rpc.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
	expect(rpc.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
});

test("steering failures are never replayed and do not create activity or change turn identity", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Implement");
	const before = client.read(id);
	rpc.mockRejectedValueOnce(new Error("Transport lost"));
	await expect(client.steer(id, "turn-1", "Feedback")).rejects.toThrow("agent-unavailable");
	expect(client.read(id)).toEqual(before);
	expect(rpc.mock.calls.filter(([method]) => method === "turn/steer")).toHaveLength(1);
	rpc.mockResolvedValueOnce({ turnId: "different" });
	await expect(client.steer(id, "turn-1", "Feedback")).rejects.toThrow("agent-conflict");
});

test("native plans have identical browser items while streaming, completed and restored", async () => {
	const { client, rpc, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Plan");
	notify("item/started", { threadId: id, turnId: "turn-1", item: { id: "plan", type: "plan", text: "" } });
	notify("item/plan/delta", { threadId: id, turnId: "turn-1", itemId: "plan", delta: "# Proposed plan" });
	const streamed = client.read(id).items;
	expect(streamed).toEqual([{ id: "plan", role: "assistant", kind: "plan", text: "# Proposed plan" }]);
	notify("item/completed", {
		threadId: id,
		turnId: "turn-1",
		item: { id: "plan", type: "plan", text: "# Proposed plan" },
	});
	expect(client.read(id).items).toEqual(streamed);
	rpc.mockImplementationOnce(async () => ({
		thread: { id, historyMode: "paginated", cwd: "/data/worktrees/one", status: { type: "idle" }, turns: [] },
	}));
	rpc.mockResolvedValueOnce({ data: [{ id: "turn-1", status: "completed", items: [] }], nextCursor: null });
	rpc.mockResolvedValueOnce({
		data: [{ turnId: "turn-1", item: { id: "plan", type: "plan", text: "# Proposed plan" } }],
		nextCursor: null,
	});
	expect((await client.resume(id, "/data/worktrees/one")).items).toEqual(streamed);
});

test("planning uses native collaboration mode and captures only a completed plan item from its turn", async () => {
	const { client, rpc, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	const scope = { projectId: "project", ticketId: "TASK-1", phase: "planning" } as const;
	await client.send(id, "/data/worktrees/one", "Plan this ticket", undefined, scope);
	expect(rpc).toHaveBeenLastCalledWith(
		"turn/start",
		expect.objectContaining({
			collaborationMode: {
				mode: "plan",
				settings: { model: "runtime-default", reasoning_effort: null, developer_instructions: null },
			},
		}),
	);
	notify("item/plan/delta", { threadId: id, turnId: "turn-1", itemId: "plan", delta: "Partial" });
	expect(client.read(id).plan).toBeUndefined();
	notify("item/completed", {
		threadId: id,
		turnId: "older",
		item: { id: "previous", type: "plan", text: "Old plan" },
	});
	expect(client.read(id).plan).toBeUndefined();
	notify("item/completed", { threadId: id, turnId: "turn-1", item: { id: "plan", type: "plan", text: "# Plan" } });
	notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "completed", items: [] } });
	expect(client.read(id).plan).toBe("# Plan");
	await client.send(id, "/data/worktrees/one", "Revise", undefined, scope);
	expect(client.read(id).plan).toBeUndefined();
});

test("discovers runtime models and enabled worktree skills, searches only that worktree", async () => {
	const { client, rpc } = setup();
	rpc.mockResolvedValueOnce({
		data: [{ model: "test-model", displayName: "Test model", isDefault: true }],
		nextCursor: null,
	});
	rpc.mockResolvedValueOnce({
		data: [
			{
				cwd: "/data/worktrees/one",
				skills: [
					{ name: "review", description: "Review changes", path: "/skills/review/SKILL.md", enabled: true },
					{ name: "disabled", description: "Hidden", path: "/skills/disabled", enabled: false },
				],
				errors: [],
			},
		],
	});
	expect(await client.options("/data/worktrees/one")).toEqual({
		models: [{ id: "test-model", name: "Test model", isDefault: true, apiPricingUnavailable: true }],
		skills: [{ name: "review", description: "Review changes" }],
	});
	rpc.mockResolvedValueOnce({
		files: [
			{ root: "/data/worktrees/one", path: "src/main.ts" },
			{ root: "/other", path: "secret" },
			{ root: "/data/worktrees/one", path: "../escape" },
		],
	});
	expect(await client.files("/data/worktrees/one", "main")).toEqual(["src/main.ts"]);
	expect(rpc).toHaveBeenLastCalledWith("fuzzyFileSearch", {
		query: "main",
		roots: ["/data/worktrees/one"],
		cancellationToken: null,
	});
});

test("live Ollama models replace the saved tag without an app-server round trip", async () => {
	const live = vi.fn(async (): Promise<AgentOptions["models"]> => [
		{ id: "llama3:8b", name: "llama3:8b", isDefault: false },
		{ id: "qwen3:4b", name: "qwen3:4b", isDefault: false },
	]);
	const { client, rpc, initialize } = setup(undefined, undefined, undefined, undefined, live);
	const provider = { kind: "ollama", endpoint: "http://ollama.internal/v1", model: "llama3:8b" } as const;
	expect(await client.options(undefined, provider)).toEqual({
		models: [
			{ id: "llama3:8b", name: "llama3:8b", isDefault: false },
			{ id: "qwen3:4b", name: "qwen3:4b", isDefault: false },
		],
		skills: [],
		defaultModel: provider.model,
		supportsAutoReview: false,
	});
	expect(live).toHaveBeenCalledExactlyOnceWith("http://ollama.internal/v1");
	expect(initialize).not.toHaveBeenCalled();
	expect(rpc).not.toHaveBeenCalled();
	rpc.mockResolvedValueOnce({
		data: [{ model: "test-model", displayName: "Test model", isDefault: true }],
		nextCursor: null,
	});
	expect(await client.options(undefined, { kind: "openai" })).toMatchObject({
		models: [{ id: "test-model", name: "Test model", isDefault: true, apiPricingUnavailable: true }],
	});
	expect(live).toHaveBeenCalledExactlyOnceWith("http://ollama.internal/v1");
});

test("Ollama discovery lists tags before selection and only falls back to a saved tag", async () => {
	const models = [{ id: "qwen3:4b", name: "qwen3:4b", isDefault: false }];
	const live = vi.fn<(endpoint: string) => Promise<AgentOptions["models"]>>().mockResolvedValueOnce(models);
	live.mockRejectedValue(new Error("Ollama is offline"));
	const { client, initialize } = setup(undefined, undefined, undefined, undefined, live);
	const provider = { kind: "ollama", endpoint: "http://ollama.internal/v1" } as const;

	const catalog = await client.options(undefined, provider);
	expect(catalog).toMatchObject({ models, skills: [], supportsAutoReview: false });
	expect(catalog.defaultModel).toBeUndefined();
	await expect(client.options(undefined, provider)).rejects.toMatchObject({ code: "agent-unavailable" });
	await expect(client.options(undefined, { ...provider, model: "qwen3:4b" })).resolves.toEqual({
		models: [{ id: "qwen3:4b", name: "qwen3:4b", isDefault: true }],
		skills: [],
		defaultModel: "qwen3:4b",
		supportsAutoReview: false,
	});
	expect(initialize).not.toHaveBeenCalled();
});

test("Ollama options still collect worktree skills for a workspace path", async () => {
	const live = vi.fn(async (): Promise<AgentOptions["models"]> => [
		{ id: "llama3:8b", name: "llama3:8b", isDefault: false },
	]);
	const { client, rpc, initialize } = setup(undefined, undefined, undefined, undefined, live);
	const provider = { kind: "ollama", endpoint: "http://ollama.internal/v1", model: "llama3:8b" } as const;
	rpc.mockResolvedValueOnce({
		data: [
			{
				cwd: "/data/worktrees/one",
				skills: [
					{ name: "review", description: "Review changes", path: "/skills/review/SKILL.md", enabled: true },
				],
				errors: [],
			},
		],
	});
	expect(await client.options("/data/worktrees/one", provider)).toEqual({
		models: [{ id: "llama3:8b", name: "llama3:8b", isDefault: false }],
		skills: [{ name: "review", description: "Review changes" }],
		defaultModel: provider.model,
		supportsAutoReview: false,
	});
	expect(initialize).toHaveBeenCalledOnce();
	expect(rpc).toHaveBeenCalledWith("skills/list", { cwds: ["/data/worktrees/one"] });
});

test("Ollama options keep the saved tag when the live list is absent or unavailable", async () => {
	const provider = { kind: "ollama", endpoint: "http://ollama.internal/v1", model: "llama3:8b" } as const;
	const saved = { models: [{ id: provider.model, name: provider.model, isDefault: true }], skills: [] };
	const withoutReader = setup();
	expect(await withoutReader.client.options(undefined, provider)).toMatchObject(saved);
	withoutReader.rpc.mockResolvedValueOnce({
		data: [{ cwd: "/data/worktrees/one", skills: [], errors: [] }],
	});
	expect(await withoutReader.client.options("/data/worktrees/one", provider)).toMatchObject(saved);
	const unavailable = setup(undefined, undefined, undefined, undefined, async () => {
		throw new Error("Ollama model list HTTP 500");
	});
	expect(await unavailable.client.options(undefined, provider)).toMatchObject(saved);
});

test.each([
	["ask", "on-request", "user"],
	["approve-for-me", "on-request", "auto_review"],
	["full-access", "never", "user"],
] as const)(
	"applies %s permissions and selected model to the actual turn",
	async (permissions, approvalPolicy, approvalsReviewer) => {
		const { client, rpc } = setup();
		const id = await client.start("/data/worktrees/one");
		await client.send(id, "/data/worktrees/one", "Work", { model: "test-model", permissions });
		expect(rpc).toHaveBeenLastCalledWith(
			"turn/start",
			expect.objectContaining({ model: "test-model", approvalPolicy, approvalsReviewer }),
		);
	},
);

test("tool lifecycle and streamed output preserve structured command and status", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	notify("item/started", {
		threadId: id,
		item: { id: "cmd", type: "commandExecution", command: "pnpm test", status: "inProgress" },
	});
	notify("item/commandExecution/outputDelta", { threadId: id, itemId: "cmd", delta: "Tests passing" });
	expect(client.read(id).items[0]).toMatchObject({
		title: "pnpm test",
		status: "running",
		text: expect.stringContaining("Tests passing"),
	});
	notify("item/completed", {
		threadId: id,
		item: {
			id: "cmd",
			type: "commandExecution",
			command: "pnpm test",
			status: "completed",
			aggregatedOutput: "Tests passing",
		},
	});
	expect(client.read(id).items[0]).toMatchObject({ title: "pnpm test", status: "completed" });
});

test("an interrupted turn stops unfinished tool animations, including reloaded history", async () => {
	const { client, notify, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	const item = { id: "cmd", type: "commandExecution", command: "pnpm test", status: "inProgress" };
	notify("item/started", { threadId: id, item });
	notify("turn/completed", { threadId: id, turn: { id: "turn", status: "interrupted", items: [item] } });
	expect(client.read(id).items[0]).toMatchObject({ status: "interrupted" });
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", status: { type: "idle" }, turns: [] },
	});
	rpc.mockResolvedValueOnce({ data: [{ id: "turn", status: "interrupted", items: [item] }], nextCursor: null });
	rpc.mockResolvedValueOnce({ data: [{ turnId: "turn", item }], nextCursor: null });
	expect((await client.resume(id, "/data/worktrees/one")).items[0]).toMatchObject({ status: "interrupted" });
});

test("ticket planning sends thinking, permissions and structured skills", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		data: [
			{
				cwd: "/data/worktrees/one",
				skills: [{ name: "review", description: "Review", path: "/skills/review/SKILL.md", enabled: true }],
				errors: [],
			},
		],
	});
	await client.send(
		id,
		"/data/worktrees/one",
		"$review ticket",
		{ model: "catalog", reasoningEffort: "high", permissions: "full-access" },
		{ projectId: "project", ticketId: "TASK-1", phase: "planning" },
	);
	expect(rpc).toHaveBeenLastCalledWith(
		"turn/start",
		expect.objectContaining({
			model: "catalog",
			effort: "high",
			approvalPolicy: "never",
			collaborationMode: {
				mode: "plan",
				settings: { model: "catalog", reasoning_effort: "high", developer_instructions: null },
			},
			input: [
				{ type: "text", text: "$review ticket", text_elements: [] },
				{ type: "skill", name: "review", path: "/skills/review/SKILL.md" },
			],
		}),
	);
});

test("explicit skills resolve from the worktree catalog and are supplied as structured inputs", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		data: [
			{
				cwd: "/data/worktrees/one",
				skills: [{ name: "review", description: "Review", path: "/skills/review/SKILL.md", enabled: true }],
				errors: [],
			},
		],
	});
	await client.send(id, "/data/worktrees/one", "$review changes");
	expect(rpc).toHaveBeenLastCalledWith(
		"turn/start",
		expect.objectContaining({
			input: [
				{ type: "text", text: "$review changes", text_elements: [] },
				{ type: "skill", name: "review", path: "/skills/review/SKILL.md" },
			],
		}),
	);
});

test("preview feedback delivers the marked JPEG and numbered notes as one turn input", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	const feedback = {
		image: jpegBase64(8, 8),
		width: 8,
		height: 8,
		revision: 3,
		regions: [
			{ x: 0, y: 0, width: 4, height: 4, note: "Change this" },
			{ x: 2, y: 2, width: 2, height: 2, note: "  trim the note  " },
		],
	};
	const second = { ...feedback, regions: [{ ...feedback.regions[0]!, note: "Align the title" }] };
	await client.send(id, "/data/worktrees/one", "Implement", undefined, undefined, undefined, [feedback, second]);
	const starts = rpc.mock.calls.filter(([method]) => method === "turn/start");
	expect(starts).toHaveLength(1);
	expect(starts[0]![1]).toMatchObject({
		input: [
			{ type: "text", text: "Implement", text_elements: [] },
			{
				type: "text",
				text: ["Web preview screenshot:", "Red marker 1: Change this", "Red marker 2: trim the note"].join(
					"\n",
				),
				text_elements: [],
			},
			{ type: "image", url: `data:image/jpeg;base64,${feedback.image}` },
			{ type: "text", text: "Web preview screenshot:\nRed outline: Align the title", text_elements: [] },
			{ type: "image", url: `data:image/jpeg;base64,${second.image}` },
		],
	});
});

test("preview feedback skills stay composer-only and invalid feedback fails before turn/start", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		data: [
			{
				cwd: "/data/worktrees/one",
				skills: [{ name: "review", description: "Review", path: "/skills/review/SKILL.md", enabled: true }],
				errors: [],
			},
		],
	});
	const feedback = {
		image: jpegBase64(8, 8),
		width: 8,
		height: 8,
		revision: 1,
		regions: [{ x: 0, y: 0, width: 4, height: 4, note: "$review not a skill" }],
	};
	await client.send(id, "/data/worktrees/one", "$review changes", undefined, undefined, undefined, feedback);
	expect(rpc).toHaveBeenLastCalledWith(
		"turn/start",
		expect.objectContaining({
			input: [
				{ type: "text", text: "$review changes", text_elements: [] },
				{ type: "skill", name: "review", path: "/skills/review/SKILL.md" },
				expect.objectContaining({ type: "text" }),
				expect.objectContaining({ type: "image" }),
			],
		}),
	);
	const outOfBounds = { ...feedback, regions: [{ x: 6, y: 0, width: 4, height: 4, note: "n" }] };
	const fresh = setup();
	const freshId = await fresh.client.start("/data/worktrees/one");
	await expect(
		fresh.client.send(freshId, "/data/worktrees/one", "Implement", undefined, undefined, undefined, outOfBounds),
	).rejects.toThrow("invalid-request");
	expect(rpc.mock.calls.filter(([method]) => method === "turn/start")).toHaveLength(1);
});

test("model discovery bounds empty paginated responses", async () => {
	const { client, rpc } = setup();
	let page = 0;
	rpc.mockImplementation(async () => {
		if (++page > 5) throw new Error("Unbounded pagination");
		return { data: [], nextCursor: `page-${page}` };
	});
	await expect(client.options("/data/worktrees/one")).rejects.toThrow("agent-unavailable");
	expect(rpc.mock.calls.length).toBeLessThanOrEqual(5);
});

test("connection loss preserves idle and completed chats without inventing active execution", async () => {
	const { client, notify } = setup();
	const idle = await client.start("/data/worktrees/one");
	const completed = await client.start("/data/worktrees/two");
	notify("turn/completed", { threadId: completed, turn: { id: "done", status: "completed", items: [] } });
	notify("connection/lost", {});
	expect(client.read(idle).status).toBe("idle");
	expect(client.read(completed).status).toBe("completed");
});
test("starts independent threads without an inner sandbox, streams items, interrupts, and resumes history", async () => {
	const { client, rpc, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	expect(rpc).toHaveBeenCalledWith(
		"thread/start",
		expect.objectContaining({
			cwd: "/data/worktrees/one",
			sandbox: "danger-full-access",
			approvalPolicy: "on-request",
		}),
	);
	const other = await client.start("/data/worktrees/two");
	await Promise.all([
		client.send(id, "/data/worktrees/one", "Hello"),
		client.send(other, "/data/worktrees/two", "Other"),
	]);
	notify("item/agentMessage/delta", { threadId: id, turnId: "turn-1", itemId: "answer", delta: "Hello back" });
	expect(client.read(id)).toMatchObject({
		status: "running",
		turnId: "turn-1",
		items: [{ id: "answer", text: "Hello back", role: "assistant" }],
	});
	expect(client.read(other).items).toEqual([]);
	await client.interrupt(id, "turn-1");
	expect(rpc).toHaveBeenLastCalledWith("turn/interrupt", { threadId: id, turnId: "turn-1" });
	notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "interrupted", items: [] } });
	expect(client.read(id).status).toBe("interrupted");
	notify("connection/lost", {});
	expect(client.read(other).status).toBe("uncertain");
	expect(await client.resume(id, "/data/worktrees/one")).toMatchObject({
		status: "interrupted",
		items: [{ text: "Previous answer" }],
	});
	expect(client.read(id).items[0]?.finalAnswer).toBeUndefined();
	expect(rpc).toHaveBeenCalledWith(
		"thread/resume",
		expect.objectContaining({
			sandbox: "danger-full-access",
			approvalPolicy: "on-request",
			config: { features: { multi_agent: false } },
		}),
	);
});
test("routes approvals and clarification to the owning thread; stale and cross-thread replies fail", async () => {
	const { client, request, respond, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	const other = await client.start("/data/worktrees/two");
	await client.send(id, "/data/worktrees/one", "Work");
	expect(
		request(42, "item/commandExecution/requestApproval", {
			threadId: id,
			turnId: "turn-1",
			itemId: "cmd",
			command: "pnpm test",
			reason: "Network",
		}),
	).toBe(true);
	expect(client.read(id)).toMatchObject({
		status: "waiting",
		requests: [{ kind: "command", description: "Network\npnpm test" }],
	});
	const requestId = client.read(id).requests[0]!.id;
	expect(() => client.reply(other, { requestId, decision: "accept" })).toThrow();
	client.reply(id, { requestId, decision: "decline" });
	expect(respond).toHaveBeenLastCalledWith(42, { decision: "decline" });
	expect(() => client.reply(id, { requestId, decision: "accept" })).toThrow();
	request("question", "item/tool/requestUserInput", {
		threadId: id,
		turnId: "turn-1",
		itemId: "q",
		questions: [
			{ id: "scope", question: "Which scope?", isSecret: false, options: [{ label: "Small", description: "" }] },
		],
	});
	client.reply(id, { requestId: client.read(id).requests[0]!.id, answers: { scope: "Small" } });
	expect(respond).toHaveBeenLastCalledWith("question", { answers: { scope: { answers: ["Small"] } } });
	request("old", "item/fileChange/requestApproval", {
		threadId: id,
		turnId: "turn-1",
		itemId: "patch",
		reason: "Edit",
	});
	notify("connection/lost", {});
	expect(client.read(id).requests).toEqual([]);
	expect(() => client.reply(id, { requestId: "old", decision: "accept" })).toThrow();
});
test("rejects invalid external responses and bounds live output with a visible truncation flag", async () => {
	const { client, notify, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	notify("item/agentMessage/delta", { threadId: id, itemId: "big", delta: "x".repeat(40000) });
	expect(client.read(id).items[0]?.text).toHaveLength(32000);
	expect(client.read(id).truncated).toBe(true);
	rpc.mockResolvedValueOnce({ thread: { id: 42 } });
	await expect(client.start("/data/worktrees/two")).rejects.toThrow("agent-unavailable");
});
test("hydrates paginated history and records a second turn even without a started notification", async () => {
	const { client, rpc, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", turns: [], status: { type: "idle" } },
	});
	rpc.mockResolvedValueOnce({
		data: [
			{ id: "old", status: "completed", items: [{ id: "history", type: "agentMessage", text: "Saved history" }] },
		],
		nextCursor: "older",
	});
	rpc.mockResolvedValueOnce({
		data: [{ turnId: "old", item: { id: "history", type: "agentMessage", text: "Saved history" } }],
		nextCursor: null,
	});
	expect(await client.resume(id, "/data/worktrees/one")).toMatchObject({
		status: "completed",
		truncated: true,
		items: [{ text: "Saved history" }],
	});
	rpc.mockResolvedValueOnce({ turn: { id: "next", status: "inProgress", items: [] } });
	await client.send(id, "/data/worktrees/one", "Next");
	expect(client.read(id)).toMatchObject({ turnId: "next", status: "running" });
	notify("turn/completed", { threadId: id, turn: { id: "next", status: "completed", items: [] } });
	rpc.mockResolvedValueOnce({ turn: { id: "third", status: "inProgress", items: [] } });
	await client.send(id, "/data/worktrees/one", "Third");
	expect(client.read(id).turnId).toBe("third");
});
test("history loads bounded item pages newest first and retains completion after large tool output", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", turns: [], status: { type: "idle" } },
	});
	rpc.mockResolvedValueOnce({
		data: [
			{ id: "done", status: "completed", items: [] },
			{ id: "old", status: "completed", items: [] },
		],
		nextCursor: null,
	});
	rpc.mockResolvedValueOnce({
		data: [
			{
				turnId: "done",
				item: { id: "result", type: "agentMessage", phase: "final_answer", text: "FORGE_RESULT\ncomplete" },
			},
		],
		nextCursor: "older-items",
	});
	rpc.mockResolvedValueOnce({
		data: [
			{
				turnId: "done",
				item: {
					id: "tool",
					type: "commandExecution",
					command: "pnpm test",
					aggregatedOutput: "x".repeat(2 * 1024 * 1024),
					status: "completed",
				},
			},
			{ turnId: "old", item: { id: "user", type: "userMessage", content: [{ type: "text", text: "Work" }] } },
		],
		nextCursor: null,
	});
	const view = await client.resume(id, "/data/worktrees/one");
	expect(view).toMatchObject({ status: "completed", turnId: "done", truncated: true });
	expect(view.items.map((item) => item.id)).toEqual(["user", "tool", "result"]);
	expect(view.items.at(-1)?.text).toBe("FORGE_RESULT\ncomplete");
	expect(view.items.at(-1)?.finalAnswer).toBe(true);
	expect(view.items[1]?.text).toHaveLength(32000);
	expect(rpc).toHaveBeenCalledWith("thread/turns/list", {
		threadId: id,
		limit: 20,
		sortDirection: "desc",
		itemsView: "notLoaded",
	});
	expect(rpc).toHaveBeenLastCalledWith("thread/items/list", {
		threadId: id,
		limit: 20,
		sortDirection: "desc",
		cursor: "older-items",
	});
});

test("history stops reading older output at the snapshot budget and keeps the newest answer", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", turns: [], status: { type: "idle" } },
	});
	rpc.mockResolvedValueOnce({ data: [{ id: "done", status: "completed", items: [] }], nextCursor: null });
	rpc.mockResolvedValueOnce({
		data: [
			{ turnId: "done", item: { id: "result", type: "agentMessage", text: "Complete" } },
			...Array.from({ length: 10 }, (_, i) => ({
				turnId: "done",
				item: { id: `tool-${i}`, type: "commandExecution", aggregatedOutput: "x".repeat(32000) },
			})),
		],
		nextCursor: "more",
	});
	const view = await client.resume(id, "/data/worktrees/one");
	expect(view.truncated).toBe(true);
	expect(view.items.at(-1)?.text).toBe("Complete");
	expect(view.items.reduce((size, item) => size + item.text.length, 0)).toBeLessThanOrEqual(240000);
	expect(rpc.mock.calls.filter(([method]) => method === "thread/items/list")).toHaveLength(1);
});

test("history rejects repeated item cursors instead of looping indefinitely", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", turns: [], status: { type: "idle" } },
	});
	rpc.mockResolvedValueOnce({ data: [{ id: "done", status: "completed", items: [] }], nextCursor: null });
	rpc.mockResolvedValueOnce({ data: [], nextCursor: "same" });
	rpc.mockResolvedValueOnce({ data: [], nextCursor: "same" });
	await expect(client.resume(id, "/data/worktrees/one")).rejects.toThrow("agent-unavailable");
});

test.each([0, 20])("history bounds pagination even when pages contain %s items", async (count) => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", turns: [], status: { type: "idle" } },
	});
	rpc.mockResolvedValueOnce({ data: [{ id: "done", status: "completed", items: [] }], nextCursor: null });
	let pages = 0;
	rpc.mockImplementation(async () => ({
		data: Array.from({ length: count }, (_, i) => ({
			turnId: "done",
			item: { id: `${pages}-${i}`, type: "agentMessage", text: "Answer" },
		})),
		nextCursor: `page-${++pages}`,
	}));
	const view = await client.resume(id, "/data/worktrees/one");
	expect(view.truncated).toBe(true);
	expect(view.items).toHaveLength(count * 25);
	expect(pages).toBe(25);
});

test.each(["completion", "disconnect"])("item pagination preserves a newer live %s", async (event) => {
	const { client, rpc, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", turns: [], status: { type: "active" } },
	});
	rpc.mockResolvedValueOnce({ data: [{ id: "old", status: "inProgress", items: [] }], nextCursor: null });
	rpc.mockImplementationOnce(async () => {
		if (event === "completion")
			notify("turn/completed", {
				threadId: id,
				turn: {
					id: "new",
					status: "completed",
					items: [{ id: "live", type: "agentMessage", text: "Newest answer" }],
				},
			});
		else notify("connection/lost", {});
		return {
			data: [{ turnId: "old", item: { id: "history", type: "agentMessage", text: "Older answer" } }],
			nextCursor: null,
		};
	});
	const view = await client.resume(id, "/data/worktrees/one");
	expect(view.status).toBe(event === "completion" ? "completed" : "uncertain");
	if (event === "completion") expect(view.items.at(-1)?.text).toBe("Newest answer");
});

test("terminal Codex errors stop the turn while retryable errors keep it active", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Hello");
	notify("error", { threadId: id, turnId: "turn-1", willRetry: true, error: { message: "Retry" } });
	expect(client.read(id).status).toBe("running");
	expect(client.read(id).turnFailure).toBeUndefined();
	notify("error", {
		threadId: id,
		turnId: "turn-1",
		willRetry: false,
		error: { message: "Private diagnostic", codexErrorInfo: "internalServerError" },
	});
	expect(client.read(id)).toMatchObject({ status: "failed", turnFailure: "provider-request" });
	expect(JSON.stringify(client.read(id))).not.toContain("Private diagnostic");
	await client.send(id, "/data/worktrees/one", "Try again");
	expect(client.read(id).turnFailure).toBeUndefined();
});
test("classifies terminal usage-limit failures and preserves them across detail-free completions", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Hello");
	// Retrying usage-limit errors keep the turn active and never enter quota state.
	notify("error", {
		threadId: id,
		turnId: "turn-1",
		willRetry: true,
		error: { message: "Private quota detail", codexErrorInfo: "usageLimitExceeded" },
	});
	expect(client.read(id)).toMatchObject({ status: "running" });
	expect(client.read(id).turnFailure).toBeUndefined();
	notify("error", {
		threadId: id,
		turnId: "turn-1",
		willRetry: false,
		error: { message: "Private quota detail", codexErrorInfo: "usageLimitExceeded" },
	});
	expect(client.read(id)).toMatchObject({ status: "failed", turnFailure: "usage-limit" });
	expect(JSON.stringify(client.read(id))).not.toContain("Private quota detail");
	// A later completion event that omits its error details preserves the matching quota failure.
	notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "failed", items: [] } });
	expect(client.read(id)).toMatchObject({ status: "failed", turnFailure: "usage-limit" });
	// A fresh dispatch clears the quota failure so the next turn starts clean.
	await client.send(id, "/data/worktrees/one", "Try again");
	expect(client.read(id)).toMatchObject({ status: "running" });
	expect(client.read(id).turnFailure).toBeUndefined();
});
test("usage-limit classification ignores stale errors from another turn", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Hello");
	notify("error", {
		threadId: id,
		turnId: "retired-turn",
		willRetry: false,
		error: { codexErrorInfo: "usageLimitExceeded" },
	});
	expect(client.read(id)).toMatchObject({ status: "running" });
	expect(client.read(id).turnFailure).toBeUndefined();
	// A completion event for the retired turn cannot mark the live turn as a quota failure.
	notify("turn/completed", {
		threadId: id,
		turn: { id: "retired-turn", status: "failed", items: [], error: { codexErrorInfo: "usageLimitExceeded" } },
	});
	expect(client.read(id)).toMatchObject({ status: "running" });
	expect(client.read(id).turnFailure).toBeUndefined();
});
test("a failed completion event with structured quota details classifies usage-limit", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Hello");
	notify("turn/completed", {
		threadId: id,
		turn: {
			id: "turn-1",
			status: "failed",
			items: [],
			error: { codexErrorInfo: "usageLimitExceeded" },
		},
	});
	expect(client.read(id)).toMatchObject({ status: "failed", turnFailure: "usage-limit" });
});
test("classifies a confirmed turn/start usage-limit rejection without a started turn", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockRejectedValueOnce(
		new CodexRpcError(-32000, "usage limit reached", { codexErrorInfo: "usageLimitExceeded" }),
	);
	await expect(client.send(id, "/data/worktrees/one", "Hello")).rejects.toThrow();
	expect(client.read(id)).toMatchObject({ status: "failed", turnFailure: "usage-limit" });
	// A retry succeeds and clears the quota failure.
	await client.send(id, "/data/worktrees/one", "Hello");
	expect(client.read(id)).toMatchObject({ status: "running" });
	expect(client.read(id).turnFailure).toBeUndefined();
});
test.each([new CodexRpcError(-32602, "invalid params"), new CodexRequestNotSent()])(
	"a rejected managed turn/start retains the previous completed turn and accepts a follow-up",
	async (failure) => {
		const { client, rpc, notify } = setup();
		const path = "/data/worktrees/one";
		const id = await client.start(path);
		const usage = { phase: "implementation" as const, ticketId: "TASK-1", projectId: "project" };
		await client.send(id, path, "First", undefined, usage);
		notify("turn/completed", {
			threadId: id,
			turn: { id: "turn-1", status: "completed", items: [] },
		});
		rpc.mockRejectedValueOnce(failure);
		await expect(client.send(id, path, "Rejected", undefined, usage)).rejects.toThrow(
			/rejected|before Forge could send/,
		);
		expect(client.read(id)).toMatchObject({ status: "completed", turnId: "turn-1" });
		await client.send(id, path, "Follow-up", undefined, usage);
		expect(client.read(id)).toMatchObject({ status: "running" });
	},
);
test("generic and rate-limit turn/start rejections stay uncertain without quota state", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	for (const data of [
		undefined,
		{ codexErrorInfo: "other" },
		{ codexErrorInfo: { responseTooManyFailedAttempts: { httpStatusCode: 429 } } },
	]) {
		rpc.mockRejectedValueOnce(new CodexRpcError(-32603, "rejected", data));
		await expect(client.send(id, "/data/worktrees/one", "Hello")).rejects.toThrow();
		expect(client.read(id).status).toBe("uncertain");
		expect(client.read(id).turnFailure).toBeUndefined();
	}
});
test("history reload classifies a persisted usage-limit failure", async () => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", status: { type: "idle" }, turns: [] },
	});
	rpc.mockResolvedValueOnce({
		data: [{ id: "old", status: "failed", items: [], error: { codexErrorInfo: "usageLimitExceeded" } }],
		nextCursor: null,
	});
	await expect(client.loadHistory(id)).resolves.toMatchObject({ status: "failed", turnFailure: "usage-limit" });
});
test("reused Codex callback IDs cannot authorize a replacement request after reconnect", async () => {
	const { client, request, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Work");
	request(1, "item/commandExecution/requestApproval", { threadId: id, turnId: "turn-1", command: "First" });
	const oldId = client.read(id).requests[0]!.id;
	notify("connection/lost", {});
	await client.resume(id, "/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Continue");
	request(1, "item/commandExecution/requestApproval", { threadId: id, turnId: "turn-1", command: "Replacement" });
	expect(client.read(id).requests[0]!.id).not.toBe(oldId);
	expect(() => client.reply(id, { requestId: oldId, decision: "accept" })).toThrow("agent-conflict");
});
test("externally resolved approval requests disappear and cannot be answered", async () => {
	const { client, request, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Work");
	request(10, "item/fileChange/requestApproval", { threadId: id, turnId: "turn-1", reason: "Patch" });
	const requestId = client.read(id).requests[0]!.id;
	const listener = vi.fn();
	client.subscribe(listener);
	notify("serverRequest/resolved", { threadId: id, requestId: 10 });
	expect(client.read(id).requests).toEqual([]);
	expect(listener).toHaveBeenCalledWith(id, true, undefined);
	expect(() => client.reply(id, { requestId, decision: "accept" })).toThrow("agent-conflict");
});

test.each(["systemError", "notLoaded"])("resume treats %s as uncertain", async (type) => {
	const { client, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	rpc.mockResolvedValueOnce({
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", status: { type }, turns: [] },
	});
	expect((await client.resume(id, "/data/worktrees/one")).status).toBe("uncertain");
	await expect(client.send(id, "/data/worktrees/one", "Work")).rejects.toThrow("agent-conflict");
});

test.each(["systemError", "notLoaded"])("live %s invalidates approvals until explicit recovery", async (type) => {
	const { client, request, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Work");
	request(10, "item/commandExecution/requestApproval", { threadId: id, turnId: "turn-1", command: "pnpm test" });
	const requestId = client.read(id).requests[0]!.id;
	notify("thread/status/changed", { threadId: id, status: { type } });
	notify("thread/status/changed", { threadId: id, status: { type: "idle" } });
	expect(client.read(id)).toMatchObject({ status: "uncertain", requests: [] });
	expect(() => client.reply(id, { requestId, decision: "accept" })).toThrow("agent-conflict");
	await expect(client.send(id, "/data/worktrees/one", "Retry")).rejects.toThrow("agent-conflict");
});

test("an uncertain resume response invalidates already pending approval callbacks", async () => {
	const { client, request, rpc } = setup();
	const id = await client.start("/data/worktrees/one");
	await client.send(id, "/data/worktrees/one", "Work");
	request(10, "item/commandExecution/requestApproval", { threadId: id, turnId: "turn-1", command: "pnpm test" });
	const requestId = client.read(id).requests[0]!.id;
	rpc.mockResolvedValueOnce({
		thread: {
			id,
			cwd: "/data/worktrees/one",
			historyMode: "paginated",
			status: { type: "systemError" },
			turns: [],
		},
	});
	expect(await client.resume(id, "/data/worktrees/one")).toMatchObject({ status: "uncertain", requests: [] });
	expect(() => client.reply(id, { requestId, decision: "accept" })).toThrow("agent-conflict");
});

test("resume retains newer live completion through subsequent connection loss", async () => {
	const { client, rpc, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	const resumeResponse = {
		thread: { id, cwd: "/data/worktrees/one", historyMode: "paginated", status: { type: "active" }, turns: [] },
	};
	rpc.mockResolvedValueOnce(resumeResponse);
	rpc.mockImplementationOnce(async () => {
		notify("turn/completed", {
			threadId: id,
			turn: { id: "new", status: "completed", items: [{ id: "live", type: "agentMessage", text: "New answer" }] },
		});
		return { data: [], nextCursor: null };
	});
	expect(await client.resume(id, "/data/worktrees/one")).toMatchObject({
		status: "completed",
		turnId: "new",
		items: [{ text: "New answer" }],
	});
	rpc.mockResolvedValueOnce(resumeResponse);
	rpc.mockImplementationOnce(async () => {
		notify("connection/lost", {});
		return { data: [], nextCursor: null };
	});
	expect((await client.resume(id, "/data/worktrees/one")).status).toBe("completed");
});

test("journal resolves steady-state incremental reads and matches full reads", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	expect(client.transcriptCursor(id)).toEqual({ generation: 1, revision: 0 });
	// Repeated edits to one growing item record one journal entry per edit and deduplicate upserts.
	notify("item/agentMessage/delta", { threadId: id, itemId: "msg", delta: "Hel" });
	notify("item/agentMessage/delta", { threadId: id, itemId: "msg", delta: "lo" });
	notify("item/agentMessage/delta", { threadId: id, itemId: "msg", delta: "!" });
	expect(client.transcriptCursor(id)).toEqual({ generation: 1, revision: 3 });
	let updates = client.readUpdates(id, { generation: 1, revision: 0 });
	expect(updates).toEqual({
		revision: 3,
		removed: [],
		upserts: [{ item: { id: "msg", role: "assistant", text: "Hello!" }, index: 0 }],
	});
	// A read at the latest revision is empty; stale-generation and ahead-of-server cursors throw.
	expect(client.readUpdates(id, { generation: 1, revision: 3 }).upserts).toEqual([]);
	expect(() => client.readUpdates(id, { generation: 0, revision: 1 })).toThrow("agent-unavailable");
	expect(() => client.readUpdates(id, { generation: 2, revision: 0 })).toThrow("agent-unavailable");
	expect(() => client.readUpdates(id, { generation: 1, revision: 4 })).toThrow("agent-unavailable");
	// Multiple changed items arrive as upserts in ascending final-index order and match a full read.
	notify("item/agentMessage/delta", { threadId: id, itemId: "later", delta: "second" });
	notify("item/agentMessage/delta", { threadId: id, itemId: "msg", delta: "?" });
	updates = client.readUpdates(id, { generation: 1, revision: 3 });
	expect(updates.upserts.map(({ item, index }) => ({ id: item.id, index }))).toEqual([
		{ id: "msg", index: 0 },
		{ id: "later", index: 1 },
	]);
	const full = client.read(id);
	expect(full.items).toHaveLength(2);
	for (const { item, index } of updates.upserts) expect(full.items[index]).toEqual(item);
	// Settled tool items record their terminal status transition through finishTools.
	notify("turn/started", { threadId: id, turn: { id: "turn-1", status: "inProgress", items: [] } });
	notify("item/started", {
		threadId: id,
		turnId: "turn-1",
		item: { id: "tool", type: "commandExecution", status: "inProgress" },
	});
	notify("turn/completed", { threadId: id, turn: { id: "turn-1", status: "completed", items: [] } });
	const settled = client.transcriptCursor(id)!;
	updates = client.readUpdates(id, { generation: 1, revision: 5 });
	const tool = updates.upserts.find(({ item }) => item.id === "tool");
	expect(tool && { ...tool.item, status: tool.item.status }).toMatchObject({ id: "tool", status: "completed" });
	expect(client.read(id).items.find((item) => item.id === "tool")).toEqual(tool!.item);
	// A settled thread ignores further notifications, so the journal stops growing.
	notify("item/agentMessage/delta", { threadId: id, itemId: "late", delta: "ignored" });
	expect(client.transcriptCursor(id)).toEqual(settled);
});

test("journal bounds retention, reports evictions and expires cursors when the transcript is replaced", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	notify("item/agentMessage/delta", { threadId: id, itemId: "msg", delta: "first" });
	notify("item/agentMessage/delta", { threadId: id, itemId: "other", delta: "second" });
	// Count-based eviction: 502 items exceed the 500-item snapshot bound and drop the two oldest.
	for (let index = 0; index < 500; index++)
		notify("item/agentMessage/delta", { threadId: id, itemId: `bulk-${index}`, delta: "x" });
	expect(client.read(id).items.map((item) => item.id)).toHaveLength(500);
	expect(client.read(id).truncated).toBe(true);
	// A current cursor only sees the appended items; only an older cursor exposes the evicted ids.
	let updates = client.readUpdates(id, { generation: 1, revision: 2 });
	expect(updates.removed).toEqual([]);
	expect(updates.upserts).toHaveLength(500);
	expect(updates.upserts.map(({ index }) => index)).toEqual(updates.upserts.map((_item, position) => position));
	updates = client.readUpdates(id, { generation: 1, revision: 0 });
	expect(updates.removed).toEqual(["msg", "other"]);
	expect(updates.upserts).toHaveLength(500);
	// An evicted item that streams again is reinserted at the transcript tail, evicting one more item.
	notify("item/agentMessage/delta", { threadId: id, itemId: "msg", delta: "+" });
	updates = client.readUpdates(id, { generation: 1, revision: 2 });
	expect(updates.removed).toEqual(["bulk-0"]);
	expect(updates.upserts).toHaveLength(500);
	expect(updates.upserts.at(-1)).toEqual({ item: { id: "msg", role: "assistant", text: "+" }, index: 499 });
	expect(updates.upserts.map(({ index }) => index)).toEqual([
		...Array.from({ length: 499 }, (_item, position) => position),
		499,
	]);
	// Journal expiry: after more than 1,024 recorded edits the oldest retained revision expires old cursors.
	for (let index = 0; index < 1025; index++)
		notify("item/agentMessage/delta", { threadId: id, itemId: "msg", delta: "g" });
	const current = client.transcriptCursor(id)!;
	expect(current.generation).toBe(1);
	expect(() => client.readUpdates(id, { generation: 1, revision: 1 })).toThrow("agent-unavailable");
	expect(client.readUpdates(id, { generation: 1, revision: current.revision }).upserts).toEqual([]);
	expect(client.readUpdates(id, { generation: 1, revision: current.revision - 1 }).upserts).toEqual([
		{ item: { id: "msg", role: "assistant", text: `${"+"}${"g".repeat(1025)}` }, index: 499 },
	]);
	// Replacing the live transcript starts a new generation and resets the journal.
	await client.loadHistory(id);
	expect(client.transcriptCursor(id)).toEqual({ generation: 2, revision: 0 });
	expect(() => client.readUpdates(id, { generation: 1, revision: current.revision })).toThrow("agent-unavailable");
	expect(client.readUpdates(id, { generation: 2, revision: 0 }).upserts).toEqual([]);
	expect(client.read(id).items).toEqual([{ id: "a", role: "assistant", text: "Previous answer" }]);
});

test("journal text-bound eviction drops the oldest items past 240,000 characters", async () => {
	const { client, notify } = setup();
	const id = await client.start("/data/worktrees/one");
	for (let index = 0; index < 9; index++)
		notify("item/agentMessage/delta", { threadId: id, itemId: `text-${index}`, delta: "x".repeat(30000) });
	const grown = client.read(id);
	expect(grown.items).toHaveLength(8);
	expect(grown.items[0]!.id).toBe("text-1");
	expect(grown.truncated).toBe(true);
	const updates = client.readUpdates(id, { generation: 1, revision: 0 });
	expect(updates.removed).toEqual(["text-0"]);
	expect(updates.upserts.map(({ index }) => index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
});

/** Completes one thread's turn through the fake notification channel with a unique payload. */
const complete = (
	notify: (method: string, params: unknown) => void,
	threadId: string,
	index: number,
	text = `Answer ${index}`,
): void => {
	notify("turn/completed", {
		threadId,
		turn: {
			id: `turn-${index}`,
			status: "completed",
			items: [{ id: `item-${index}`, type: "agentMessage", text }],
		},
	});
};

/** Creates `count` settled chats and returns their Codex thread IDs in creation order. */
const settledChats = async (
	setupResult: ReturnType<typeof setup>,
	count: number,
	path = "/data/worktrees/one",
): Promise<string[]> => {
	const ids: string[] = [];
	for (let index = 0; index < count; index++) {
		const id = await setupResult.client.start(path);
		complete(setupResult.notify, id, index);
		ids.push(id);
	}
	return ids;
};

test("bounds settled views at the budget and evicts the least recently used threads", async () => {
	const fixture = setup();
	const { client, notify } = fixture;
	// Idle threads compete for the budget as soon as they are created.
	const idle: string[] = [];
	for (let index = 0; index < 40; index++) idle.push(await client.start("/data/worktrees/one"));
	expect(client.cacheStats()).toEqual({ views: 32, journals: 32, eligible: 32, protected: 0 });
	expect(() => client.read(idle[0]!)).toThrow("agent-unavailable");
	expect(client.transcriptCursor(idle[0]!)).toBeUndefined();
	const ids = await settledChats(fixture, 40 - idle.length + 8);
	expect(client.cacheStats()).toEqual({ views: 32, journals: 32, eligible: 32, protected: 0 });
	const newest = ids.at(-1)!;
	expect(client.read(newest)).toMatchObject({ status: "completed" });
	notify("thread/tokenUsage/updated", {
		threadId: idle[0]!,
		turnId: "turn-0",
		tokenUsage: { last: { totalTokens: 1024 }, modelContextWindow: 8192 },
	});
	// A stale usage sample for an evicted thread recreates neither a view nor a usage sample.
	expect(client.contextSample(idle[0]!, "turn-0")).toBeUndefined();
	expect(() => client.read(idle[0]!)).toThrow("agent-unavailable");
	notify("turn/completed", {
		threadId: idle[0]!,
		turn: { id: "stale", status: "completed", items: [{ id: "stale", type: "agentMessage", text: "Stale" }] },
	});
	expect(client.cacheStats()).toEqual({ views: 32, journals: 32, eligible: 32, protected: 0 });
	expect(() => client.read(idle[0]!)).toThrow("agent-unavailable");
	expect(client.transcriptCursor(idle[0]!)).toBeUndefined();
});

test("refreshes recency on successful reads and history loads", async () => {
	const fixture = setup();
	const { client, rpc } = fixture;
	const ids = await settledChats(fixture, 32);
	expect(client.cacheStats()).toEqual({ views: 32, journals: 32, eligible: 32, protected: 0 });
	// A successful read makes the oldest resident view the most recent before new pressure arrives.
	client.read(ids[0]!);
	await client.start("/data/worktrees/one");
	expect(client.read(ids[0]!)).toMatchObject({ status: "completed" });
	expect(() => client.read(ids[1]!)).toThrow("agent-unavailable");
	// A history load counts as use, so the reopened thread survives the next eviction.
	const original = rpc.getMockImplementation()!;
	rpc.mockImplementation(async (method, params) => {
		if (method === "thread/read")
			return {
				thread: {
					id: (params as { threadId: string }).threadId,
					cwd: "/data/worktrees/one",
					historyMode: "paginated",
					status: { type: "idle" },
					turns: [],
				},
			};
		if (method === "thread/turns/list")
			return { data: [{ id: "restored", status: "completed", items: [] }], nextCursor: null };
		if (method === "thread/items/list") return { data: [], nextCursor: null };
		return original(method, params);
	});
	await client.loadHistory(ids[1]!);
	await client.start("/data/worktrees/one");
	expect(client.read(ids[1]!)).toMatchObject({ status: "completed" });
	expect(() => client.read(ids[2]!)).toThrow("agent-unavailable");
});

test("keeps running, uncertain and held threads outside the settled budget", async () => {
	const fixture = setup();
	const { client, notify } = fixture;
	const ids = await settledChats(fixture, 10);
	await Promise.all(ids.map((id) => client.send(id, "/data/worktrees/one", "Work")));
	expect(client.cacheStats()).toEqual({ views: 10, journals: 10, eligible: 0, protected: 0 });
	notify("thread/status/changed", { threadId: ids[0]!, status: { type: "notLoaded" } });
	expect(client.cacheStats()).toEqual({ views: 10, journals: 10, eligible: 0, protected: 0 });
	const release = client.holdThread(ids[1]!);
	expect(client.cacheStats()).toEqual({ views: 10, journals: 10, eligible: 0, protected: 1 });
	release();
	expect(client.cacheStats()).toEqual({ views: 10, journals: 10, eligible: 0, protected: 0 });
});

test("evicts a held view only when its last hold ends after a worktree release", async () => {
	const fixture = setup();
	const { client } = fixture;
	const id = (await settledChats(fixture, 1))[0]!;
	const cursor = client.transcriptCursor(id)!;
	const first = client.holdThread(id);
	const second = client.holdThread(id);
	expect(client.cacheStats()).toEqual({ views: 1, journals: 1, eligible: 0, protected: 1 });
	await client.releaseWorktree("/data/worktrees/one", async () => {});
	// The release marks the view, but overlapping protection keeps it resident until the last hold ends.
	expect(client.read(id)).toMatchObject({ status: "completed" });
	expect(client.readUpdates(id, cursor).upserts).toEqual([]);
	first();
	expect(client.read(id)).toMatchObject({ status: "completed" });
	expect(client.readUpdates(id, cursor).upserts).toEqual([]);
	expect(client.cacheStats()).toEqual({ views: 1, journals: 1, eligible: 0, protected: 1 });
	second();
	expect(() => client.read(id)).toThrow("agent-unavailable");
	expect(client.transcriptCursor(id)).toBeUndefined();
	expect(client.cacheStats()).toEqual({ views: 0, journals: 0, eligible: 0, protected: 0 });
});

test("worktree release evicts only its own checkout's settled views and preserves them on failure", async () => {
	const fixture = setup();
	const { client } = fixture;
	const [first] = await settledChats(fixture, 1, "/data/worktrees/one");
	const [second] = await settledChats(fixture, 1, "/data/worktrees/two");
	const firstCursor = client.transcriptCursor(first!)!;
	const secondCursor = client.transcriptCursor(second!)!;
	await expect(
		fixture.client.releaseWorktree("/data/worktrees/one", async () => {
			throw new Error("release failed");
		}),
	).rejects.toThrow("release failed");
	// A failed release keeps the views so a retry can evict them later.
	expect(client.read(first!)).toMatchObject({ status: "completed" });
	expect(client.readUpdates(first!, firstCursor).upserts).toEqual([]);
	expect(client.cacheStats()).toEqual({ views: 2, journals: 2, eligible: 2, protected: 0 });
	await client.releaseWorktree("/data/worktrees/one", async () => {});
	expect(() => client.read(first!)).toThrow("agent-unavailable");
	expect(client.transcriptCursor(first!)).toBeUndefined();
	expect(client.read(second!)).toMatchObject({ status: "completed" });
	expect(client.readUpdates(second!, secondCursor).upserts).toEqual([]);
	await expect(client.start("/data/worktrees/one")).rejects.toThrow("agent-unavailable");
	expect(client.cacheStats()).toEqual({ views: 1, journals: 1, eligible: 1, protected: 0 });
});

test("completion before the turn response stays settled and stale events cannot restore an evicted view", async () => {
	const fixture = setup();
	const { client, rpc, notify } = fixture;
	const titles: Array<[string, string]> = [];
	client.onUnknownTitle((id, title) => titles.push([id, title]));
	const id = await client.start("/data/worktrees/one");
	const original = rpc.getMockImplementation()!;
	rpc.mockImplementation(async (method, params) => {
		if (method === "turn/start")
			notify("turn/completed", {
				threadId: id,
				turn: {
					id: "turn-1",
					status: "completed",
					items: [{ id: "answer", type: "agentMessage", phase: "final_answer", text: "Early" }],
				},
			});
		return original(method, params);
	});
	await client.send(id, "/data/worktrees/one", "Work");
	expect(client.read(id)).toMatchObject({ status: "completed", finalAnswer: "Early" });
	rpc.mockImplementation(original);
	const ids = await settledChats(fixture, 33);
	expect(ids).not.toContain(id);
	expect(() => client.read(id)).toThrow("agent-unavailable");
	notify("thread/name/updated", { threadId: id, threadName: "Renamed chat" });
	expect(titles).toEqual([[id, "Renamed chat"]]);
	expect(client.cacheStats()).toEqual({ views: 32, journals: 32, eligible: 32, protected: 0 });
});

test("reopens an evicted chat through read-only history and keeps the stale-event fence", async () => {
	const fixture = setup();
	const { client, rpc, notify } = fixture;
	const original = rpc.getMockImplementation()!;
	rpc.mockImplementation(async (method, params) => {
		if (method === "thread/read")
			return {
				thread: {
					id: (params as { threadId: string }).threadId,
					cwd: "/data/worktrees/one",
					historyMode: "paginated",
					status: { type: "idle" },
					turns: [],
				},
			};
		if (method === "thread/turns/list")
			return {
				data: [{ id: "restored", status: "completed", items: [] }],
				nextCursor: null,
			};
		if (method === "thread/items/list")
			return {
				data: [
					{
						turnId: "restored",
						item: { id: "answer", type: "agentMessage", phase: "final_answer", text: "Persisted answer" },
					},
				],
				nextCursor: null,
			};
		return original(method, params);
	});
	const path = "/data/worktrees/one";
	const id = await client.start(path);
	const oldCursor = client.transcriptCursor(id)!;
	expect(oldCursor.revision).toBe(0);
	complete(notify, id, 0);
	await settledChats(fixture, 39);
	expect(() => client.read(id)).toThrow("agent-unavailable");
	expect(client.transcriptCursor(id)).toBeUndefined();
	const view = await client.loadHistory(id);
	expect(view).toMatchObject({ status: "completed", finalAnswer: "Persisted answer" });
	expect(client.cacheStats()).toEqual({ views: 32, journals: 32, eligible: 32, protected: 0 });
	const freshCursor = client.transcriptCursor(id)!;
	expect(freshCursor.revision).toBe(0);
	expect(freshCursor.generation).not.toBe(oldCursor.generation);
	expect(() => client.readUpdates(id, oldCursor)).toThrow("agent-unavailable");
	// The reopened view keeps the persisted settled outcome: stale turn events cannot revive execution.
	notify("turn/started", { threadId: id, turn: { id: "stale", status: "inProgress", items: [] } });
	notify("thread/status/changed", { threadId: id, status: { type: "notLoaded" } });
	expect(client.read(id)).toMatchObject({ status: "completed" });
	await client.send(id, path, "Follow up");
	notify("item/agentMessage/delta", { threadId: id, itemId: "new-answer", delta: "Follow-up answer" });
	expect(client.readUpdates(id, freshCursor).upserts).toContainEqual({
		index: 1,
		item: { id: "new-answer", role: "assistant", text: "Follow-up answer" },
	});
});

test("a failed history read leaves no partial view behind an explicit miss", async () => {
	const fixture = setup();
	const { client, rpc } = fixture;
	rpc.mockResolvedValueOnce({
		thread: {
			id: "other",
			cwd: "/data/worktrees/one",
			historyMode: "paginated",
			status: { type: "idle" },
			turns: [],
		},
	});
	await expect(client.loadHistory("codex-1")).rejects.toThrow("agent-unavailable");
	expect(() => client.read("codex-1")).toThrow("agent-unavailable");
	expect(client.cacheStats()).toEqual({ views: 0, journals: 0, eligible: 0, protected: 0 });
});

test("a follow-up on an evicted checkout restores provider routing before dispatch", async () => {
	const fixture = setup();
	const { client, rpc } = fixture;
	const path = "/data/worktrees/one";
	const provider = {
		kind: "ollama",
		endpoint: "http://ollama.internal/v1",
		model: "local:latest",
		compactionThresholdTokens: 8000,
	} as const;
	const result = {
		thread: {
			id: "codex-local",
			cwd: path,
			historyMode: "paginated",
			status: { type: "idle" },
			turns: [],
			modelProvider: "forge_ollama",
		},
		model: "local:latest",
		modelProvider: "forge_ollama",
	};
	rpc.mockResolvedValueOnce(result);
	const id = await client.start(path, provider);
	await settledChats(fixture, 32);
	expect(() => client.read(id)).toThrow("agent-unavailable");
	rpc.mockResolvedValueOnce(result);
	await client.resume(id, path, provider);
	// Restored routing lets a planning follow-up resolve the pinned model after eviction.
	await client.send(
		id,
		path,
		"Plan",
		{ permissions: "full-access" },
		{
			projectId: "repo",
			providerId: "ollama",
			ticketId: "TASK-1",
			phase: "planning",
		},
	);
	const dispatch = rpc.mock.calls.filter(([method]) => method === "turn/start").at(-1)![1] as {
		model: string;
	};
	expect(dispatch.model).toBe("local:latest");
});

test("live successful turns attach completion snapshots and failed or interrupted turns do not", async () => {
	const { client, notify } = setup();
	const completions: { turnId: string; answer?: string }[] = [];
	client.subscribe((_id, _schedulingUpdate, completion) => {
		if (completion) completions.push(completion);
	});
	const path = "/data/worktrees/one";
	const threadId = await client.start(path);
	await client.send(threadId, path, "Work", undefined, { projectId: "repo", phase: "chat" });
	notify("turn/completed", {
		threadId,
		turn: {
			id: "turn-1",
			status: "completed",
			items: [{ id: "msg-1", type: "agentMessage", text: "marked answer", phase: "final_answer" }],
		},
	});
	expect(completions).toEqual([{ turnId: "turn-1", answer: "marked answer" }]);
	// A follow-up turn never inherits the previous answer; its terminal assistant text is the fallback.
	await client.send(threadId, path, "Follow-up", undefined, { projectId: "repo", phase: "chat" });
	notify("turn/completed", {
		threadId,
		turn: {
			id: "turn-1",
			status: "completed",
			items: [{ id: "msg-2", type: "agentMessage", text: "terminal text" }],
		},
	});
	expect(completions).toEqual([
		{ turnId: "turn-1", answer: "marked answer" },
		{ turnId: "turn-1", answer: "terminal text" },
	]);
	await client.send(threadId, path, "Retry", undefined, { projectId: "repo", phase: "chat" });
	notify("turn/completed", {
		threadId,
		turn: { id: "turn-1", status: "failed", items: [], error: { codexErrorInfo: "other" } },
	});
	await client.send(threadId, path, "Retry", undefined, { projectId: "repo", phase: "chat" });
	notify("turn/completed", { threadId, turn: { id: "turn-1", status: "interrupted", items: [] } });
	expect(completions).toHaveLength(2);
});

test("history loads never attach completion snapshots", async () => {
	const { client, notify } = setup();
	const completions: { turnId: string; answer?: string }[] = [];
	client.subscribe((_id, _schedulingUpdate, completion) => {
		if (completion) completions.push(completion);
	});
	const threadId = await client.start("/data/worktrees/one");
	await client.loadHistory(threadId);
	await client.loadHistory(threadId);
	expect(completions).toEqual([]);
	// A reopened settled history keeps the stale-event fence: replayed turn events record nothing.
	notify("turn/started", { threadId, turn: { id: "stale", status: "inProgress", items: [] } });
	notify("turn/completed", {
		threadId,
		turn: {
			id: "stale",
			status: "completed",
			items: [{ id: "msg", type: "agentMessage", text: "answer", phase: "final_answer" }],
		},
	});
	expect(completions).toEqual([]);
	// A fresh dispatch clears the fence, so live notifications attach completion snapshots again.
	await client.send(threadId, "/data/worktrees/one", "Work", undefined, { projectId: "repo", phase: "chat" });
	notify("turn/completed", {
		threadId,
		turn: {
			id: "turn-1",
			status: "completed",
			items: [{ id: "msg", type: "agentMessage", text: "answer", phase: "final_answer" }],
		},
	});
	expect(completions).toEqual([{ turnId: "turn-1", answer: "answer" }]);
});

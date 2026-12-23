import {
	accountsStatusSchema,
	upstreamSyncStatusSchema,
	projectsSchema,
	costsSchema,
	ticketCostSchema,
	workspacesSchema,
	workspaceTreeSchema,
	workspaceFileSchema,
	workspaceDiffSchema,
	repositoryBranchesSchema,
	repositoryTreeSchema,
	repositoryFileSchema,
	repositoryHistorySchema,
	commitDetailSchema,
	commitPatchSchema,
} from "@forge/contracts";
import { agentThreadsSchema, agentViewSchema, agentOptionsSchema, agentFilesSchema } from "@forge/contracts/agents";
import { dockerOverviewSchema } from "@forge/contracts/docker";
import {
	modelProviderHealthListSchema,
	modelProvidersSchema,
	relayMetricsListSchema,
} from "@forge/contracts/model-providers";
import {
	pullRequestsSchema,
	pullRequestSchema,
	pullRequestDiffSchema,
	pullRequestPreviewSchema,
} from "@forge/contracts/pull-requests";
import { taskAgentsSchema } from "@forge/contracts/task-agents";
import { terminalStatusSchema } from "@forge/contracts/terminal";
import {
	epicDetailSchema,
	epicsSchema,
	ticketsSchema,
	ticketSchema,
	ticketWorkflowSchema,
	ticketHistorySchema,
	ticketDiffSchema,
	type TicketHistoryEvent,
	ticketNotificationsSchema,
	ticketAgentMetricsSchema,
} from "@forge/contracts/tickets";
import { createServer, resolveConfig } from "vite";
import type { ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, test } from "vitest";

let server: ViteDevServer;
let origin: string;
beforeAll(async () => {
	server = await createServer({
		mode: "mock",
		cacheDir: "node_modules/.vite-mock-api-test",
		optimizeDeps: { noDiscovery: true, include: [], entries: [] },
		server: { host: "127.0.0.1", port: 5179 },
		logLevel: "silent",
	});
	await server.listen();
	origin = server.resolvedUrls!.local.at(0)!;
});
afterAll(async () => {
	await server?.close();
});
const read = async (path: string) => {
	const response = await fetch(new URL(path, origin));
	expect(response.status).toBe(200);
	expect(response.headers.get("cache-control")).toBe("no-store");
	return response.json();
};

test("mock notifications reference existing tickets and workflows", async () => {
	const notifications = ticketNotificationsSchema
		.parse(await read("/api/tickets/notifications"))
		.filter((item) => item.kind !== "chat-request" && item.kind !== "chat-completed");
	expect(notifications.length).toBeGreaterThan(0);
	for (const notification of notifications) {
		expect(await read(`/api/tickets/${notification.ticket.id}`)).toEqual(notification.ticket);
		expect(await read(`/api/tickets/${notification.ticket.id}/workflow`)).toEqual(notification.workflow);
	}
});

test("Forge chat list includes an open web preview with a frame", async () => {
	const project = projectsSchema.parse(await read("/api/projects")).find(({ name }) => name === "Forge")!;
	const chats = (await read(`/api/projects/${project.id}/chats`)) as { id: string; title: string }[];
	const chat = chats.find(({ title }) => title === "Review the web preview");
	expect(chat).toBeDefined();
	const view = agentViewSchema.parse(await read(`/api/agents/${chat!.id}`));
	expect(view.thread.status).toBe("idle");
	expect(view.preview?.status).toBe("streaming");
	const frame = await fetch(new URL(`/api/agents/${chat!.id}/preview/${view.preview!.revision}/frames`, origin));
	expect(frame.status).toBe(200);
	expect(frame.headers.get("content-type")).toContain("image/");
	expect((await frame.arrayBuffer()).byteLength).toBeGreaterThan(0);
});

test("working ticket exposes an active conversation", async () => {
	const workflow = ticketWorkflowSchema.parse(await read("/api/tickets/TASK-12/workflow"));
	expect(workflow.state).toBe("running");
	expect(workflow.plannerId).toBeDefined();
	const conversation = agentViewSchema.parse(await read(`/api/agents/${workflow.plannerId}`));
	expect(conversation.thread.status).toBe("running");
	expect(conversation.items.length).toBeGreaterThan(0);
});

test("mock providers expose named cards and provider-specific catalogs", async () => {
	const providers = modelProvidersSchema.parse(await read("/api/model-providers"));
	const agents = taskAgentsSchema.parse(await read("/api/task-agents"));
	expect(agents).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				models: expect.arrayContaining([
					expect.objectContaining({ providerId: providers[0]!.id }),
					expect.objectContaining({ providerId: providers[1]!.id }),
				]),
			}),
		]),
	);
	expect(providers.map(({ kind }) => kind)).toEqual(["openai", "ollama", "ollama", "ollama"]);
	const [openai, busy, idle, offline] = providers;
	for (const worker of [busy!, idle!, offline!]) {
		expect(worker.name).toMatch(/^MacBook /);
		expect(worker.endpoint).toMatch(/^http:\/\/ollama-relay:8081\/[^/]+\/openai\/v1$/);
	}
	const busyOptions = agentOptionsSchema.parse(await read(`/api/model-providers/${busy!.id}/model-options`));
	const idleOptions = agentOptionsSchema.parse(await read(`/api/model-providers/${idle!.id}/model-options`));
	for (const options of [busyOptions, idleOptions]) expect(options.skills).toEqual([]);
	expect(busyOptions.models).toEqual(
		["llama3.1:8b", "local:latest", "qwen3-coder:30b"].map((id) => ({ id, name: id, isDefault: false })),
	);
	expect(idleOptions.models).toEqual(
		["local:latest", "qwen3-coder:30b"].map((id) => ({ id, name: id, isDefault: false })),
	);
	expect((await fetch(new URL(`/api/model-providers/${offline!.id}/model-options`, origin))).status).toBe(500);
	const openaiOptions = agentOptionsSchema.parse(await read(`/api/model-providers/${openai!.id}/model-options`));
	expect(openaiOptions.models.length).toBeGreaterThan(0);
	const health = modelProviderHealthListSchema.parse(await read("/api/model-providers/health"));
	expect(health).toEqual([
		{ providerId: openai!.id, status: "usage-limits-reached" },
		{ providerId: busy!.id, status: "healthy" },
		{ providerId: idle!.id, status: "healthy" },
		{ providerId: offline!.id, status: "unhealthy" },
	]);
	const metrics = ticketAgentMetricsSchema.parse(await read("/api/tickets/agent-metrics"));
	expect(metrics.providers).toEqual([
		{ providerId: openai!.id, running: 1, reserved: 1 },
		{ providerId: busy!.id, running: 1, reserved: busy!.maxConcurrentAgents },
	]);
	expect(metrics.agents).toEqual([{ agentId: agents[0]!.id, queued: 2 }]);
	const relay = relayMetricsListSchema.parse(await read("/api/model-providers/relay-metrics"));
	expect(relay).toMatchObject([
		{ providerId: busy!.id, freshness: "fresh", macos: { chipName: "Apple M4 Pro", gpuUtilization: 72 } },
		{ providerId: idle!.id, freshness: "fresh", macos: { chipName: "Apple M3 Pro", gpuUtilization: 2 } },
		{ providerId: offline!.id, freshness: "offline" },
	]);
	const costs = costsSchema.parse(await read("/api/costs?range=-7d"));
	expect(costs.providers).toMatchObject([
		{ id: openai!.id, turns: costs.providerTotals.openai.turns },
		{ id: busy!.id },
		{ id: idle!.id },
		{ id: offline!.id, turns: 0 },
	]);
	expect(costs.providers[1]!.turns).toBeGreaterThan(costs.providers[2]!.turns);
	expect(costs.providers[2]!.turns).toBeGreaterThan(0);
	expect(costs.providers.slice(1).reduce((sum, provider) => sum + provider.turns, 0)).toBe(
		costs.providerTotals.ollama.turns,
	);
	expect(costs.providerTotals.ollama.turns).toBeGreaterThan(0);
	expect(costs.providerTotals.openai.turns + costs.providerTotals.ollama.turns).toBe(costs.totals.turns);
	const catalog = agentOptionsSchema.parse(await read(`/api/model-providers/${providers[0]!.id}/model-options`));
	expect(catalog.models).toHaveLength(1);
});

test("mock TASK-1 diff provides multiple files for reviewing and scrolling", async () => {
	const diff = ticketDiffSchema.parse(await read("/api/tickets/TASK-1/diff"));
	expect(diff).toMatchObject({ status: "ready", branch: expect.any(String), committed: { status: "available" } });
	if (diff.status === "ready" && diff.committed.status === "available") {
		expect(diff.committed.files.length).toBeGreaterThan(10);
		expect(diff.committed.files.some((file) => file.preview.kind === "text")).toBe(true);
	}
});

test("working mock tickets show spinners for the current history phase and milestone", async () => {
	for (const id of ["TASK-12", "TASK-14"]) {
		const history = ticketHistorySchema.parse(await read(`/api/tickets/${id}/history`));
		const current = history.events.at(-1)!;
		expect(current).toMatchObject({ status: "in-progress", outcome: "working" });
		expect(history.phaseOutcomes?.[String(current.phaseId)]).toBe("working");
	}
});

test("mock history exposes safe ordered events and cursor reads", async () => {
	const ticket = ticketsSchema.parse(await read("/api/tickets"))[0]!;
	const history = ticketHistorySchema.parse(await read(`/api/tickets/${ticket.id}/history`));
	expect(history.events.map((event) => event.id)).toEqual(
		[...history.events.map((event) => event.id)].sort((a, b) => a - b),
	);
	const tail = ticketHistorySchema.parse(await read(`/api/tickets/${ticket.id}/history?after=10`));
	expect(tail.events.every((event) => event.id > 10)).toBe(true);
	// Contiguous phase runs are keyed by their first event ID and summarized by their latest child.
	const phases = new Map<number, TicketHistoryEvent[]>();
	let previousVisit: number | undefined;
	for (const event of history.events) {
		expect(event.phaseId).toBeTypeOf("number");
		expect(event.visitId === previousVisit || event.visitId > (previousVisit ?? 0)).toBe(true);
		previousVisit = event.visitId;
		const run = phases.get(event.phaseId!) ?? [];
		run.push(event);
		phases.set(event.phaseId!, run);
	}
	let lastPhase: number | undefined;
	for (const [phaseId, run] of phases) {
		expect(phaseId).toBe(run[0]!.id);
		expect(lastPhase === undefined || phaseId > lastPhase!).toBe(true);
		lastPhase = phaseId;
		expect(history.phaseOutcomes?.[String(phaseId)]).toBe(
			run.filter((event) => event.type !== "status").at(-1)?.outcome
				?? run.find((event) => event.type === "status")?.outcome
				?? "completed",
		);
	}
});

test("mock commit pages expose validated parent links, structured patches and whitespace filtering", async () => {
	const projects = projectsSchema.parse(await read("/api/projects"));
	for (const project of projects) {
		const root = `/api/projects/${project.id}/repository/commits/`;
		const detail = commitDetailSchema.parse(await read(root + "a".repeat(40)));
		for (const parent of detail.parents) commitDetailSchema.parse(await read(root + parent));
		for (const file of detail.files) {
			for (const ignore of [false, true])
				commitPatchSchema.parse(
					await read(
						`${root}${detail.sha}/diff?${new URLSearchParams({ path: file.path, ignoreWhitespace: String(ignore) })}`,
					),
				);
		}
	}
});

test("mock cost data includes every global ticket and archived history", async () => {
	const tickets = ticketsSchema.parse(await read("/api/tickets"));
	const cost = costsSchema.parse(await read("/api/costs"));
	const included = ticketsSchema.parse(await read("/api/tickets?includeArchived=true"));
	expect(included.filter((ticket) => !ticket.archivedAt)).toEqual(tickets);
	expect(included.some((ticket) => ticket.archivedAt)).toBe(true);
	expect(await read("/api/tickets?includeArchived=false")).toEqual(tickets);
	expect(cost.tickets.filter((ticket) => !ticket.archivedAt).map(({ id }) => id)).toEqual(
		tickets.map(({ id }) => id),
	);
	for (const archived of cost.tickets.filter((ticket) => ticket.archivedAt)) {
		expect(await read(`/api/tickets/${archived.id}`)).toMatchObject({ archivedAt: archived.archivedAt });
	}
	expect(cost.days).toHaveLength(8);
	expect(cost.tickets.filter((ticket) => ticket.turns > 0).length).toBeGreaterThan(15);
	expect(cost.days.reduce((sum, day) => sum + day.input, 0)).toBe(cost.totals.input);
	expect(cost.phases.reduce((sum, phase) => sum + phase.turns, 0)).toBe(cost.totals.turns);
	expect(cost.weeklyBudget?.buckets[0]?.resetsAt).toBe(cost.limits?.windows[1]?.resetsAt);
	const longTicket = cost.tickets.find((ticket) => ticket.id === "TASK-136")!;
	const ticketCost = ticketCostSchema.parse(await read("/api/tickets/TASK-136/cost"));
	expect(ticketCost.phases).toEqual(longTicket.phases);
	expect(ticketCost.ticket.turns).toBe(longTicket.turns);
	expect(await read("/api/tickets/TASK-136")).toMatchObject({ title: longTicket.title });
	const recent = costsSchema.parse(await read("/api/costs?range=-1hr"));
	expect(recent.hours).toHaveLength(2);
	expect(recent.totals.turns).toBeLessThan(cost.totals.turns);
});

test("mock chats expose isolated project history and requests while every mutation stays read-only", async () => {
	for (const project of projectsSchema.parse(await read("/api/projects"))) {
		const threads = agentThreadsSchema.parse(await read(`/api/projects/${project.id}/agents`));
		expect(threads.length).toBeGreaterThan(0);
		for (const thread of threads) {
			expect(thread.projectId).toBe(project.id);
			const path = `/api/agents/${thread.id}`;
			expect(agentOptionsSchema.parse(await read(`${path}/options`)).skills.length).toBeGreaterThan(0);
			expect(agentFilesSchema.parse(await read(`${path}/files?query=main`))).toEqual(["src/main.ts"]);
			const view = agentViewSchema.parse(await read(path));
			expect(view.items.length).toBeGreaterThan(0);
			expect(view.requests.length).toBeGreaterThan(0);
			for (const mutation of [
				`/api/projects/${project.id}/agents`,
				`${path}/messages`,
				`${path}/resume`,
				`${path}/interrupt`,
				`${path}/replies`,
			]) {
				expect((await fetch(new URL(mutation, origin), { method: "POST" })).status).toBe(405);
			}
			expect(await read(path)).toEqual(view);
		}
	}
});

test("mock board exposes global tickets across the workflow", async () => {
	{
		const tickets = ticketsSchema.parse(await read("/api/tickets"));
		expect(tickets.length).toBeGreaterThan(0);
		expect(tickets.every((ticket) => ticket.projectId !== null)).toBe(true);
		const ticket = tickets.at(0)!;
		expect(ticketSchema.parse(await read(`/api/tickets/${ticket.id}`))).toEqual(ticket);
		for (const value of tickets) {
			const workflow = ticketWorkflowSchema.parse(await read(`/api/tickets/${value.id}/workflow`));
			expect(workflow.ticketId).toBe(value.id);
			if (value.needsAttention) {
				expect(value.needsAttention).toBe(true);
				expect(workflow.plan?.text).toContain("## Repository navigation");
			}
			expect((await fetch(new URL(`/api/tickets/${value.id}/messages`, origin), { method: "POST" })).status).toBe(
				405,
			);
			expect((await fetch(new URL(`/api/tickets/${value.id}/approve`, origin), { method: "POST" })).status).toBe(
				405,
			);
		}
	}
});

test("mock epic and planning chat open from the ticket awaiting review", async () => {
	const epics = epicsSchema.parse(await read("/api/epics"));
	expect(epics.length).toBeGreaterThan(1);
	const ticket = ticketSchema.parse(await read("/api/tickets/TASK-2"));
	const epic = epics.find(({ id }) => id === ticket.epicId);
	expect(epic).toBeDefined();
	const detail = epicDetailSchema.parse(await read(`/api/epics/${epic!.id}`));
	expect(detail.children).toContainEqual(ticket);
	expect(detail.total).toBe(detail.children.length);
	const workflow = ticketWorkflowSchema.parse(await read("/api/tickets/TASK-2/workflow"));
	expect(workflow.plannerId).toBeDefined();
	const chat = agentViewSchema.parse(await read(`/api/agents/${workflow.plannerId}`));
	expect(chat.thread.projectId).toBe(ticket.projectId);
	expect(chat.items.map(({ role }) => role)).toEqual(expect.arrayContaining(["user", "activity", "assistant"]));
	expect(chat.items.at(-1)).toMatchObject({ kind: "plan", text: workflow.plan?.text });
	const events = await fetch(new URL(`/api/agents/${workflow.plannerId}/events`, origin), { method: "HEAD" });
	expect(events.status).toBe(200);
	expect(events.headers.get("content-type")).toBe("text/event-stream");
});

test("mock board serves container statistics and rejects Docker cleanup", async () => {
	const path = "/api/board/docker";
	const overview = dockerOverviewSchema.parse(await read(path));
	expect(overview.available).toBe(true);
	expect(overview.statisticsStale).toBe(false);
	expect(overview.containers).toHaveLength(2);
	expect(overview.containers.every((container) => container.stats)).toBe(true);
	for (const cleanup of [`${path}/cleanup`, `${path}/containers/${overview.containers.at(0)!.id}/cleanup`]) {
		expect((await fetch(new URL(cleanup, origin), { method: "POST" })).status).toBe(405);
	}
	expect(await read(path)).toEqual(overview);
});

test("mock projects open populated workspaces and schema-valid repository views", async () => {
	const projects = projectsSchema.parse(await read("/api/projects"));
	expect(projects.length).toBeGreaterThan(1);
	const project = projects.at(0)!;
	const workspace = workspacesSchema.parse(await read(`/api/projects/${project.id}/workspaces`)).at(0)!;
	expect(workspace.projectId).toBe(project.id);
	const tree = workspaceTreeSchema.parse(await read(`/api/workspaces/${workspace.id}/tree?path=`));
	expect(tree.entries.some((entry) => entry.kind === "directory")).toBe(true);
	const file = workspaceFileSchema.parse(await read(`/api/workspaces/${workspace.id}/file?path=README.md`));
	expect(file.content).toContain("Forge");
	workspaceDiffSchema.parse(await read(`/api/workspaces/${workspace.id}/diff`));
	const base = `/api/projects/${project.id}/repository`;
	expect(upstreamSyncStatusSchema.parse(await read(`${base}/upstream-sync`))).toEqual({
		state: "ready",
		branch: "main",
		ahead: 2,
		behind: 1,
	});
	expect((await fetch(new URL(`${base}/upstream-sync`, origin), { method: "POST" })).status).toBe(405);
	const branches = repositoryBranchesSchema.parse(await read(`${base}/branches`));
	expect(branches.map((branch) => branch.name)).toContain("main");
	const committed = repositoryTreeSchema.parse(await read(`${base}/tree?branch=main&path=src`));
	expect(committed.entries.at(0)?.path).toBe("src/index.ts");
	repositoryFileSchema.parse(await read(`${base}/file?branch=main&path=src%2Findex.ts`));
	repositoryHistorySchema.parse(await read(`${base}/history?branch=main`));
	accountsStatusSchema.parse(await read("/api/accounts"));
	const prs = pullRequestsSchema.parse(await read(`/api/projects/${project.id}/pull-requests`));
	const pr = pullRequestSchema.parse(await read(`/api/pull-requests/${prs.at(0)!.id}`));
	const diff = pullRequestDiffSchema.parse(await read(`/api/pull-requests/${pr.id}/diff`));
	expect(diff.revision).toEqual(pr.revision);
	expect(pr.discussion.length).toBeGreaterThan(0);
	pullRequestPreviewSchema.parse(await read(`/api/workspaces/${workspace.id}/pull-request-revision`));
	expect(terminalStatusSchema.parse(await read(`/api/workspaces/${workspace.id}/terminal`))).toEqual({});
	const second = projects.at(1)!;
	const secondWorkspace = workspacesSchema.parse(await read(`/api/projects/${second.id}/workspaces`)).at(0)!;
	expect(secondWorkspace.projectId).toBe(second.id);
	expect(secondWorkspace.id).not.toBe(workspace.id);
});

test("unknown API routes and identities return JSON errors; writes cannot alter fixtures", async () => {
	for (const path of ["/api/missing", "/api/projects/unknown/workspaces", "/api/workspaces/unknown/tree"]) {
		const response = await fetch(new URL(path, origin));
		expect(response.status).toBe(404);
		expect(await response.json()).toHaveProperty("error");
	}
	const before = await read("/api/projects");
	for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
		const response = await fetch(new URL("/api/projects", origin), { method });
		expect(response.status).toBe(405);
		expect(response.headers.get("allow")).toBe("GET, HEAD");
	}
	expect(await read("/api/projects")).toEqual(before);
	const head = await fetch(new URL("/api/projects", origin), { method: "HEAD" });
	expect(head.status).toBe(200);
	expect(await head.text()).toBe("");
});

test("mock API is opt-in and excluded from every build mode", async () => {
	for (const [command, mode] of [
		["serve", "development"],
		["build", "production"],
		["build", "mock"],
	] as const) {
		const config = await resolveConfig({ mode, logLevel: "silent" }, command);
		expect(config.plugins.some((plugin) => plugin.name === "forge-mock-api")).toBe(false);
	}
});

test("mock preview serves the app HTML without a preview banner", async () => {
	const response = await fetch(new URL("/repos", origin));
	expect(response.status).toBe(200);
	const html = await response.text();
	expect(html).toContain('<div id="root"></div>');
	expect(html).not.toContain("Forge mock preview");
});

test("mock preview can serve lazy ticket Markdown on first use", async () => {
	const response = await fetch(new URL("/src/agents/agent-activity.tsx", origin));
	expect(response.status).toBe(200);
	const markdownImport = (await response.text()).match(/import\("([^"]+\/react-markdown\.js\?v=[^"]+)"\)/)?.[1];
	expect(markdownImport).toBeDefined();
	const markdown = await fetch(new URL(markdownImport!, origin));
	expect(markdown.status).toBe(200);
});

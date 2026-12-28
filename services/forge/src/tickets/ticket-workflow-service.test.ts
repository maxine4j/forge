import { randomUUID } from "node:crypto";

import { sleep } from "@forge/backend-infrastructure/sleep";
import type { AgentView } from "@forge/contracts/agents";
import { defaultMaxHandoffs, type ModelProvider, type ModelProviderHealth } from "@forge/contracts/model-providers";
import type { PipelineRun } from "@forge/contracts/pipelines";
import type { TaskAgent, TaskAgentModel } from "@forge/contracts/task-agents";
import type { Ticket, TicketExecutionSettings } from "@forge/contracts/tickets";
import { expect, test, vi } from "vitest";

import { AgentExecutionTracker } from "../agents/agent-execution-tracker.ts";
import { AgentService, StandaloneCapacityError, type ITicketAgents } from "../agents/agent-service.ts";
import { AgentError } from "../agents/errors.ts";
import type { AgentThreadRecord } from "../agents/types.ts";
import { AccessService } from "../auth/access-service.ts";
import type { AgentRuntimeView } from "../codex/types.ts";
import { modelProviderHealth } from "../model-providers/model-provider-health.ts";
import { ModelProviderService, type IModelProviderService } from "../model-providers/model-provider-service.ts";
import type { RequiredPipelineInput } from "../pipelines/pipeline-service.ts";
import { TaskAgentService, type ITaskAgents } from "../task-agents/task-agent-service.ts";
import { WorkspaceError } from "../workspaces/errors.ts";
import { BoardConcurrencyService } from "./board-concurrency-service.ts";
import type { WorkflowHistoryIntent } from "./ticket-history-store.ts";
import { parseTicketPlan } from "./ticket-plan-format.ts";
import { TicketPrompts, ticketCompletionInstructions } from "./ticket-prompts.ts";
import { TicketWorkflowService } from "./ticket-workflow-service.ts";
import { providerCapacityCheck } from "./ticket-workflow-store.ts";
import {
	ticketWorkflowRecordSchema,
	type CodexQuotaWindowSample,
	type TicketPreemption,
	type TicketWorkflowRecord,
} from "./types.ts";

const actor = { username: "owner" };

test("agent metrics count queued phases and held reservations independently", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner");
	const implementer = await f.addAgent("Implementer");
	const providerId = "123e4567-e89b-42d3-a456-426614174001";
	const first = f.create("TASK-1");
	first.status = "todo";
	first.executionSettings = { plannerAgentId: planner.id, implementerAgentId: implementer.id };
	const second = f.create("TASK-2");
	second.status = "in-progress";
	second.executionSettings = { implementerAgentId: implementer.id, workflowPreset: "one-shot" };
	f.jobs.set(second.id, {
		ticketId: second.id,
		phase: "implementation",
		state: "queued",
		mergeAttempts: 0,
		reservation: providerId,
	});
	const third = f.create("TASK-3");
	third.status = "in-progress";
	f.jobs.set(third.id, {
		ticketId: third.id,
		phase: "implementation",
		state: "running",
		mergeAttempts: 0,
		reservation: providerId,
	});
	expect(await f.service.agentMetrics(actor)).toEqual({
		providers: [{ providerId, running: 1, reserved: 2 }],
		agents: [
			{ agentId: planner.id, queued: 1 },
			{ agentId: implementer.id, queued: 1 },
		],
	});
	await expect(f.service.agentMetrics({ username: "other" })).rejects.toThrow();
	first.executionSettings = {
		plannerAgentId: planner.id,
		implementerAgentId: implementer.id,
		workflowPreset: "one-shot",
	};
	f.jobs.set(first.id, { ticketId: first.id, phase: "planning", state: "queued", mergeAttempts: 0 });
	f.jobs.set(second.id, { ...f.jobs.get(second.id)!, state: "setup-failed" });
	expect((await f.service.agentMetrics(actor)).agents).toEqual([{ agentId: implementer.id, queued: 1 }]);
	f.jobs.set(first.id, { ...f.jobs.get(first.id)!, phase: "review" });
	expect((await f.service.agentMetrics(actor)).agents).toEqual([]);
});

test("agent metrics select saved-plan and pinned agents and exclude inactive lifecycle states", async () => {
	const f = namedFixture(() => "paused");
	const planner = await f.addAgent("Planner");
	const implementer = await f.addAgent("Implementer");
	const pinned = await f.addAgent("Pinned");
	const saved = f.create("TASK-1");
	saved.status = "todo";
	saved.executionSettings = { plannerAgentId: planner.id, implementerAgentId: implementer.id };
	f.jobs.set(saved.id, {
		ticketId: saved.id,
		phase: "planning",
		state: "queued",
		mergeAttempts: 0,
		plan: { revision: 1, text: "Saved plan" },
	});
	const reserved = f.create("TASK-2");
	reserved.status = "in-progress";
	reserved.executionSettings = { implementerAgentId: implementer.id };
	f.jobs.set(reserved.id, {
		ticketId: reserved.id,
		phase: "implementation",
		state: "queued",
		mergeAttempts: 0,
		reservation: f.planner.id,
		implementationProviderSnapshot: await f.taskAgents.resolve(actor, pinned.id),
	});
	for (const [index, state] of (["failed", "setup-failed", "resetting", "merge-queued", "idle"] as const).entries()) {
		const ticket = f.create(`TASK-${index + 3}`);
		ticket.status = "in-progress";
		ticket.executionSettings = { implementerAgentId: implementer.id };
		f.jobs.set(ticket.id, { ticketId: ticket.id, phase: "implementation", state, mergeAttempts: 0 });
	}
	expect((await f.service.agentMetrics(actor)).agents).toEqual([
		{ agentId: implementer.id, queued: 1 },
		{ agentId: pinned.id, queued: 1 },
	]);
});

test("agent metrics exclude a phase while its setup is in progress", async () => {
	const f = namedFixture();
	const agent = await f.addAgent("Agent");
	const ticket = f.create();
	await f.ready(ticket, agent);
	const original = f.agents.createTicketThread.getMockImplementation()!;
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	f.agents.createTicketThread.mockImplementationOnce(async (...args) => {
		await gate;
		return original(...args);
	});
	const tick = f.service.tick(actor);
	try {
		await vi.waitFor(() => expect(f.agents.createTicketThread).toHaveBeenCalled());
		expect((await f.service.agentMetrics(actor)).agents).toEqual([]);
	} finally {
		release();
		await tick;
	}
});

function namedFixture(
	dispatchMode?: Parameters<typeof fixture>[0],
	quotaExhausted?: () => Promise<boolean>,
	countClaims?: (id: string) => Promise<number>,
	readQuotaWindows?: Parameters<typeof fixture>[5],
	clock?: Parameters<typeof fixture>[6],
) {
	const planner: ModelProvider = {
		id: "123e4567-e89b-42d3-a456-426614174001",
		name: "OpenAI",
		kind: "openai",
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: defaultMaxHandoffs,
	};
	const implementer: ModelProvider = {
		id: "123e4567-e89b-42d3-a456-426614174002",
		name: "Local",
		kind: "ollama",
		endpoint: "http://local/v1",
		compactionThresholdTokens: 8000,
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: defaultMaxHandoffs,
	};
	const records = new Map([planner, implementer].map((p) => [p.id, p]));
	const checkHealth = vi.fn(async (_provider: ModelProvider): Promise<ModelProviderHealth["status"]> => "healthy");
	const providers = new ModelProviderService(
		{
			list: async () => [...records.values()],
			get: async (id) => records.get(id),
			save: async (p) => {
				records.set(p.id, p);
			},
		},
		new AccessService({ owner: "owner", origin: "https://forge.example" }),
		() => "123e4567-e89b-42d3-a456-426614174003",
		async (p) => {
			if (p.kind === "ollama") {
				if (!p.model) throw new Error("Expected a selected Ollama model");
				return {
					models: [{ id: p.model, name: p.model, isDefault: true }],
					skills: [],
					supportsAutoReview: false,
				};
			}
			return {
				models: ["test-model", "other-model"].map((id) => ({
					id,
					name: id,
					isDefault: id === "test-model",
					supportedReasoningEfforts: ["low", "high"].map((reasoningEffort) => ({
						reasoningEffort,
						description: reasoningEffort,
					})),
				})),
				skills: [],
			};
		},
		undefined,
		undefined,
		checkHealth,
	);
	const recordsById = new Map<string, TaskAgent>();
	const taskAgents = new TaskAgentService(
		{
			list: async () => [...recordsById.values()],
			get: async (id) => recordsById.get(id),
			save: async (agent) => {
				recordsById.set(agent.id, agent);
			},
			retire: async (id) => {
				const agent = recordsById.get(id);
				if (!agent || agent.retired) return false;
				recordsById.set(id, { ...agent, retired: true });
				return true;
			},
		},
		providers,
		new AccessService({ owner: "owner", origin: "https://forge.example" }),
		() => `123e4567-e89b-42d3-a456-${String(recordsById.size + 100).padStart(12, "0")}`,
		() => 0,
	);
	const f = fixture(dispatchMode, providers, taskAgents, quotaExhausted, countClaims, readQuotaWindows, clock);
	f.agents.catalogOptions.mockImplementation(async (_actor, id) => {
		const call = f.agents.createTicketThread.mock.calls.find((call) => call[2] === f.views.get(id!)?.thread.title);
		const snapshot = call?.[5];
		return providers.snapshotOptions(actor, snapshot?.configuration ?? { kind: "openai" });
	});
	const addAgent = (
		name: string,
		models: TaskAgentModel[] = [{ providerId: planner.id, model: "test-model" }],
		maxConcurrentTickets?: number,
	) => taskAgents.save(actor, { name, models, maxConcurrentTickets });
	const ready = async (ticket: Ticket, planner: TaskAgent, implementer = planner, skipPlanning = false) => {
		await f.service.settings(actor, ticket, {
			plannerAgentId: planner.id,
			implementerAgentId: implementer.id,
			skipPlanning,
		});
		await f.service.move(actor, ticket, { status: "todo" });
	};
	return { ...f, planner, implementer, providers, taskAgents, addAgent, ready, checkHealth };
}

test("ticket avatars follow the workflow phase and retain retired assignees", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner");
	const implementer = await f.addAgent("Implementer");
	const ticket = f.create();
	await f.service.settings(actor, ticket, { plannerAgentId: planner.id, implementerAgentId: implementer.id });
	const assigned = () => f.service.capabilities(actor, f.tickets.get(ticket.id)!);
	expect((await assigned()).assignee).toEqual({
		name: planner.name,
		avatarColour: planner.avatarColour,
		avatarSymbol: "Robot",
	});
	await f.service.move(actor, ticket, { status: "todo" });
	const job = f.jobs.get(ticket.id)!;
	f.jobs.set(ticket.id, { ...job, phase: "implementation", state: "running" });
	await f.taskAgents.save(
		actor,
		{ name: implementer.name, models: implementer.models, avatarColour: "Teal", avatarSymbol: "Apple" },
		implementer.id,
	);
	await f.taskAgents.retire(actor, implementer.id);
	expect((await assigned()).assignee).toEqual({
		name: implementer.name,
		avatarColour: "Teal",
		avatarSymbol: "Apple",
	});
	expect((await f.service.boardCapabilities(actor, [f.tickets.get(ticket.id)!])).get(ticket.id)).toEqual(
		await assigned(),
	);
});

test("independent assignees pin model and provider for feedback, recovery and rebase", async () => {
	const f = namedFixture();
	const planner = await f.taskAgents.save(actor, {
		name: "Planner",
		models: [{ providerId: f.planner.id, model: "test-model", reasoningEffort: "high" }],
	});
	const implementer = await f.taskAgents.save(actor, {
		name: "Implementer",
		models: [{ providerId: f.implementer.id, model: "local" }],
	});
	const ticket = f.create();
	await f.service.settings(actor, ticket, { plannerAgentId: planner.id, implementerAgentId: implementer.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const plannerId = f.jobs.get(ticket.id)!.plannerId!;
	await expect(
		f.service.settings(actor, ticket, { plannerAgentId: planner.id, implementerAgentId: implementer.id }),
	).rejects.toThrow("ticket-conflict");
	await f.taskAgents.retire(actor, planner.id);
	await f.providers.remove(actor, f.planner.id);
	await expect(
		f.service.settings(actor, ticket, { plannerAgentId: implementer.id, implementerAgentId: implementer.id }),
	).rejects.toThrow("ticket-conflict");
	f.complete(plannerId, "Plan");
	await f.service.tick(actor);
	await f.service.message(actor, ticket, "Adjust plan");
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[5]).toMatchObject({ model: "test-model", reasoningEffort: "high" });
	f.complete(plannerId, "Revised plan");
	await f.service.tick(actor);
	await f.service.approve(actor, ticket, 2);
	await f.makeService().tick(actor);
	const job = f.jobs.get(ticket.id)!;
	expect(job.implementationProviderSnapshot).toMatchObject({
		agentId: implementer.id,
		configuration: { kind: "ollama", model: "local", compactionThresholdTokens: 8000 },
	});
	await f.providers.update(actor, f.implementer.id, { compactionThresholdTokens: 16000 });
	await f.taskAgents.save(
		actor,
		{ name: "Implementer", models: [{ providerId: f.implementer.id, model: "edited" }] },
		implementer.id,
	);
	f.complete(job.implementerId!);
	await f.service.tick(actor);
	f.merges.merge.mockResolvedValueOnce({ status: "rebase" });
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[3]?.phase).toBe("rebase");
	expect(f.agents.dispatch.mock.calls.at(-1)?.[5]).toMatchObject({ model: "local" });
	expect(f.agents.createTicketThread.mock.calls.at(-1)?.[5]?.configuration).toMatchObject({
		compactionThresholdTokens: 8000,
	});
	expect(JSON.stringify(await f.service.get(actor, ticket.id))).not.toContain("http://");
});

test("skip planning needs only an implementer and retirement blocks unpinned dispatch", async () => {
	const f = namedFixture();
	const agent = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { implementerAgentId: agent.id, skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.taskAgents.retire(actor, agent.id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "setup-failed", providerSelectionError: true });
	expect(f.agents.createTicketThread).not.toHaveBeenCalled();
	expect(ticket.status).toBe("todo");
	const replacement = await f.addAgent("Replacement");
	await f.service.move(actor, ticket, { status: "backlog" });
	await f.service.settings(actor, ticket, { implementerAgentId: replacement.id, skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "running", reservation: f.planner.id });
});

test("the worktree is created only when the scheduler admits the ticket to In progress", async () => {
	const f = namedFixture();
	const agent = await f.addAgent("Implementer");
	const ticket = f.create();
	await f.service.settings(actor, ticket, { implementerAgentId: agent.id, skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	expect(ticket.status).toBe("todo");
	expect(f.jobs.get(ticket.id)?.workspaceId).toBeUndefined();
	expect(f.agents.createTicketThread).not.toHaveBeenCalled();
	let statusAtThreadSetup: Ticket["status"] | undefined;
	const original = f.agents.createTicketThread.getMockImplementation()!;
	f.agents.createTicketThread.mockImplementationOnce(async (...args) => {
		statusAtThreadSetup = ticket.status;
		return original(...args);
	});
	await f.service.tick(actor);
	expect(statusAtThreadSetup).toBe("in-progress");
	expect(ticket.status).toBe("in-progress");
	expect(f.jobs.get(ticket.id)?.workspaceId).toMatch(/^workspace-/);
	expect(f.agents.createTicketThread).toHaveBeenCalledOnce();
	expect(f.agents.createTicketThread.mock.calls.at(-1)?.[3]).toBeUndefined();
});

test("a paused board keeps Ready tickets without a worktree", async () => {
	const f = namedFixture(() => "paused");
	const agent = await f.addAgent("Implementer");
	const ticket = f.create();
	await f.service.settings(actor, ticket, { implementerAgentId: agent.id, skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	expect(ticket.status).toBe("todo");
	expect(f.jobs.get(ticket.id)?.workspaceId).toBeUndefined();
	expect(f.agents.createTicketThread).not.toHaveBeenCalled();
});

test("an in-progress ticket hands implementation to another agent once no turn is running", async () => {
	const f = namedFixture();
	const openai = await f.addAgent("OpenAI");
	const local = await f.addAgent("Local", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { implementerAgentId: openai.id, skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const first = f.jobs.get(ticket.id)!;
	expect(first).toMatchObject({ phase: "implementation", state: "running", reservation: f.planner.id });
	expect(ticket.status).toBe("in-progress");
	// The weekly quota ran out, so the retired Implementer leaves and a local agent takes over.
	f.jobs.set(ticket.id, { ...first, state: "failed" });
	await f.service.settings(actor, ticket, { implementerAgentId: local.id, skipPlanning: true });
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "queued",
		implementerId: undefined,
		reservation: undefined,
		implementationProviderSnapshot: undefined,
		previousImplementerIds: [first.implementerId],
	});
	await f.service.tick(actor);
	const second = f.jobs.get(ticket.id)!;
	expect(second).toMatchObject({ state: "running", reservation: f.implementer.id });
	expect(second.implementationProviderSnapshot).toMatchObject({
		agentId: local.id,
		configuration: { kind: "ollama", model: "local" },
	});
	expect(second.implementerId).not.toBe(first.implementerId);
	expect(second.workspaceId).toBe(first.workspaceId);
	expect(f.agents.createTicketThread).toHaveBeenCalledTimes(2);
});

test("an in-progress ticket swaps its Implementer only while no turn runs", async () => {
	const f = namedFixture();
	const ticket = f.create();
	ticket.status = "in-progress";
	for (const state of ["running", "dispatching", "uncertain", "merge-queued", "resetting"] as const) {
		f.jobs.set(ticket.id, {
			ticketId: ticket.id,
			phase: "implementation",
			state,
			mergeAttempts: 0,
			reservation: f.planner.id,
		});
		const blocked = await f.addAgent(`Blocked ${state}`);
		await expect(f.service.settings(actor, ticket, { implementerAgentId: blocked.id })).rejects.toThrow(
			"ticket-conflict",
		);
		expect(f.tickets.get(ticket.id)!.executionSettings).toBeUndefined();
	}
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "implementation",
		state: "failed",
		mergeAttempts: 0,
		reservation: f.planner.id,
	});
	await f.service.settings(actor, ticket, { implementerAgentId: (await f.addAgent("First")).id });
	for (const [index, state] of (["queued", "setup-failed", "failed", "idle"] as const).entries()) {
		f.jobs.set(ticket.id, {
			ticketId: ticket.id,
			phase: "implementation",
			state,
			mergeAttempts: 0,
			reservation: state === "queued" ? undefined : f.planner.id,
		});
		await f.service.settings(actor, ticket, { implementerAgentId: (await f.addAgent(`Next ${index}`)).id });
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", implementerId: undefined });
	}
});

test("an in-progress ticket still rejects every other settings change", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner");
	const current = await f.addAgent("Current");
	const replacement = await f.addAgent("Replacement");
	const ticket = f.create();
	ticket.status = "in-progress";
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "implementation",
		state: "failed",
		mergeAttempts: 0,
		implementerId: "123e4567-e89b-42d3-a456-426614174100",
	});
	const expectConflict = async (settings: TicketExecutionSettings) =>
		await expect(f.service.settings(actor, ticket, settings)).rejects.toThrow("ticket-conflict");
	await f.service.settings(actor, ticket, { implementerAgentId: current.id });
	await expectConflict({});
	await expectConflict({ implementerAgentId: current.id });
	await expectConflict({ implementerAgentId: replacement.id, permissions: "full-access" });
	await expectConflict({ implementerAgentId: replacement.id, skipPlanning: true });
	await expectConflict({ plannerAgentId: planner.id, implementerAgentId: replacement.id });
	await expectConflict({ plannerAgentId: planner.id });
	await expectConflict({ plannerAgentId: planner.id, implementerAgentId: current.id });
	await f.service.settings(actor, ticket, { implementerAgentId: replacement.id });
	expect(f.tickets.get(ticket.id)!.executionSettings).toMatchObject({ implementerAgentId: replacement.id });
});

test("explicit one-shot wins over the legacy flag and does not validate a retained planner", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner");
	const implementer = await f.addAgent("Implementer");
	const ticket = f.create();
	await f.service.settings(actor, ticket, { plannerAgentId: planner.id, implementerAgentId: implementer.id });
	await f.taskAgents.retire(actor, planner.id);
	await f.service.settings(actor, ticket, {
		plannerAgentId: planner.id,
		implementerAgentId: implementer.id,
		workflowPreset: "one-shot",
		skipPlanning: false,
	});
	await f.service.move(actor, ticket, { status: "todo" });
	await expect(f.service.settings(actor, ticket, {})).rejects.toThrow("ticket-conflict");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", state: "running" });
});

test.each(["planner-subtasks", "planner-implementer", "one-shot"] as const)(
	"%s reuses a saved plan without planning or another approval",
	async (workflowPreset) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.settings(actor, ticket, { workflowPreset });
		f.jobs.set(ticket.id, {
			ticketId: ticket.id,
			phase: "planning",
			state: "idle",
			mergeAttempts: 0,
			plan: { revision: 3, text: "Saved legacy plan" },
		});
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", approvedRevision: 3, state: "running" });
		expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("Saved legacy plan");
	},
);

test("ordered fallbacks skip full and incompatible providers and the scheduler scans past a busy ticket", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("OpenAI only");
	const local = { providerId: f.implementer.id, model: "first-local" };
	const fallback = await f.addAgent("With fallback", [...planner.models, local, { ...local, model: "second-local" }]);
	const holder = f.create();
	const waiting = f.create("TASK-2");
	const routed = f.create("TASK-3");
	await f.ready(holder, planner);
	await f.ready(waiting, planner);
	await f.ready(routed, fallback);
	await f.service.tick(actor);
	expect(waiting.status).toBe("todo");
	expect(f.jobs.get(waiting.id)).toMatchObject({ state: "queued" });
	expect(f.jobs.get(routed.id)).toMatchObject({
		reservation: f.implementer.id,
		planningProviderSnapshot: { model: "first-local" },
	});
	await f.taskAgents.save(actor, { name: fallback.name, models: [local, ...planner.models] }, fallback.id);
	const reviewing = f.create("TASK-4");
	await f.service.settings(actor, reviewing, {
		plannerAgentId: fallback.id,
		implementerAgentId: fallback.id,
		permissions: "approve-for-me",
	});
	await f.service.move(actor, reviewing, { status: "todo" });
	// Free local capacity. The incompatible option must still be skipped.
	f.complete(f.jobs.get(routed.id)!.plannerId!, "Plan");
	await f.service.tick(actor);
	await f.service.archive(actor, routed, "2026-11-14T00:00:00.000Z");
	await f.service.tick(actor);
	expect(reviewing.status).toBe("todo");
	expect(f.jobs.get(reviewing.id)).toMatchObject({ state: "queued" });
	await f.providers.remove(actor, f.planner.id);
	await f.service.tick(actor);
	expect(f.jobs.get(reviewing.id)).toMatchObject({ state: "setup-failed", providerSelectionError: true });
});

test("the board limit admits Ready tickets in board order and archiving releases a slot", async () => {
	const f = namedFixture();
	let limit = 1;
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => limit));
	const planner = await f.addAgent("Planner", undefined, 3);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 3 });
	const board = ["TASK-1", "TASK-2", "TASK-3"].map((id) => f.create(id));
	for (const ticket of board) await f.ready(ticket, planner);
	await service.tick(actor);
	expect(board.map((ticket) => ticket.status)).toEqual(["in-progress", "todo", "todo"]);
	expect(f.jobs.get("TASK-2")).toMatchObject({ state: "queued" });
	// Settled work still holds its slot while the ticket is In progress, and archiving releases it.
	f.complete(f.jobs.get("TASK-1")!.plannerId!, "Plan");
	await service.tick(actor);
	expect(board.map((ticket) => ticket.status)).toEqual(["in-progress", "todo", "todo"]);
	await service.archive(actor, board[0]!, "2026-11-04T00:00:00.000Z");
	await service.tick(actor);
	expect(board.map((ticket) => ticket.status)).toEqual(["in-progress", "in-progress", "todo"]);
	expect(board[0]!.archivedAt).toBe("2026-11-04T00:00:00.000Z");
});

test("completing In progress work merges it and admits the next Ready ticket", async () => {
	const f = namedFixture();
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 1));
	const agent = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const board = ["TASK-1", "TASK-2"].map((id) => f.create(id));
	for (const ticket of board) await f.ready(ticket, agent, agent, true);
	await service.tick(actor);
	expect(board.map((ticket) => ticket.status)).toEqual(["in-progress", "todo"]);
	f.complete(f.jobs.get("TASK-1")!.implementerId!);
	await service.tick(actor);
	await service.tick(actor);
	expect(board.map((ticket) => ticket.status)).toEqual(["done", "in-progress"]);
});

test("lowering the board limit leaves running work untouched and raising it resumes admissions", async () => {
	const f = namedFixture();
	let limit = 2;
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => limit));
	const agent = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const board = ["TASK-1", "TASK-2", "TASK-3"].map((id) => f.create(id));
	for (const ticket of board) await f.ready(ticket, agent, agent, true);
	await service.tick(actor);
	expect(board.map((ticket) => ticket.status)).toEqual(["in-progress", "in-progress", "todo"]);
	limit = 1;
	await service.tick(actor);
	expect(board.map((ticket) => ticket.status)).toEqual(["in-progress", "in-progress", "todo"]);
	expect(f.jobs.get("TASK-3")).toMatchObject({ state: "queued" });
	expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
	limit = 3;
	await service.tick(actor);
	expect(board.map((ticket) => ticket.status)).toEqual(["in-progress", "in-progress", "in-progress"]);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(3);
});

test("a dependency-blocked first-position Ready ticket claims no capacity until every prerequisite is Done", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner", undefined, 3);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 3 });
	const blocked = f.create("TASK-1");
	blocked.dependencyIds = ["TASK-2", "TASK-3"];
	await f.service.settings(actor, blocked, { plannerAgentId: planner.id, implementerAgentId: planner.id });
	await f.service.move(actor, blocked, { status: "todo" });
	const prerequisite = f.create("TASK-2");
	await f.service.settings(actor, prerequisite, {
		implementerAgentId: planner.id,
		workflowPreset: "one-shot",
	});
	await f.service.move(actor, prerequisite, { status: "todo" });
	const waiting = f.create("TASK-3");
	await f.service.tick(actor);
	// The blocked ticket keeps its position and reserves nothing while the eligible work behind it starts.
	expect(blocked.status).toBe("todo");
	expect(f.jobs.get(blocked.id)).toMatchObject({ state: "queued" });
	expect(f.jobs.get(blocked.id)?.reservation).toBeUndefined();
	expect(f.jobs.get(blocked.id)?.workspaceId).toBeUndefined();
	expect(f.jobs.get(blocked.id)?.executionRepositoryId).toBeUndefined();
	expect(f.agents.createTicketThread).toHaveBeenCalledTimes(1);
	expect(f.agents.createTicketThread.mock.calls[0]![2]).toBe("TASK-2 implementation");
	expect(prerequisite.status).toBe("in-progress");
	// Partial completion leaves the dependent blocked.
	f.complete(f.jobs.get(prerequisite.id)!.implementerId!);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(f.tickets.get(prerequisite.id)?.status).toBe("done");
	await f.service.tick(actor);
	expect(blocked.status).toBe("todo");
	expect(f.jobs.get(blocked.id)?.reservation).toBeUndefined();
	expect(f.agents.createTicketThread).toHaveBeenCalledTimes(1);
	// Final completion makes the dependent eligible on the next pass.
	f.tickets.get(waiting.id)!.status = "done";
	await f.service.tick(actor);
	expect(blocked.status).toBe("in-progress");
	expect(f.jobs.get(blocked.id)).toMatchObject({ phase: "planning" });
	expect(f.agents.createTicketThread).toHaveBeenCalledTimes(2);
	expect(f.agents.createTicketThread.mock.calls[1]![2]).toBe("TASK-1 planning");
});

test("archived Done satisfies a dependency while an unfinished archived prerequisite blocks admission", async () => {
	const f = namedFixture();
	const implementer = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const dependent = f.create("TASK-1");
	dependent.dependencyIds = ["TASK-2", "TASK-3"];
	await f.service.settings(actor, dependent, { implementerAgentId: implementer.id, workflowPreset: "one-shot" });
	await f.service.move(actor, dependent, { status: "todo" });
	const archivedDone = f.create("TASK-2");
	archivedDone.status = "done";
	archivedDone.archivedAt = "2026-11-04T00:00:00.000Z";
	const unfinished = f.create("TASK-3");
	unfinished.archivedAt = "2026-11-04T00:00:00.000Z";
	await f.service.tick(actor);
	expect(dependent.status).toBe("todo");
	expect(f.jobs.get(dependent.id)).toMatchObject({ state: "queued" });
	expect(f.jobs.get(dependent.id)?.reservation).toBeUndefined();
	expect(f.agents.createTicketThread).not.toHaveBeenCalled();
	// Persisted Done is the only completion condition, even for an archived prerequisite.
	f.tickets.get(unfinished.id)!.status = "done";
	await f.service.tick(actor);
	expect(dependent.status).toBe("in-progress");
	expect(f.jobs.get(dependent.id)).toMatchObject({ phase: "implementation" });
	expect(f.agents.createTicketThread).toHaveBeenCalledTimes(1);
	expect(f.agents.createTicketThread.mock.calls[0]![2]).toBe("TASK-1 implementation");
});

test("a missing dependency reference keeps the dependent blocked and visible by ID", async () => {
	const f = namedFixture();
	const implementer = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const dependent = f.create("TASK-1");
	dependent.dependencyIds = ["TASK-2", "TASK-99"];
	await f.service.settings(actor, dependent, { implementerAgentId: implementer.id, workflowPreset: "one-shot" });
	await f.service.move(actor, dependent, { status: "todo" });
	const known = f.create("TASK-2");
	known.status = "done";
	await f.service.tick(actor);
	expect(dependent.status).toBe("todo");
	expect(f.jobs.get(dependent.id)).toMatchObject({ state: "queued" });
	expect(f.jobs.get(dependent.id)?.reservation).toBeUndefined();
	expect(f.agents.createTicketThread).not.toHaveBeenCalled();
});

test("a prerequisite completed earlier in the same scheduler pass unblocks the dependent", async () => {
	const f = namedFixture();
	const implementer = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const first = f.create("TASK-1");
	const second = f.create("TASK-2");
	for (const ticket of [first, second]) {
		await f.service.settings(actor, ticket, { implementerAgentId: implementer.id, workflowPreset: "one-shot" });
		await f.service.move(actor, ticket, { status: "todo" });
	}
	const dependent = f.create("TASK-3");
	dependent.dependencyIds = ["TASK-1", "TASK-2"];
	await f.service.settings(actor, dependent, { implementerAgentId: implementer.id, workflowPreset: "one-shot" });
	await f.service.move(actor, dependent, { status: "todo" });
	await f.service.tick(actor);
	expect([first.status, second.status, dependent.status]).toEqual(["in-progress", "in-progress", "todo"]);
	f.complete(f.jobs.get(first.id)!.implementerId!);
	f.complete(f.jobs.get(second.id)!.implementerId!);
	await f.service.tick(actor);
	await f.service.tick(actor);
	// Fresh status reads let the pass that completes the prerequisites also admit the dependent.
	expect(dependent.status).toBe("in-progress");
	expect(f.agents.createTicketThread.mock.calls.map((call) => call[2])).toContain("TASK-3 implementation");
});

test("plan feedback rejects stale and approved revisions without queuing a turn", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	f.complete(job.plannerId!, "# Plan");
	await f.service.tick(actor);
	const current = f.tickets.get(ticket.id)!;
	await expect(f.service.message(actor, current, "Change scope", undefined, 2)).rejects.toThrow("ticket-conflict");
	expect(f.jobs.get(ticket.id)?.state).toBe("idle");
	await f.service.message(actor, current, "Change scope", undefined, 1);
	expect(f.jobs.get(ticket.id)?.state).toBe("queued");
	await expect(f.service.message(actor, current, "Duplicate", undefined, 1)).rejects.toThrow("ticket-conflict");
});

test("planning dispatch names the attempt kind and approvals accept the plan", async () => {
	const f = fixture();
	const ticket = f.create();
	const intents = () => f.store.save.mock.calls.map(([, , intent]) => intent);
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	// The first planning dispatch opens a "planning" attempt; a queued message opens no work row.
	expect(intents()).toContainEqual({ planningAttempt: "planning" });
	f.complete(f.jobs.get(ticket.id)!.plannerId!, "# Plan");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "idle" });
	expect(intents().filter((intent) => intent?.planApproved)).toHaveLength(0);
	// Accepted feedback is processed against the saved proposal as a "revising-plan" attempt.
	await f.service.message(actor, f.tickets.get(ticket.id)!, "Adjust plan", undefined, 1);
	expect(f.jobs.get(ticket.id)?.state).toBe("queued");
	await f.service.tick(actor);
	expect(intents()).toContainEqual({ planningAttempt: "revising-plan" });
	f.complete(f.jobs.get(ticket.id)!.plannerId!, "# Revised plan");
	await f.service.tick(actor);
	await f.service.approve(actor, f.tickets.get(ticket.id)!, 2);
	expect(intents()).toContainEqual({ planApproved: true });
});

test("auto-approval accepts the plan through the same intent", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { autoApprovePlan: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.complete(f.jobs.get(ticket.id)!.plannerId!, "# Plan");
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	expect(job).toMatchObject({ phase: "implementation", approvedRevision: 1 });
	expect(f.store.save.mock.calls.some(([, , intent]) => intent?.planApproved)).toBe(true);
});

test("one-shot implementation dispatch opens a fresh work row and never plans", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { workflowPreset: "one-shot" });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const intents = () => f.store.save.mock.calls.map(([, , intent]) => intent);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", state: "running" });
	expect(intents()).toContainEqual({ implementationAttempt: "starting" });
	expect(intents().some((intent) => intent?.planningAttempt)).toBe(false);
});

test("an invalid completion report continues the spinning attempt instead of opening another", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.finalAnswer.mockResolvedValueOnce("not a report");
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued" });
	// The report follow-up reuses the attempt that is already recorded; no second work row opens.
	await f.service.tick(actor);
	const intents = () => f.store.save.mock.calls.map(([, , intent]) => intent);
	expect(intents()).toContainEqual({ implementationAttempt: "starting" });
	expect(intents()).toContainEqual({ implementationAttempt: "continuing" });
	expect(intents().filter((intent) => intent?.implementationAttempt === "starting")).toHaveLength(1);
	// The follow-up completes normally and persists a verified candidate for the merge.
	f.complete(f.jobs.get(ticket.id)!.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "merge-queued" });
	expect(f.jobs.get(ticket.id)?.resultSha).toBe("b".repeat(40));
});

test("planner-subtasks dispatch names the assigned subtask as the index advances", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { workflowPreset: "planner-subtasks", autoApprovePlan: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.plan.mockResolvedValueOnce(subtaskPlan);
	f.complete(f.jobs.get(ticket.id)!.plannerId!);
	await f.service.tick(actor);
	await f.service.tick(actor);
	const intents = () => f.store.save.mock.calls.map(([, , intent]) => intent);
	expect(intents()).toContainEqual({ implementationAttempt: "starting", subtaskNumber: 1 });
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", state: "running" });
	const first = f.jobs.get(ticket.id)!;
	expect(first.implementerId).toBeDefined();
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"complete","summary":"First done"}');
	f.complete(first.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", subtaskIndex: 1 });
	await f.service.tick(actor);
	expect(intents()).toContainEqual({ implementationAttempt: "starting", subtaskNumber: 2 });
	const second = f.jobs.get(ticket.id)!;
	expect(second.implementerId).not.toBe(first.implementerId);
	expect(second.workspaceId).toBe(first.workspaceId);
	// The last subtask's complete report persists the verified candidate for the merge.
	f.complete(second.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "merge-queued", subtaskIndex: 1 });
});

test("accepted handoffs retire the attempt before the successor starts", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	for (const attempts of [1, 2]) {
		const current = f.jobs.get(ticket.id)!;
		f.complete(current.implementerId!);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", handoffAttempts: attempts });
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)!.implementerId).not.toBe(current.implementerId);
	}
	const intents = () => f.store.save.mock.calls.map(([, , intent]) => intent);
	// Each accepted handoff is recorded exactly once; the successor still opens a fresh work row.
	expect(
		intents()
			.filter((intent) => intent?.handedOff)
			.map((intent) => intent?.handoffNumber),
	).toEqual([1, 2]);
	expect(intents().filter((intent) => intent?.implementationAttempt === "starting")).toHaveLength(3);
	const third = f.jobs.get(ticket.id)!;
	f.complete(third.implementerId!);
	await f.service.tick(actor);
	// The report that exhausts the handoff limit follows the failure path and adds no handoff record.
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", completionFailure: "handoff-loop" });
	expect(intents().filter((intent) => intent?.handedOff)).toHaveLength(2);
});

test("an owner-driven Implementer swap records a handoff when it retires one", async () => {
	const f = namedFixture();
	const local = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: local.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const first = f.jobs.get(ticket.id)!;
	expect(first).toMatchObject({ phase: "implementation", state: "running" });
	// The attempt fails, then the owner swaps its Implementer; the swap retires the failed thread.
	f.jobs.set(ticket.id, { ...first, state: "failed" });
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: (await f.addAgent("Next")).id });
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", implementerId: undefined });
	const intents = () => f.store.save.mock.calls.map(([, , intent]) => intent);
	// The owner-driven reassignment records an unnumbered handoff.
	expect(
		intents()
			.filter((intent) => intent?.handedOff)
			.map((intent) => intent?.handoffNumber),
	).toEqual([undefined]);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)!.implementerId).not.toBe(first.implementerId);
	expect(intents().filter((intent) => intent?.handedOff)).toHaveLength(1);
});

test("queued settings select direct implementation and recovery never dispatches twice", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, acceptRecommendations: true, permissions: "ask" });
	await f.service.move(actor, ticket, { status: "todo" });
	expect(f.jobs.get(ticket.id)?.phase).toBe("implementation");
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	expect(job).toMatchObject({ phase: "implementation", state: "running" });
	expect(job.plannerId).toBeUndefined();
	expect(job.approvedRevision).toBeUndefined();
	expect(job.plan).toBeUndefined();
	expect(f.agents.dispatch.mock.calls[0]?.[2]).toContain("TASK-1 Add search");
	expect(f.agents.dispatch.mock.calls[0]?.[2]).toContain("Choose the recommended option");
	expect(f.agents.dispatch.mock.calls[0]?.[5]).toEqual({
		model: undefined,
		reasoningEffort: undefined,
		permissions: "ask",
	});
	await expect(f.service.settings(actor, ticket, {})).rejects.toThrow("ticket-conflict");
	await f.service.recover(actor);
	await f.service.tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(1);
	expect(f.jobs.get(ticket.id)?.phase).toBe("implementation");
});

test("skip planning never approves an existing planner and restart uses the current settings", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	await expect(f.service.settings(actor, ticket, { skipPlanning: true })).rejects.toThrow("ticket-conflict");
	f.complete(f.jobs.get(ticket.id)!.plannerId!, "Saved plan");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "planning", state: "idle" });
	expect(f.jobs.get(ticket.id)?.approvedRevision).toBeUndefined();
	await f.service.move(actor, ticket, { status: "backlog" });
	await f.service.recover(actor, ticket.id);
	await f.service.clearPlan(actor, ticket);
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", state: "running" });
	expect(f.jobs.get(ticket.id)?.plannerId).toBeUndefined();
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).not.toContain("approved plan");
});

test("recommendation guidance applies to assignments and automatic rebase", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, acceptRecommendations: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	await expect(
		f.service.settings(actor, ticket, { skipPlanning: false, acceptRecommendations: true }),
	).rejects.toThrow("ticket-conflict");
	const job = f.jobs.get(ticket.id)!;
	await f.service.message(actor, ticket, "Adjust scope", job.turnId);
	expect(f.agents.steer.mock.calls[0]?.[3]).toBe("Adjust scope");
	f.views.get(job.implementerId!)!.thread.status = "failed";
	f.pool.observe(job.implementerId!, "failed");
	await f.service.tick(actor);
	await f.service.message(actor, ticket, "Try again");
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toBe("Try again");
	f.merges.merge.mockResolvedValue({ status: "rebase" });
	f.complete(job.implementerId!);
	await f.service.tick(actor);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("Rebase this branch");
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("Choose the recommended option");
	f.merges.merge.mockResolvedValue({ status: "merged" });
	f.merges.candidate.mockResolvedValue("c".repeat(40));
	f.complete(job.implementerId!);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
});
const projectId = "123e4567-e89b-42d3-a456-426614174000";
test("steers an implementation once at the context threshold", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
	await f.service.tick(actor);
	await f.makeService().tick(actor);
	expect(f.agents.steer).toHaveBeenCalledOnce();
	const prompt = f.agents.steer.mock.lastCall?.[3];
	expect(prompt).toContain('{"status":"complete","summary":"…"}');
	expect(prompt).toContain('{"status":"handover","handover":"…"}');
	expect(prompt).not.toContain('"status":"incomplete"');
});

test.each([8000, 8001])("uses the pinned threshold at a turn peak of %i", async (peak) => {
	const f = namedFixture();
	const ticket = f.create();
	const implementer = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }]);
	await f.ready(ticket, implementer, implementer, true);
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	await f.providers.update(actor, f.implementer.id, { compactionThresholdTokens: 16000 });
	f.agents.contextSample.mockResolvedValue({ used: 7999, peak: 7999, max: 9500, crossed: true });
	await f.service.tick(actor);
	expect(f.agents.steer).not.toHaveBeenCalled();
	f.agents.contextSample.mockResolvedValue({ used: 7700, peak, max: 11000, crossed: false });
	await f.service.tick(actor);
	expect(f.agents.steer).toHaveBeenCalledWith(
		actor,
		job.implementerId,
		job.turnId,
		expect.stringContaining('{"status":"handover","handover":"…"}'),
	);
	f.agents.contextSample.mockResolvedValue({ used: 2000, peak, crossed: false });
	await f.makeService().tick(actor);
	expect(f.agents.steer).toHaveBeenCalledOnce();
});

test("rebase handoff preserves the merge attempt, assignment and worktree", async () => {
	const f = namedFixture();
	const ticket = f.create();
	const implementer = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }]);
	await f.ready(ticket, implementer, implementer, true);
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.complete(id);
	await f.service.tick(actor);
	f.merges.merge.mockResolvedValueOnce({ status: "rebase" });
	await f.service.tick(actor);
	await f.service.tick(actor);
	const rebase = f.jobs.get(ticket.id)!;
	const prompt = f.agents.dispatch.mock.lastCall![2];
	expect(prompt).toContain('{"status":"handover","handover":"…"}');
	await f.service.message(actor, ticket, "  Keep the new API  ", rebase.turnId);
	expect(f.agents.steer).toHaveBeenLastCalledWith(actor, id, rebase.turnId, "Keep the new API");
	f.agents.contextSample.mockResolvedValue({ used: 8000, peak: 8000, crossed: false });
	await f.service.tick(actor);
	expect(f.agents.steer).toHaveBeenCalledTimes(2);
	f.merges.candidate.mockResolvedValue("c".repeat(40));
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"handoff","handover":"Verify the rebase"}');
	f.complete(id);
	await f.service.tick(actor);
	await f.makeService().tick(actor);
	const successor = f.jobs.get(ticket.id)!;
	expect(successor.implementerId).not.toBe(id);
	expect(successor).toMatchObject({
		phase: "rebase",
		workspaceId: rebase.workspaceId,
		resultSha: rebase.resultSha,
		mergeAttempts: rebase.mergeAttempts,
		implementationProviderSnapshot: rebase.implementationProviderSnapshot,
	});
	expect(f.agents.dispatch.mock.lastCall![2]).toContain(
		"Rebase this branch onto the latest local main and resolve any conflicts.\n\nHandover:\nVerify the rebase",
	);
	f.complete(successor.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("merge-queued");
});
test("an ambiguous checkpoint steer is reconciled without replay", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
	f.agents.steer.mockRejectedValueOnce(new Error("lost response"));
	await f.service.tick(actor);
	await f.makeService().tick(actor);
	expect(f.agents.steer).toHaveBeenCalledOnce();
	expect(f.agents.resume).toHaveBeenCalledOnce();
});
test.each(["one-shot", "planner-implementer", "planner-subtasks"] as const)(
	"%s research-only handoff starts a fresh thread",
	async (workflowPreset) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.settings(actor, ticket, { workflowPreset });
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		if (workflowPreset !== "one-shot") {
			f.complete(f.jobs.get(ticket.id)!.plannerId!, "Plan wide title");
			if (workflowPreset === "planner-implementer")
				f.agents.plan.mockResolvedValueOnce(
					"# Approved plan\n\n## Goals\nGoal\n## Scope\nScope\n## Decisions\nDecision\n## Acceptance criteria\nCriteria\n## Tests\nTests",
				);
			await f.service.tick(actor);
			await f.service.approve(actor, ticket, 1);
			await f.service.tick(actor);
		}
		const first = f.jobs.get(ticket.id)!;
		const id = first.implementerId!;
		const prompt = f.agents.dispatch.mock.lastCall![2];
		expect(prompt).toContain('{"status":"handover","handover":"…"}');
		const notes = "Finish tests ".repeat(700);
		f.agents.finalAnswer.mockResolvedValue(JSON.stringify({ status: "handoff", handover: notes }));
		f.complete(id);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)?.context?.handover).toBe(notes.slice(0, 8000).trimEnd());
		f.jobs.get(ticket.id)!.context!.handover = notes;
		if (workflowPreset === "planner-subtasks") f.jobs.get(ticket.id)!.context!.prompt = first.plan!.text;
		await f.makeService().tick(actor);
		expect(f.jobs.get(ticket.id)!.implementerId).not.toBe(id);
		expect(f.jobs.get(ticket.id)!.workspaceId).toBe(first.workspaceId);
		expect(f.agents.dispatch.mock.lastCall![2]).toContain(prompt.split("\n\nEnd your final answer")[0]);
		expect(f.agents.dispatch.mock.lastCall![2]).toContain(`Handover:\n${notes.slice(0, 8000).trimEnd()}\n\n`);
		expect(f.agents.dispatch.mock.lastCall![2]).not.toContain(notes);
		if (workflowPreset === "planner-subtasks") {
			expect(f.agents.dispatch.mock.lastCall![2]).toContain("# Plan wide title");
			expect(f.agents.dispatch.mock.lastCall![2]).not.toContain("## Ordered subtasks");
		}
		expect(f.merges.candidate).not.toHaveBeenCalled();
		expect(f.merges.merge).not.toHaveBeenCalled();
	},
);

test("a complete report permits the existing merge path", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"complete"}');
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("merge-queued");
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
});
test("prose queues one same-thread verdict and incomplete blocks merge until owner guidance", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	const id = job.implementerId!;
	f.agents.contextSample.mockResolvedValue(undefined);
	f.agents.finalAnswer.mockResolvedValueOnce("TASK-78 is **not complete**");
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", reportRetrySourceTurnId: job.turnId });
	expect(ticket.status).toBe("in-progress");
	expect(f.merges.candidate).not.toHaveBeenCalled();
	await f.makeService().tick(actor);
	expect(f.agents.dispatch.mock.lastCall?.[1]).toBe(id);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Do not edit files or commit");
	await f.makeService().tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Finish tests"}');
	f.complete(id);
	await f.service.tick(actor);
	for (let attempt = 1; attempt <= 3; attempt++) {
		expect(f.jobs.get(ticket.id)).toMatchObject({
			state: "queued",
			incompleteRetry: { threadId: id, attempts: attempt - 1 },
		});
		await f.makeService().tick(actor);
		expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("You’ve made a start");
		f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Finish tests"}');
		f.complete(id);
		await f.service.tick(actor);
	}
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", completionFailure: "incomplete" });
	await expect(f.service.queueMerge(actor, ticket)).rejects.toThrow("ticket-conflict");
	await f.service.message(actor, ticket, "  Finish the tests  ");
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.lastCall?.[1]).toBe(id);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toBe("Finish the tests");
	expect(f.jobs.get(ticket.id)?.incompleteRetry?.attempts).toBe(3);
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Still testing"}');
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", completionFailure: "incomplete" });
	await f.service.message(actor, ticket, "  Finish the tests  ");
	await f.service.tick(actor);
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
});
test("an incomplete rebase cannot merge an earlier verified candidate", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.complete(id);
	await f.service.tick(actor);
	f.merges.merge.mockResolvedValueOnce({ status: "rebase" });
	await f.service.tick(actor);
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Resolve conflicts"}');
	f.complete(id);
	await f.service.tick(actor);
	for (let attempt = 0; attempt < 3; attempt++) {
		await f.makeService().tick(actor);
		f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Resolve conflicts"}');
		f.complete(id);
		await f.service.tick(actor);
	}
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "rebase", state: "failed", completionFailure: "incomplete" });
	await expect(f.service.queueMerge(actor, ticket)).rejects.toThrow("ticket-conflict");
	expect(f.merges.merge).toHaveBeenCalledTimes(1);
	await f.service.message(actor, ticket, "  Resolve conflicts and verify  ");
	await f.makeService().tick(actor);
	expect(f.agents.dispatch.mock.lastCall?.slice(0, 3)).toEqual([actor, id, "Resolve conflicts and verify"]);
	f.merges.candidate.mockResolvedValue("c".repeat(40));
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("merge-queued");
});
test("continuations retain budget through capacity rejection and ambiguous dispatch recovery", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Finish"}');
	f.complete(id);
	await f.service.tick(actor);
	const source = f.jobs.get(ticket.id)!.turnId!;
	f.agents.dispatch.mockRejectedValueOnce(new AgentError("agent-capacity"));
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "queued",
		turnId: source,
		incompleteRetry: { attempts: 0, pendingSourceTurnId: source },
	});
	await f.makeService().tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "running", incompleteRetry: { attempts: 1 } });
	const dispatchCount = f.agents.dispatch.mock.calls.length;
	const running = f.jobs.get(ticket.id)!;
	f.jobs.set(ticket.id, { ...running, state: "dispatching", turnId: undefined });
	await f.makeService().recover(actor);
	await f.makeService().tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(dispatchCount);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "running", incompleteRetry: { attempts: 1 } });
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("merge-queued");
});

test("stale continuation source is reconciled without sending another turn", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Finish"}');
	f.complete(id);
	await f.service.tick(actor);
	f.views.get(id)!.thread.turnId = "unexpected-turn";
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("uncertain");
	expect(f.agents.dispatch).toHaveBeenCalledTimes(1);
});

test("startup restarts an execution interrupted by a Forge restart", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	expect(job).toMatchObject({ state: "running" });
	const id = job.implementerId!;
	f.views.get(id)!.thread.status = "interrupted";
	f.jobs.set(ticket.id, { ...job, turnId: undefined });
	await f.service.recover(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "queued",
		turnId: undefined,
		previousTurnId: undefined,
		message: undefined,
		workspaceId: job.workspaceId,
		implementerId: id,
	});
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "running", turnId: "turn-2" });
	expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[1]).toBe(id);
});

test("explicit reconcile requests workspace recovery and surfaces errors while leaving execution uncertain", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	const id = job.plannerId!;
	f.jobs.set(ticket.id, { ...job, state: "uncertain" });
	f.views.get(id)!.thread.status = "uncertain";
	f.agents.resume.mockRejectedValueOnce(new WorkspaceError("workspace-unavailable"));
	await expect(f.service.recover(actor, ticket.id)).rejects.toThrow("workspace-unavailable");
	expect(f.agents.resume).toHaveBeenLastCalledWith(actor, id, { retry: true });
	expect(f.jobs.get(ticket.id)?.state).toBe("uncertain");

	f.views.get(id)!.thread.status = "running";
	await f.service.recover(actor, ticket.id);
	expect(f.jobs.get(ticket.id)?.state).toBe("running");
	expect(f.agents.dispatch).toHaveBeenCalledOnce();
});

test.each(["unsent", "ambiguous", "active"] as const)(
	"reconciliation handles a retry with a previously completed turn and %s dispatch",
	async (outcome) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		const running = f.jobs.get(ticket.id)!;
		const id = running.plannerId!;
		const plan = { revision: 1, text: "Keep this plan" };
		f.complete(id);
		f.jobs.set(ticket.id, {
			...running,
			state: "uncertain",
			plan,
			previousTurnId: running.turnId,
			turnId: undefined,
			dispatchUnsent: outcome === "unsent" ? true : undefined,
			message: "Do not replay",
		});
		if (outcome === "active") {
			f.agents.resume.mockImplementationOnce(async () => {
				const view = f.views.get(id)!;
				view.thread = { ...view.thread, status: "running", turnId: "new-turn" };
				return structuredClone(view);
			});
		}
		f.agents.plan.mockClear();
		if (outcome === "ambiguous")
			await expect(f.service.recover(actor, ticket.id)).rejects.toThrow("ticket-unavailable");
		else await f.service.recover(actor, ticket.id);
		await f.service.tick(actor);
		expect(f.agents.dispatch).toHaveBeenCalledOnce();
		expect(f.agents.plan).not.toHaveBeenCalled();
		expect(f.jobs.get(ticket.id)).toMatchObject({ plan, workspaceId: running.workspaceId, plannerId: id });
		if (outcome === "unsent") {
			expect(f.jobs.get(ticket.id)).toMatchObject({
				state: "failed",
				executionError: expect.stringContaining("before sending"),
			});
			await f.service.message(actor, ticket, "Fresh follow-up");
			await f.service.tick(actor);
			expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
			expect(f.agents.dispatch.mock.calls[1]?.slice(1, 3)).toEqual([
				id,
				expect.stringContaining("Fresh follow-up"),
			]);
		} else {
			await expect(f.service.message(actor, ticket, "Duplicate")).rejects.toThrow("ticket-conflict");
			expect(f.jobs.get(ticket.id)).toMatchObject(
				outcome === "active"
					? { state: "running", turnId: "new-turn" }
					: { state: "uncertain", executionError: expect.stringContaining("could not verify") },
			);
		}
	},
);

test("startup restarts an interrupted planning execution and an explicit reconcile still fails it", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	expect(job).toMatchObject({ phase: "planning", state: "running" });
	const id = job.plannerId!;
	f.views.get(id)!.thread.status = "failed";
	f.jobs.set(ticket.id, { ...job, turnId: undefined });
	await f.service.recover(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", plannerId: id });
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "running", turnId: "turn-2" });
	expect(f.agents.dispatch).toHaveBeenCalledTimes(2);

	const other = f.create("TASK-2");
	await f.service.move(actor, other, { status: "todo" });
	await f.service.tick(actor);
	const planner = f.jobs.get(other.id)!.plannerId!;
	f.views.get(planner)!.thread.status = "interrupted";
	f.jobs.set(other.id, { ...f.jobs.get(other.id)!, state: "uncertain", turnId: undefined });
	await f.service.recover(actor, other.id);
	expect(f.jobs.get(other.id)?.state).toBe("failed");
	expect(f.agents.dispatch).toHaveBeenCalledTimes(3);
});

test.each(["interrupted", "failed"] as const)(
	"startup leaves a recorded %s execution awaiting owner action",
	async (status) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.settings(actor, ticket, { skipPlanning: true });
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		const id = f.jobs.get(ticket.id)!.implementerId!;
		f.views.get(id)!.thread.status = status;
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)?.state).toBe("failed");

		const restarted = f.makeService();
		await restarted.recover(actor);
		await restarted.tick(actor);
		expect(f.jobs.get(ticket.id)?.state).toBe("failed");
		expect(f.agents.dispatch).toHaveBeenCalledOnce();
	},
);

test("a settled turn recovered from dispatch intent can queue its incomplete continuation", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	const id = job.implementerId!;
	f.jobs.set(ticket.id, { ...job, state: "dispatching", turnId: undefined });
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Finish"}');
	f.complete(id);
	await f.makeService().recover(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", turnId: job.turnId });
	await f.makeService().tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "running", incompleteRetry: { attempts: 1 } });
});

test("retry count survives completion and rebase, and a successor chat gets a fresh budget", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Finish"}');
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	f.complete(id);
	await f.service.tick(actor);
	f.merges.merge.mockResolvedValueOnce({ status: "rebase" });
	await f.service.tick(actor);
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Rebase"}');
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.incompleteRetry).toMatchObject({ threadId: id, attempts: 1 });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"handoff","handover":"Continue rebase"}');
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	const successor = f.jobs.get(ticket.id)!.implementerId!;
	expect(successor).not.toBe(id);
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Continue"}');
	f.complete(successor);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.incompleteRetry).toMatchObject({ threadId: successor, attempts: 0 });
});

test("a clarification cannot accept an earlier turn's final answer", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	const id = job.implementerId!;
	f.agents.finalAnswer.mockResolvedValueOnce("not complete");
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	f.views.get(id)!.thread.turnId = job.turnId;
	f.complete(id);
	await f.makeService().tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("uncertain");
	expect(f.agents.finalAnswer).toHaveBeenCalledTimes(1);
	expect(f.merges.merge).not.toHaveBeenCalled();
});
test.each(["{bad", JSON.stringify({ status: "incomplete", remaining: "tests" })])(
	"rejects invalid checkpoint reports",
	async (answer) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.settings(actor, ticket, { skipPlanning: true });
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		const id = f.jobs.get(ticket.id)!.implementerId!;
		f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
		await f.service.tick(actor);
		f.agents.finalAnswer.mockResolvedValueOnce(undefined);
		f.complete(id);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", invalidReportCount: 1 });
		// Legacy checkpoint records lacked the invalid-report counter.
		delete f.jobs.get(ticket.id)!.invalidReportCount;
		f.agents.finalAnswer.mockResolvedValue(answer);
		f.complete(id);
		await f.service.tick(actor);
		f.complete(id);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", invalidReportCount: 2 });
		f.complete(id);
		await f.service.tick(actor);
		f.complete(id);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", completionFailure: "invalid-report" });
		await f.makeService().tick(actor);
		expect(f.agents.dispatch).toHaveBeenCalledTimes(3);
		expect(f.merges.merge).not.toHaveBeenCalled();
		await f.service.message(actor, ticket, "Please continue");
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)!.implementerId).toBe(id);
		expect(f.agents.dispatch.mock.lastCall![2]).toContain("Please continue");
	},
);
test("consecutive invalid reports become same-thread corrections until the provider limit", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner");
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, {
		plannerAgentId: planner.id,
		implementerAgentId: agent.id,
		workflowPreset: "planner-subtasks",
		autoApprovePlan: true,
	});
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.plan.mockResolvedValueOnce(subtaskPlan);
	f.complete(f.jobs.get(ticket.id)!.plannerId!);
	await f.service.tick(actor);
	await f.service.tick(actor);
	const first = f.jobs.get(ticket.id)!;
	const id = first.implementerId!;
	expect(first).toMatchObject({ phase: "implementation", state: "running" });
	f.agents.finalAnswer.mockResolvedValue('{"status":"incomplete"}');
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", invalidReportCount: 1 });
	expect(f.jobs.get(ticket.id)?.reportDiagnostics).toEqual(["The remaining field is required for this outcome."]);
	expect(f.jobs.get(ticket.id)?.reportRetrySourceTurnId).toBe(first.turnId);
	// A restart keeps the queued correction's count and diagnostics.
	await f.makeService().tick(actor);
	const correction = f.agents.dispatch.mock.lastCall![2];
	expect(correction).toContain("Correct only the report and resubmit your verdict on this thread.");
	expect(correction).toContain("- The remaining field is required for this outcome.\n");
	expect(correction).toContain(
		"Put the JSON object on the final line of your response, without Markdown fences or text after it.",
	);
	expect(correction).toContain("summary is required");
	expect(f.jobs.get(ticket.id)?.subtaskIndex).toBeUndefined();
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":" "}');
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", invalidReportCount: 2 });
	expect(f.jobs.get(ticket.id)?.reportDiagnostics).toEqual(["The handover field must be nonblank text."]);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.lastCall![2]).toContain("- The handover field must be nonblank text.\n");
	expect(f.agents.dispatch.mock.lastCall![2]).toContain(
		"Put the JSON object on the final line of your response, without Markdown fences or text after it.",
	);
	expect(f.agents.dispatch.mock.lastCall![1]).toBe(id);
	// A valid correction resumes the existing outcome path and resets the count.
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"complete","summary":"First done"}');
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", subtaskIndex: 1 });
	expect(f.jobs.get(ticket.id)?.invalidReportCount).toBeUndefined();
	expect(f.jobs.get(ticket.id)?.reportDiagnostics).toBeUndefined();
	expect(f.jobs.get(ticket.id)?.reportRetrySourceTurnId).toBeUndefined();
	expect(f.merges.merge).not.toHaveBeenCalled();
});

test("a provider limit of 1 fails the first invalid report without a correction", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 1 });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.finalAnswer.mockResolvedValue("not complete");
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", completionFailure: "invalid-report" });
	await f.service.tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(1);
	expect(f.merges.merge).not.toHaveBeenCalled();
	expect(f.jobs.get(ticket.id)?.subtaskIndex).toBeUndefined();
	// The failure stays available for owner guidance, which resumes the same thread.
	await f.service.message(actor, ticket, "Resubmit a valid report");
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"complete"}');
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)!.implementerId).toBe(id);
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "merge-queued" });
	await f.service.tick(actor);
	expect(f.tickets.get(ticket.id)?.status).toBe("done");
});

test("Unlimited removes the invalid-report count cap", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: null });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.finalAnswer.mockResolvedValue("not complete");
	for (const count of [1, 2, 3, 4, 5]) {
		f.complete(id);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", invalidReportCount: count });
		await f.service.tick(actor);
	}
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"complete"}');
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.invalidReportCount).toBeUndefined();
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "merge-queued" });
	await f.service.tick(actor);
	expect(f.tickets.get(ticket.id)?.status).toBe("done");
});

test("a provider edit applies to the next invalid report without resetting the count", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 5 });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.finalAnswer.mockResolvedValue("not complete");
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", invalidReportCount: 1 });
	await f.service.tick(actor);
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", invalidReportCount: 2 });
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 2 });
	await f.service.tick(actor);
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", completionFailure: "invalid-report" });
	expect(f.merges.merge).not.toHaveBeenCalled();
});

test("a correction cannot accept an earlier turn's final answer", async () => {
	const f = namedFixture();
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.finalAnswer.mockResolvedValueOnce("not complete");
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", invalidReportCount: 1 });
	await f.service.tick(actor);
	const dispatches = f.agents.dispatch.mock.calls.length;
	f.views.get(id)!.thread.turnId = "turn-1";
	f.complete(id);
	await f.makeService().tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("uncertain");
	expect(f.agents.finalAnswer).toHaveBeenCalledTimes(1);
	expect(f.agents.dispatch.mock.calls.length).toBe(dispatches);
	expect(f.merges.merge).not.toHaveBeenCalled();
});

test("insufficient context waits for settlement before allowing a retry", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.contextSample.mockResolvedValue({ used: 127000, peak: 127000, max: 128000, crossed: true });
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("running");
	expect(f.agents.steer).toHaveBeenCalledOnce();
	await expect(f.service.message(actor, ticket, "Retry")).rejects.toThrow("ticket-conflict");
	f.agents.finalAnswer.mockResolvedValueOnce(undefined);
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", contextFailure: "headroom" });
	await f.service.message(actor, ticket, "  Recover by verifying the committed changes  ");
	await f.makeService().tick(actor);
	expect(f.jobs.get(ticket.id)?.implementerId).not.toBe(id);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toBe(
		`Implement TASK-1 Add search and commit the changes on this worktree branch.\n\nFind files\n\nThe previous run may have left partial work in this worktree. Inspect the current changes and commits before continuing.\n\nRecovery instruction:\nRecover by verifying the committed changes\n\n${ticketCompletionInstructions()}`,
	);
});

test("a diagnostic retry after a legacy checkpoint failure keeps the approved plan and can report incomplete", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { workflowPreset: "planner-implementer" });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const plan =
		"## Goals\nGoal\n## Scope\nScope\n## Decisions\nDecision\n## Acceptance criteria\nCriteria\n## Tests\nRun integration tests";
	f.agents.plan.mockResolvedValueOnce(plan);
	f.complete(f.jobs.get(ticket.id)!.plannerId!, "Plan");
	await f.service.tick(actor);
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	const initial = f.jobs.get(ticket.id)!;
	const assignment = initial.context!.prompt!;
	f.complete(initial.implementerId!);
	f.jobs.set(ticket.id, { ...initial, state: "failed", contextFailure: "no-progress" });

	await f.service.message(actor, ticket, "  Report the current checkpoint without changing files  ");
	const service = f.makeService();
	await service.tick(actor);
	const retry = f.jobs.get(ticket.id)!;
	expect(retry.implementerId).not.toBe(initial.implementerId);
	expect(retry.context?.prompt).toBe(assignment);
	const retryPrompt = f.agents.dispatch.mock.lastCall?.[2];
	expect(retryPrompt).toMatch(/^Implement the approved plan[\s\S]*Run integration tests/);
	expect(retryPrompt).toContain("Recovery instruction:\nReport the current checkpoint without changing files");
	expect(retryPrompt).toContain(
		"Assess the full assignment even when the latest request is a diagnostic or recovery instruction.",
	);

	f.agents.finalAnswer.mockResolvedValueOnce("Checkpoint is unchanged");
	f.complete(retry.implementerId!);
	await service.tick(actor);
	await service.tick(actor);
	expect(f.jobs.get(ticket.id)?.context?.stage).toBe("work");
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain('{"status":"incomplete","remaining":"…"');
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Run integration tests"}');
	f.complete(retry.implementerId!);
	await service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", incompleteRetry: { attempts: 0 } });
	expect(f.tickets.get(ticket.id)?.status).toBe("in-progress");
	expect(f.merges.merge).not.toHaveBeenCalled();
	await service.tick(actor);
	expect(f.jobs.get(ticket.id)?.implementerId).toBe(retry.implementerId);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("You’ve made a start");
});

test.each(["ordinary", "emergency"] as const)(
	"three consecutive %s handoffs fail the ticket and owner guidance restarts the count",
	async (mode) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.settings(actor, ticket, { skipPlanning: true });
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		if (mode === "emergency") {
			f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
			await f.service.tick(actor);
			expect(f.agents.steer).toHaveBeenCalledOnce();
		}
		f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
		const fail = async (attempts: number) => {
			for (const count of [1, 2, 3]) {
				const current = f.jobs.get(ticket.id)!;
				f.complete(current.implementerId!);
				await f.service.tick(actor);
				expect(f.jobs.get(ticket.id)).toMatchObject({ handoffAttempts: count });
				if (count < 3) {
					await f.service.tick(actor);
					expect(f.jobs.get(ticket.id)!.implementerId).not.toBe(current.implementerId);
					expect(f.jobs.get(ticket.id)!.workspaceId).toBe(current.workspaceId);
				}
			}
			expect(f.jobs.get(ticket.id)).toMatchObject({
				state: "failed",
				completionFailure: "handoff-loop",
				handoffAttempts: 3,
			});
			expect((await f.service.boardSummary(actor)).get(ticket.id)).toEqual({ needsAttention: true });
			expect(f.agents.dispatch).toHaveBeenCalledTimes(attempts);
		};
		await fail(3);
		await f.service.tick(actor);
		expect(f.agents.dispatch).toHaveBeenCalledTimes(3);
		const failed = f.jobs.get(ticket.id)!;
		await f.service.message(actor, ticket, "  Finish the work here  ");
		await f.service.tick(actor);
		const resumed = f.jobs.get(ticket.id)!;
		expect(resumed).toMatchObject({ state: "running", handoffAttempts: undefined });
		expect(resumed.implementerId).not.toBe(failed.implementerId);
		expect(resumed.workspaceId).toBe(failed.workspaceId);
		expect(f.agents.dispatch).toHaveBeenCalledTimes(4);
		expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Handover:\nKeep investigating");
		await fail(6);
		// Each round records Handoff 1 and Handoff 2; the counter reset restarts the labels.
		expect(
			f.store.save.mock.calls
				.map(([, , intent]) => intent?.handoffNumber)
				.filter((handoffNumber) => handoffNumber !== undefined),
		).toEqual([1, 2, 1, 2]);
		expect(f.merges.candidate).not.toHaveBeenCalled();
		expect(f.merges.merge).not.toHaveBeenCalled();
	},
);

test("a complete report after two handoffs progresses and restarts the count", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	for (const attempts of [1, 2]) {
		const current = f.jobs.get(ticket.id)!;
		f.complete(current.implementerId!);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", handoffAttempts: attempts });
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)!.implementerId).not.toBe(current.implementerId);
	}
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"complete","summary":"Finished the assignment"}');
	f.merges.merge.mockResolvedValue({ status: "merged" });
	const current = f.jobs.get(ticket.id)!;
	f.complete(current.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "merge-queued", handoffAttempts: undefined });
	expect(f.agents.dispatch).toHaveBeenCalledTimes(3);
	expect(f.merges.merge).not.toHaveBeenCalled();
	await f.service.tick(actor);
	expect(f.tickets.get(ticket.id)?.status).toBe("done");
});

test("an OpenAI provider stops at 3 consecutive handoffs and an Ollama provider at its saved limit of 5", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 5 });
	const openaiAgent = await f.addAgent("OpenAI implementer");
	const localAgent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const openaiTicket = f.create("TASK-1");
	await f.service.settings(actor, openaiTicket, { skipPlanning: true, implementerAgentId: openaiAgent.id });
	const localTicket = f.create("TASK-2");
	await f.service.settings(actor, localTicket, { skipPlanning: true, implementerAgentId: localAgent.id });
	await f.service.move(actor, openaiTicket, { status: "todo" });
	await f.service.move(actor, localTicket, { status: "todo" });
	await f.service.tick(actor);
	expect(f.jobs.get(openaiTicket.id)?.implementationProviderSnapshot?.providerId).toBe(f.planner.id);
	expect(f.jobs.get(localTicket.id)?.implementationProviderSnapshot?.providerId).toBe(f.implementer.id);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	const failAt = async (id: string, limit: number, providerId: string) => {
		for (const attempts of Array.from({ length: limit }, (_, index) => index + 1)) {
			const current = f.jobs.get(id)!;
			f.complete(current.implementerId!);
			await f.service.tick(actor);
			expect(f.jobs.get(id)).toMatchObject({ handoffAttempts: attempts });
			if (attempts < limit) {
				await f.service.tick(actor);
				expect(f.jobs.get(id)!.implementerId).not.toBe(current.implementerId);
				expect(f.jobs.get(id)!.workspaceId).toBe(current.workspaceId);
				expect(f.jobs.get(id)!.implementationProviderSnapshot?.providerId).toBe(providerId);
			}
		}
		expect(f.jobs.get(id)).toMatchObject({
			state: "failed",
			completionFailure: "handoff-loop",
			handoffAttempts: limit,
		});
	};
	await failAt(openaiTicket.id, 3, f.planner.id);
	await failAt(localTicket.id, 5, f.implementer.id);
});

test("two Ollama providers of the same kind enforce independent handoff limits", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 1 });
	const second = await f.providers.create(actor, {
		name: "Local second",
		kind: "ollama",
		endpoint: "http://second/v1",
		maxHandoffs: 2,
	});
	expect(second.maxHandoffs).toBe(2);
	const firstAgent = await f.addAgent("First Ollama implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const secondAgent = await f.addAgent("Second Ollama implementer", [{ providerId: second.id, model: "local" }]);
	const firstTicket = f.create("TASK-1");
	await f.service.settings(actor, firstTicket, { skipPlanning: true, implementerAgentId: firstAgent.id });
	const secondTicket = f.create("TASK-2");
	await f.service.settings(actor, secondTicket, { skipPlanning: true, implementerAgentId: secondAgent.id });
	await f.service.move(actor, firstTicket, { status: "todo" });
	await f.service.move(actor, secondTicket, { status: "todo" });
	await f.service.tick(actor);
	expect(f.jobs.get(firstTicket.id)?.implementationProviderSnapshot?.providerId).toBe(f.implementer.id);
	expect(f.jobs.get(secondTicket.id)?.implementationProviderSnapshot?.providerId).toBe(second.id);
	f.agents.finalAnswer
		.mockResolvedValueOnce('{"status":"handoff","handover":"First stops here"}')
		.mockResolvedValueOnce('{"status":"handoff","handover":"Second continues"}')
		.mockResolvedValue('{"status":"handoff","handover":"Second stops here"}');
	f.complete(f.jobs.get(firstTicket.id)!.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(firstTicket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 1,
	});
	expect(f.jobs.get(firstTicket.id)?.context?.handover).toBe("First stops here");
	const dispatchesAfterFirstFailure = f.agents.dispatch.mock.calls.length;
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.length).toBe(dispatchesAfterFirstFailure);
	const running = f.jobs.get(secondTicket.id)!;
	expect(running.implementerId).toBeDefined();
	f.complete(running.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(secondTicket.id)).toMatchObject({ state: "queued", handoffAttempts: 1 });
	await f.service.tick(actor);
	const successor = f.jobs.get(secondTicket.id)!;
	expect(successor.implementerId).not.toBe(running.implementerId);
	expect(successor.workspaceId).toBe(running.workspaceId);
	expect(successor.implementationProviderSnapshot?.providerId).toBe(second.id);
	f.complete(successor.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(secondTicket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 2,
	});
	expect(f.jobs.get(secondTicket.id)?.context?.handover).toBe("Second stops here");
	const dispatchesAfterSecondFailure = f.agents.dispatch.mock.calls.length;
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.length).toBe(dispatchesAfterSecondFailure);
});

test("a provider limit of 1 fails the first handoff and owner guidance resumes it with the handover", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 1 });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	const first = f.jobs.get(ticket.id)!;
	f.complete(first.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 1,
	});
	await f.service.tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(1);
	expect(await f.service.get(actor, ticket.id)).toMatchObject({ handoffFailureLimit: 1 });
	await f.service.message(actor, ticket, "Finish the work here");
	expect(await f.service.get(actor, ticket.id)).not.toHaveProperty("handoffFailureLimit");
	await f.service.tick(actor);
	const resumed = f.jobs.get(ticket.id)!;
	expect(resumed).toMatchObject({ state: "running", handoffAttempts: undefined });
	expect(resumed.implementerId).not.toBe(first.implementerId);
	expect(resumed.workspaceId).toBe(first.workspaceId);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Handover:\nKeep investigating");
});

test("a handoff-loop failure captures the configured limit and owner guidance clears it", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 4 });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	for (const attempts of [1, 2, 3]) {
		const current = f.jobs.get(ticket.id)!;
		f.complete(current.implementerId!);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ handoffAttempts: attempts });
		expect(await f.service.get(actor, ticket.id)).not.toHaveProperty("handoffFailureLimit");
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)!.implementerId).not.toBe(current.implementerId);
	}
	f.complete(f.jobs.get(ticket.id)!.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 4,
	});
	expect(await f.service.get(actor, ticket.id)).toMatchObject({
		completionFailure: "handoff-loop",
		handoffFailureLimit: 4,
	});
	expect(await f.service.get(actor, ticket.id)).not.toHaveProperty("handoffAttempts");
	// A later provider edit cannot rewrite the limit the failure already captured.
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 10 });
	expect(await f.service.get(actor, ticket.id)).toMatchObject({ handoffFailureLimit: 4 });
	await f.service.message(actor, ticket, "Finish the work here");
	expect(await f.service.get(actor, ticket.id)).not.toHaveProperty("handoffFailureLimit");
	expect(f.jobs.get(ticket.id)?.handoffFailureLimit).toBeUndefined();
});

test("a limit lowered below the accumulated count records the limit the workflow applied", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 4 });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	for (const attempts of [1, 2]) {
		const current = f.jobs.get(ticket.id)!;
		f.complete(current.implementerId!);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ handoffAttempts: attempts });
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)!.implementerId).not.toBe(current.implementerId);
	}
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 1 });
	f.complete(f.jobs.get(ticket.id)!.implementerId!);
	await f.service.tick(actor);
	// The attempt count can pass the lowered limit while the alert keeps the applied numeral.
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 3,
	});
	expect(await f.service.get(actor, ticket.id)).toMatchObject({ handoffFailureLimit: 1 });
});

test("an Unlimited provider keeps queueing successors past ten handoff reports", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: null });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	for (const attempts of Array.from({ length: 11 }, (_, index) => index + 1)) {
		const current = f.jobs.get(ticket.id)!;
		expect(current.implementerId).toBeDefined();
		f.complete(current.implementerId!);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ handoffAttempts: attempts });
		expect(["queued", "running"]).toContain(f.jobs.get(ticket.id)!.state);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)!.implementerId).not.toBe(current.implementerId);
	}
	expect(f.jobs.get(ticket.id)).toMatchObject({ handoffAttempts: 11 });
	expect(f.jobs.get(ticket.id)!.state).not.toBe("failed");
	expect(await f.service.get(actor, ticket.id)).not.toHaveProperty("handoffFailureLimit");
	// Recorded labels can pass ten when the provider's count is Unlimited.
	expect(
		f.store.save.mock.calls
			.map(([, , intent]) => intent?.handoffNumber)
			.filter((handoffNumber) => handoffNumber !== undefined),
	).toEqual(Array.from({ length: 11 }, (_, index) => index + 1));
});

test("a saved limit edit applies to the next report without resetting the count", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 5 });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	let current = f.jobs.get(ticket.id)!;
	f.complete(current.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", handoffAttempts: 1 });
	await f.service.tick(actor);
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 2 });
	current = f.jobs.get(ticket.id)!;
	f.complete(current.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 2,
	});
	expect(f.jobs.get(ticket.id)?.handoffAttempts).not.toBe(1);
});

test("a retired provider retains its saved limit for phases already pinned to it", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 2 });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	let current = f.jobs.get(ticket.id)!;
	f.complete(current.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", handoffAttempts: 1 });
	await f.service.tick(actor);
	await f.providers.remove(actor, f.implementer.id);
	current = f.jobs.get(ticket.id)!;
	f.complete(current.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 2,
	});
});

test("a pinned provider missing from the store falls back to the shared default", async () => {
	const f = namedFixture();
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	const snapshot = job.implementationProviderSnapshot!;
	f.jobs.set(ticket.id, {
		...job,
		implementationProviderSnapshot: {
			...snapshot,
			providerId: "123e4567-e89b-42d3-a456-426614174fff",
		},
	});
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	for (const attempts of [1, 2, 3]) {
		const current = f.jobs.get(ticket.id)!;
		f.complete(current.implementerId!);
		await f.service.tick(actor);
		if (attempts < 3) {
			expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", handoffAttempts: attempts });
			await f.service.tick(actor);
		}
	}
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 3,
	});
});

test("ordinary and emergency handoff reports share one provider limit", async () => {
	const f = namedFixture();
	await f.providers.update(actor, f.implementer.id, { maxHandoffs: 2 });
	const agent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValue('{"status":"handoff","handover":"Keep investigating"}');
	let current = f.jobs.get(ticket.id)!;
	f.complete(current.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", handoffAttempts: 1 });
	await f.service.tick(actor);
	f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
	await f.service.tick(actor);
	expect(f.agents.steer).toHaveBeenCalledOnce();
	current = f.jobs.get(ticket.id)!;
	f.complete(current.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "failed",
		completionFailure: "handoff-loop",
		handoffAttempts: 2,
	});
});

test("a threshold first observed after work settles uses the normal completion verdict", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.agents.contextSample.mockResolvedValue({ used: 127000, peak: 127000, max: 128000, crossed: true });
	f.complete(f.jobs.get(ticket.id)!.implementerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("merge-queued");
	expect(f.agents.steer).not.toHaveBeenCalled();
	expect(f.agents.dispatch).toHaveBeenCalledOnce();
});

test.each([
	{ checkpoint: true, exhaustion: false },
	{ checkpoint: true, exhaustion: true },
	{ checkpoint: false, exhaustion: false },
	{ checkpoint: false, exhaustion: true },
])(
	"finalization stops on context failure ($checkpoint checkpoint, $exhaustion exhaustion)",
	async ({ checkpoint, exhaustion }) => {
		const f = namedFixture();
		const ticket = f.create();
		const implementer = await f.addAgent("Implementer");
		await f.ready(ticket, implementer, implementer, true);
		await f.service.tick(actor);
		const job = f.jobs.get(ticket.id)!;
		const id = job.implementerId!;
		expect(job.implementationProviderSnapshot).toBeDefined();
		f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
		if (checkpoint) await f.service.tick(actor);
		f.agents.finalAnswer.mockResolvedValueOnce(undefined);
		f.complete(id);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)?.state).toBe("queued");
		if (exhaustion) {
			await f.service.tick(actor);
			await f.makeService().tick(actor);
			f.views.get(id)!.thread.status = "failed";
			f.views.get(id)!.turnFailure = "context-window";
		} else {
			f.agents.contextSample.mockResolvedValue({ used: 127000, peak: 127000, max: 128000, crossed: true });
		}
		await f.makeService().tick(actor);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({
			state: "failed",
			contextFailure: "headroom",
			workspaceId: job.workspaceId,
			implementerId: id,
			baseSha: job.baseSha,
			implementationProviderSnapshot: job.implementationProviderSnapshot,
		});
		expect(f.jobs.get(ticket.id)?.subtaskIndex).toBe(job.subtaskIndex);
		expect(f.agents.steer).toHaveBeenCalledTimes(checkpoint ? 1 : 0);
		expect(f.agents.dispatch).toHaveBeenCalledTimes(exhaustion ? 2 : 1);
		expect(f.agents.createTicketThread).toHaveBeenCalledOnce();
		expect(f.merges.merge).not.toHaveBeenCalled();
		await expect(f.service.queueMerge(actor, ticket)).rejects.toThrow("ticket-conflict");
	},
);

test("missing live telemetry allows a valid work verdict", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.agents.contextSample.mockResolvedValue(undefined);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("running");
	f.complete(id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "merge-queued" });
	expect(f.merges.merge).not.toHaveBeenCalled();
});

test("pending requests defer steering until they resolve", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	f.views.get(id)!.requests = [{ id: "request" } as never];
	f.views.get(id)!.thread.status = "waiting";
	f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
	await f.service.tick(actor);
	expect(f.agents.steer).not.toHaveBeenCalled();
	expect(f.jobs.get(ticket.id)?.context?.crossedTurnId).toBe(f.views.get(id)!.thread.turnId);
	f.agents.contextSample.mockResolvedValue(undefined);
	f.views.get(id)!.requests = [];
	f.views.get(id)!.thread.status = "running";
	await f.makeService().tick(actor);
	expect(f.agents.steer).toHaveBeenCalledOnce();
});

test.each(["ordinary", "emergency"] as const)("a %s report-only turn can hand off a dirty worktree", async (mode) => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	const id = job.implementerId!;
	if (mode === "emergency") {
		f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
		await f.service.tick(actor);
	}
	f.merges.candidate.mockRejectedValue(new Error("dirty"));
	f.agents.finalAnswer.mockResolvedValueOnce(undefined);
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.lastCall?.[1]).toBe(id);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Do not edit files or commit");
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"handoff","handover":"Continue work"}');
	f.complete(id);
	await f.service.tick(actor);
	await f.makeService().tick(actor);
	expect(f.jobs.get(ticket.id)?.implementerId).not.toBe(id);
	expect(f.jobs.get(ticket.id)?.workspaceId).toBe(job.workspaceId);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Handover:\nContinue work");
	expect(f.merges.candidate).not.toHaveBeenCalled();
	expect(f.merges.merge).not.toHaveBeenCalled();
});

test.each(["work turn", "report-only turn"] as const)(
	"a research-only handoff from a %s resumes on the same worktree",
	async (source) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.settings(actor, ticket, { skipPlanning: true });
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		const initial = f.jobs.get(ticket.id)!;
		const id = initial.implementerId!;
		await f.service.message(actor, ticket, "Please hand off your findings", initial.turnId);
		if (source === "report-only turn") {
			f.agents.finalAnswer.mockResolvedValueOnce("I found the relevant module.");
			f.complete(id);
			await f.service.tick(actor);
			await f.service.tick(actor);
			expect(f.agents.dispatch.mock.lastCall?.[1]).toBe(id);
			expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Do not edit files or commit");
		}
		f.agents.finalAnswer.mockResolvedValueOnce('{"status":"handoff","handover":"Located the search module"}');
		f.complete(id);
		await f.service.tick(actor);
		await f.makeService().tick(actor);
		expect(f.jobs.get(ticket.id)?.workspaceId).toBe(initial.workspaceId);
		expect(f.jobs.get(ticket.id)?.implementerId).not.toBe(id);
		expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Handover:\nLocated the search module");
		expect(f.merges.candidate).not.toHaveBeenCalled();
		expect(f.merges.merge).not.toHaveBeenCalled();
	},
);

test.each(["ordinary", "emergency"] as const)("a direct %s handoff preserves uncommitted work", async (mode) => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { skipPlanning: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const first = f.jobs.get(ticket.id)!;
	if (mode === "emergency") {
		f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
		await f.service.tick(actor);
	}
	f.merges.candidate.mockRejectedValue(new Error("dirty"));
	f.agents.finalAnswer.mockResolvedValueOnce(
		'Investigation is underway.\n{"status":"handoff","handover":"Inspect local edits"}\n\n',
	);
	f.complete(first.implementerId!);
	await f.service.tick(actor);
	await f.makeService().tick(actor);
	expect(f.jobs.get(ticket.id)?.workspaceId).toBe(first.workspaceId);
	expect(f.jobs.get(ticket.id)?.implementerId).not.toBe(first.implementerId);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Handover:\nInspect local edits");
	expect(f.merges.candidate).not.toHaveBeenCalled();
	expect(f.merges.merge).not.toHaveBeenCalled();
});
/** Persisted job states the scheduler still acts on, mirroring the store's SQL predicate. */
function actionableState(job: TicketWorkflowRecord): boolean {
	return (
		["queued", "running", "dispatching", "uncertain", "merge-queued", "quota-wait"].includes(job.state)
		|| !!job.reviewMergeSha
		|| (job.state === "failed"
			&& job.mergeCheck?.state === "blocked"
			&& job.mergeRetryEligible === true
			&& !!job.checkPolicy)
	);
}
/** Running first, merge-queued second, then ticket number, mirroring the store's read order. */
function existingActiveOrder(job: TicketWorkflowRecord): number {
	const rank = job.state === "running" ? 0 : job.state === "merge-queued" ? 1 : 2;
	return rank * 1e9 + Number(job.ticketId.split("-")[1]);
}
const fixture = (
	dispatchMode: () => "running" | "paused" | "stopped" = () => "running",
	providers?: IModelProviderService,
	taskAgents?: ITaskAgents,
	quotaExhausted?: () => Promise<boolean>,
	countClaims?: (id: string) => Promise<number>,
	readQuotaWindows: () => Promise<CodexQuotaWindowSample[] | undefined> = async () => undefined,
	clock: () => Date = () => new Date(),
) => {
	const jobs = new Map<string, TicketWorkflowRecord>();
	const tickets = new Map<string, Ticket>();
	const views = new Map<string, AgentView>();
	const plans = new Map<string, string>();
	const pool = new AgentExecutionTracker();
	let intent: TicketPreemption | undefined;
	const agents = {
		listTicketThreads: vi.fn(async () => []),
		stopTicket: vi.fn<ITicketAgents["stopTicket"]>(async () => true),
		preemptTicket: vi.fn<ITicketAgents["preemptTicket"]>(async () => true),
		assertRepositoryReady: vi.fn(async () => {}),
		catalogOptions: vi.fn<ITicketAgents["catalogOptions"]>(async () => ({
			models: [
				{
					id: "test-model",
					name: "Test",
					isDefault: true,
					supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
				},
			],
			skills: [],
		})),
		steer: vi.fn<ITicketAgents["steer"]>(async (_actor, id) => structuredClone(views.get(id)!)),
		createTicketThread: vi.fn<ITicketAgents["createTicketThread"]>(
			async (_actor, projectId, title, workspaceId) => {
				const id = `thread-${views.size}`;
				const view: AgentView = {
					thread: {
						id,
						projectId,
						title,
						workspaceId: workspaceId ?? `workspace-${views.size}`,
						createdAt: "2026-11-03T00:00:00.000Z",
						status: "idle",
					},
					items: [],
					requests: [],
					truncated: false,
				};
				views.set(id, view);
				return structuredClone(view);
			},
		),
		dispatch: vi.fn<ITicketAgents["dispatch"]>(async (_actor, id) => {
			pool.claim(id);
			const view = views.get(id)!;
			view.thread.status = "running";
			view.thread.turnId = `turn-${agents.dispatch.mock.calls.length}`;
			return structuredClone(view);
		}),
		plan: vi.fn(async (_actor, id: string) => plans.get(id)),
		contextSample: vi.fn<NonNullable<ITicketAgents["contextSample"]>>(async () => ({
			used: 1000,
			peak: 1000,
			max: 128000,
			crossed: false,
		})),
		finalAnswer: vi.fn(async () => '{"status":"complete"}' as string | undefined),
		get: vi.fn<ITicketAgents["get"]>(async (_actor, id) => structuredClone(views.get(id)!)),
		resume: vi.fn<ITicketAgents["resume"]>(async (_actor, id) => structuredClone(views.get(id)!)),
	};
	const store = {
		metricsRows: async () =>
			[...tickets.values()]
				.filter((ticket) => !ticket.archivedAt)
				.map((ticket) => ({
					id: ticket.id,
					status: ticket.status,
					settings: ticket.executionSettings,
					job: jobs.get(ticket.id),
				})),
		boardSummary: async () => [...jobs.values()],
		getMany: async (ids: readonly string[]) => [...jobs.values()].filter((job) => ids.includes(job.ticketId)),
		countReservations: async (id: string, excludingTicketId?: string) =>
			[...jobs.values()].filter(
				(job) =>
					job.reservation === id
					&& !tickets.get(job.ticketId)?.archivedAt
					&& job.ticketId !== excludingTicketId,
			).length,
		countAgentReservations: async (id: string, excludingTicketId?: string) =>
			[...jobs.values()].filter((job) => {
				const ticket = tickets.get(job.ticketId);
				if (!job.reservation || !ticket || ticket.archivedAt || job.ticketId === excludingTicketId)
					return false;
				if (job.phase === "code-review" || job.abandonment?.reviewing)
					return job.reviewProviderSnapshot?.agentId === id;
				const implementing =
					job.state === "resetting" ? !!job.abandonment?.implementerId : job.phase !== "planning";
				return implementing
					? job.implementationProviderSnapshot?.agentId === id
					: job.planningProviderSnapshot?.agentId === id;
			}).length,
		get: async (id: string) => structuredClone(jobs.get(id)),
		list: vi.fn(async () => [...jobs.values()].map((job) => structuredClone(job))),
		listExistingActive: vi.fn(async () =>
			[...jobs.values()]
				.filter((job) => {
					const ticket = tickets.get(job.ticketId);
					return (
						ticket
						&& !ticket.archivedAt
						&& (!!job.manualMergeSha || (ticket.status === "in-progress" && actionableState(job)))
					);
				})
				.sort((left, right) => existingActiveOrder(left) - existingActiveOrder(right))
				.map((job) => structuredClone(job)),
		),
		listResetting: vi.fn(async () =>
			[...jobs.values()]
				.filter((job) => job.state === "resetting" && !tickets.get(job.ticketId)?.archivedAt)
				.sort((left, right) => Number(left.ticketId.split("-")[1]) - Number(right.ticketId.split("-")[1]))
				.map((job) => structuredClone(job)),
		),
		readyList: vi.fn(async (p0Only = false) =>
			[...jobs.values()]
				.filter((job) => {
					const ticket = tickets.get(job.ticketId);
					return (
						ticket
						&& !ticket.archivedAt
						&& ticket.status === "todo"
						&& job.state === "queued"
						&& (!p0Only || ticket.priority === "P0")
					);
				})
				.sort((left, right) => {
					const priority = (tickets.get(left.ticketId)!.priority ?? "P3").localeCompare(
						tickets.get(right.ticketId)!.priority ?? "P3",
					);
					return priority || Number(left.ticketId.split("-")[1]) - Number(right.ticketId.split("-")[1]);
				})
				.map((job) => structuredClone(job)),
		),
		preemption: async () => (intent ? structuredClone(intent) : undefined),
		setPreemption: vi.fn(async (preemption: TicketPreemption | null) => {
			intent = preemption ? structuredClone(preemption) : undefined;
		}),
		preemptible: vi.fn(async () =>
			[...jobs.values()]
				.filter((job) => {
					const ticket = tickets.get(job.ticketId);
					return (
						ticket
						&& !ticket.archivedAt
						&& ticket.status === "in-progress"
						&& ticket.priority !== "P0"
						&& job.state !== "resetting"
						&& !job.manualMergeSha
						&& !job.manualCleanupThreads
						&& !["waiting", "running"].includes(job.mergeCheck?.state ?? "")
					);
				})
				.sort((left, right) => {
					const priority = (tickets.get(right.ticketId)!.priority ?? "P3").localeCompare(
						tickets.get(left.ticketId)!.priority ?? "P3",
					);
					return priority || Number(right.ticketId.split("-")[1]) - Number(left.ticketId.split("-")[1]);
				})
				.map((job) => structuredClone(job)),
		),
		pendingCleanup: async () =>
			[...jobs.values()].filter((job) => tickets.get(job.ticketId)?.status === "done" && !job.workspaceCleaned),
		save: vi.fn(
			async (
				job: TicketWorkflowRecord,
				move?: { status: Ticket["status"] },
				_history?: WorkflowHistoryIntent,
				preemption?: TicketPreemption | null,
			) => {
				jobs.set(job.ticketId, structuredClone(job));
				if (move) tickets.get(job.ticketId)!.status = move.status;
				if (preemption !== undefined) intent = preemption ? structuredClone(preemption) : undefined;
			},
		),
		quotaWaits: vi.fn(async () =>
			[...jobs.values()]
				.filter((job) => {
					const ticket = tickets.get(job.ticketId);
					return (
						job.state === "quota-wait"
						&& !!job.quotaWait
						&& job.quotaWait.nextCheckAt <= clock().getTime()
						&& !!ticket
						&& !ticket.archivedAt
						&& ticket.status === "in-progress"
					);
				})
				.sort((left, right) => Number(left.ticketId.split("-")[1]) - Number(right.ticketId.split("-")[1]))
				.map((job) => structuredClone(job)),
		),
		pendingDockerResets: async () => [],
		completeDockerReset: async () => {},
	};
	const ticketStore = {
		updateSettings: vi.fn(async (id: string, settings: TicketExecutionSettings) => {
			tickets.get(id)!.executionSettings = structuredClone(settings);
		}),
		get: async (id: string) => structuredClone(tickets.get(id)),
		list: vi.fn(async (includeArchived = false) =>
			[...tickets.values()]
				.filter((ticket) => includeArchived || !ticket.archivedAt)
				.map((ticket) => structuredClone(ticket)),
		),
		insert: vi.fn(),
		update: vi.fn(async (id: string, input) => {
			Object.assign(tickets.get(id)!, input);
		}),
		updatePriority: vi.fn(async (id: string, priority) => {
			tickets.get(id)!.priority = priority;
		}),
		archive: vi.fn(async (id: string, archivedAt: string) => {
			tickets.get(id)!.archivedAt ??= archivedAt;
		}),
		updateParent: vi.fn(async (id: string, epicId: string | null) => {
			const ticket = tickets.get(id);
			if (!ticket) throw new Error("ticket-not-found");
			ticket.epicId = epicId;
		}),
		move: vi.fn(),
		countInProgress: vi.fn(
			async () =>
				[...tickets.values()].filter((ticket) => !ticket.archivedAt && ticket.status === "in-progress").length,
		),
		firstReady: vi.fn(async () => {
			for (const ticket of tickets.values()) if (!ticket.archivedAt && ticket.status === "todo") return ticket.id;
			return undefined;
		}),
		listByIds: vi.fn(async (ids: string[]) =>
			ids.flatMap((id) => (tickets.get(id) ? [structuredClone(tickets.get(id)!)] : [])),
		),
		listByEpic: vi.fn(async (epicId: string, includeArchived = false) =>
			[...tickets.values()].filter(
				(ticket) => ticket.epicId === epicId && (includeArchived || !ticket.archivedAt),
			),
		),
		archivedPage: vi.fn(async () => ({ items: [] as Ticket[] })),
	};
	const merges = {
		isMerged: vi.fn(async () => false),
		reviewBase: vi.fn(async () => ({ sha: "a".repeat(40), diverged: false })),
		candidate: vi.fn(async () => "b".repeat(40)),
		merge: vi.fn<import("../workspaces/workspace-merge-client.ts").ITicketMergeClient["merge"]>(async () => ({
			status: "merged",
		})),
		base: vi.fn(async () => "a".repeat(40)),
	};
	const wake = vi.fn();
	const checkpoint = vi.fn(async (_message: string) => ({ outcome: "committed" as const, sha: "b".repeat(40) }));
	const recoveryWorkspaces = {
		resolve: async (_actor: typeof actor, id: string) => ({
			path: "/work",
			workspace: {
				id,
				projectId,
				name: "Task",
				branch: "ticket",
				status: "ready" as const,
				createdAt: "2026-11-03T00:00:00.000Z",
			},
		}),
		async withTicketWrite<T>(
			_actor: typeof actor,
			_id: string,
			action: (
				location: import("../workspaces/types.ts").TicketMergeLocation,
				commit: typeof checkpoint,
			) => Promise<T>,
		): Promise<T> {
			return action(
				{
					path: "/work",
					workspace: {
						id: _id,
						projectId,
						name: "Task",
						branch: "ticket",
						status: "ready",
						createdAt: "2026-11-03T00:00:00.000Z",
					},
					assertGitIdle: async () => {},
				},
				checkpoint,
			);
		},
		ticketRepository: vi.fn(async () => "/repo"),
	};
	const cleanup = vi.fn(async (_actor: typeof actor, _workspaceId: string, _candidate: string) => {});
	const cleanupAbandoned = vi.fn(async (_actor: typeof actor, _workspaceId: string) => {});
	const postMerge = vi.fn(
		async (..._args: Parameters<NonNullable<ConstructorParameters<typeof TicketWorkflowService>[17]>>) => {},
	);
	const makeService = (
		checks?: ConstructorParameters<typeof TicketWorkflowService>[15],
		concurrency?: ConstructorParameters<typeof TicketWorkflowService>[16],
		postMergeFn: ConstructorParameters<typeof TicketWorkflowService>[17] = postMerge,
	) =>
		new TicketWorkflowService(
			store,
			ticketStore,
			agents,
			merges,
			{ cleanupMerged: cleanup },
			new TicketPrompts(),
			new AccessService({ owner: "owner", origin: "https://forge.example" }),
			wake,
			dispatchMode,
			{ cleanupAbandoned },
			providers,
			taskAgents,
			quotaExhausted,
			recoveryWorkspaces,
			countClaims ? providerCapacityCheck(store, { countClaims }) : undefined,
			checks,
			concurrency ?? { limit: () => Number.MAX_SAFE_INTEGER, mayAdmitTicket: async () => true },
			postMergeFn,
			readQuotaWindows,
			clock,
		);
	const service = makeService();
	const create = (id = "TASK-1") => {
		const ticket: Ticket = {
			id,
			projectId,
			title: "Add search",
			description: "Find files",
			status: "backlog",
			priority: "P3",
			createdAt: "2026-11-03T00:00:00.000Z",
		};
		tickets.set(id, ticket);
		return ticket;
	};
	const complete = (id: string, plan?: string) => {
		const view = views.get(id)!;
		view.thread.status = "completed";
		if (plan)
			plans.set(
				id,
				`${plan.startsWith("# ") ? plan : `# ${plan}`}\n\n## Goals\nGoal\n## Scope\nScope\n## Decisions\nDecision\n## Acceptance criteria\nCriteria\n## Tests\nTests\n## Ordered subtasks\n### 1. Work\n- Files: src/a.ts\n- Dependencies: None\n- Expected changes: Change\n- Exclusions: None\n- Completion criteria: Done`,
			);
		else plans.delete(id);
		pool.observe(id, "completed");
	};
	return {
		service,
		makeService,
		jobs,
		tickets,
		views,
		pool,
		agents,
		merges,
		postMerge,
		create,
		complete,
		wake,
		cleanup,
		cleanupAbandoned,
		checkpoint,
		store,
		ticketStore,
		projectId,
	};
};

function requiredCheckFixture() {
	const f = fixture();
	const runs = new Map<string, PipelineRun>();
	let sequence = 0;
	const policy = { requiredWorkflowPath: ".github/workflows/ci.yml" as string | null, revision: 1 };
	const destination = { repository: "owner/test" as string | null, revision: 1 };
	const submitRequired = vi.fn(async (input: RequiredPipelineInput) => {
		expect(f.jobs.get(input.ticketId)?.mergeCheck?.runId).toBe(input.id);
		const run: PipelineRun = {
			id: input.id,
			projectId: input.projectId,
			ticketId: input.ticketId,
			commit: input.commit,
			workflowPath: input.workflowPath,
			requiredCheck: { policyRevision: input.policyRevision },
			provider: "github-actions",
			event: "push",
			branch: `forge-ci/${input.id}`,
			workflowName: "CI",
			state: "running",
			createdAt: "2026-11-03T00:00:00.000Z",
			startedAt: null,
			finishedAt: null,
			failure: null,
			jobs: [],
			remoteRun: {
				repository: input.repository,
				branch: `forge-ci/${input.id}`,
				deadlineAt: "2026-11-03T01:00:00.000Z",
				pushPhase: "pushed",
				runId: sequence,
				attempt: 1,
			},
		};
		runs.set(input.id, run);
		return run;
	});
	const restart = () =>
		f.makeService({
			board: { loadProject: async () => ({ ...policy }) },
			destination: () => ({ ...destination }),
			id: () => `123e4567-e89b-42d3-a456-42661417400${++sequence}`,
			pipelines: {
				submitRequired,
				requiredRun: async (id) => runs.get(id),
				requiredDiagnostics: async () => '["test failure"]',
			},
		});
	const finish = (conclusion: "success" | "failure" | "cancelled") => {
		const run = [...runs.values()].at(-1)!;
		run.state = conclusion === "success" ? "succeeded" : conclusion === "failure" ? "failed" : "cancelled";
		run.remoteRun!.conclusion = conclusion;
	};
	const start = async (settings: TicketExecutionSettings = {}) => {
		const ticket = f.create();
		const service = restart();
		await service.settings(actor, ticket, { skipPlanning: true, ...settings });
		await service.move(actor, ticket, { status: "todo" });
		await service.tick(actor);
		const implementer = f.jobs.get(ticket.id)!.implementerId!;
		f.complete(implementer);
		await service.tick(actor);
		return { ticket, service, implementer };
	};
	return { ...f, restart, runs, policy, destination, finish, start, submitRequired };
}

const reviewFindingSummary = "In src/search.ts, submitting an empty query crashes search.";

function reviewAnswer(score = 91, findings: unknown[] = []) {
	const area = { score, summary: "Check src/search.ts for empty queries." };
	return JSON.stringify({
		findings,
		reviewAreas: {
			correctness: area,
			maintainability: { ...area, score: 91 },
			performance: { ...area, score: 91 },
			security: { ...area, score: 91 },
		},
	});
}

test.each([
	{ score: 79, reason: "Correctness scored 79/100 (minimum 80)." },
	{ score: 80 },
	{ score: 95, severity: "Low", disposition: "advisory" },
	{ score: 95, severity: "High", disposition: "blocking", reason: "Correctness · High · Blocking" },
	{ score: 95, severity: "Critical", disposition: "advisory", reason: "Correctness · Critical · Blocking" },
])("review gate evaluates $score with $severity $disposition", async ({ score, severity, disposition, reason }) => {
	const f = requiredCheckFixture();
	f.policy.requiredWorkflowPath = null;
	const { ticket, service } = await f.start({ reviewEnabled: true });
	const current = () => f.jobs.get(ticket.id)!;
	await service.tick(actor);
	await service.tick(actor);
	const findings = severity ? [{ area: "correctness", severity, disposition, summary: reviewFindingSummary }] : [];
	f.agents.finalAnswer.mockResolvedValueOnce(reviewAnswer(score, findings));
	f.complete(current().reviewerId!);
	await service.tick(actor);
	expect(current().review?.outcome).toBe(reason ? "request-changes" : "approve");
	if (severity === "Critical") expect(current().review?.findings?.[0]?.disposition).toBe("blocking");
	await service.tick(actor);
	if (reason) {
		expect(f.merges.merge).not.toHaveBeenCalled();
		expect(f.agents.dispatch.mock.lastCall?.[2]).toContain(reason);
		expect(f.agents.dispatch.mock.lastCall?.[2]).toContain(severity ? reviewFindingSummary : "empty queries");
	} else {
		expect(ticket.status).toBe("done");
		expect(current().review?.findings).toEqual(findings);
	}
});

test("reviews only after required CI and recovers a recorded squash after a restart", async () => {
	const f = requiredCheckFixture();
	const { ticket, service } = await f.start({ reviewEnabled: true });
	const current = () => f.jobs.get(ticket.id)!;
	await service.tick(actor);
	expect(current().mergeCheck?.state).toBe("running");
	expect(f.agents.createTicketThread).toHaveBeenCalledTimes(1);
	f.finish("success");
	await service.tick(actor);
	expect(current()).toMatchObject({ phase: "code-review", state: "queued" });
	await service.tick(actor);
	const reviewer = current().reviewerId!;
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain(`base ${"a".repeat(40)} to candidate ${"b".repeat(40)}`);
	f.agents.finalAnswer.mockResolvedValueOnce(reviewAnswer());
	f.complete(reviewer);
	const restarted = f.restart();
	await restarted.recover(actor);
	expect(current().review).toMatchObject({ outcome: "approve", candidateSha: "b".repeat(40) });
	const squash = "e".repeat(40);
	f.merges.merge.mockImplementationOnce(async (_actor, _workspace, _commit, _manual, reviewed) => {
		expect(reviewed?.baseSha).toBe("a".repeat(40));
		expect(current().review?.outcome).toBe("approve");
		await reviewed!.recordIntent(squash);
		f.merges.isMerged.mockResolvedValue(true);
		throw new Error("Git updated main before Forge observed the result");
	});
	await restarted.tick(actor);
	expect(current().reviewMergeSha).toBe(squash);
	await expect(restarted.mergeIntoMain(actor, ticket.id)).rejects.toThrow("ticket-conflict");
	await f.restart().tick(actor);
	expect(f.merges.isMerged).toHaveBeenCalledWith(actor, current().workspaceId, squash, undefined);
	expect(f.submitRequired).toHaveBeenCalledTimes(1);
	expect(f.merges.merge).toHaveBeenCalledTimes(1);
	expect(ticket.status).toBe("done");
	expect(current()).toMatchObject({ workspaceCleaned: true, review: { outcome: "approve" }, mergedSha: squash });
});

test("an owner can merge after changes are requested without waiting for a repair", async () => {
	const f = requiredCheckFixture();
	f.policy.requiredWorkflowPath = null;
	const { ticket, service } = await f.start({ reviewEnabled: true });
	const current = () => f.jobs.get(ticket.id)!;
	await service.tick(actor);
	await service.tick(actor);
	f.agents.finalAnswer.mockResolvedValueOnce(reviewAnswer(79));
	f.complete(current().reviewerId!);
	await service.tick(actor);
	const review = current().review;
	expect(review?.outcome).toBe("request-changes");
	expect(f.merges.merge).not.toHaveBeenCalled();
	expect(ticket.status).toBe("in-progress");
	await expect(service.mergeIntoMain(actor, ticket.id)).resolves.toMatchObject({
		sha: "b".repeat(40),
		workflow: { state: "idle", review },
	});
	expect(ticket.status).toBe("done");
	const dispatches = f.agents.dispatch.mock.calls.length;
	await service.tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(dispatches);
	expect(f.merges.merge).toHaveBeenCalledOnce();
	expect(current().review).toEqual(review);
});

test.each(["unchanged", "exhausted"] as const)("review repair stops for owner guidance when %s", async (failure) => {
	const f = namedFixture();
	const ticket = f.create();
	const implementer = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "test-model" }]);
	const reviewer = await f.addAgent("Reviewer");
	await f.service.settings(actor, ticket, {
		skipPlanning: true,
		reviewEnabled: true,
		implementerAgentId: implementer.id,
	});
	await expect(f.service.move(actor, ticket, { status: "todo" })).rejects.toThrow("provider-required");
	await f.service.settings(actor, ticket, {
		...ticket.executionSettings,
		reviewerAgentId: reviewer.id,
		permissions: "full-access",
	});
	await f.service.move(actor, ticket, { status: "todo" });
	const tick = () => f.service.tick(actor);
	const current = () => f.jobs.get(ticket.id)!;
	await tick();
	f.complete(current().implementerId!);
	await tick();
	let repairs = 0;
	for (; ; repairs++) {
		await tick();
		await tick();
		expect(current().reviewProviderSnapshot?.agentId).toBe(reviewer.id);
		if (repairs) {
			expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("Use the prior review as evidence");
			expect(f.agents.dispatch.mock.lastCall?.[2]).toContain(reviewFindingSummary);
		}
		const previousImplementer = current().implementerId;
		const workspace = current().workspaceId;
		f.agents.finalAnswer.mockResolvedValueOnce(
			reviewAnswer(91, [
				{ area: "correctness", severity: "High", disposition: "blocking", summary: reviewFindingSummary },
			]),
		);
		f.complete(current().reviewerId!);
		await tick();
		expect(current().review?.outcome).toBe("request-changes");
		if (repairs === 3) break;
		await tick();
		expect(current().workspaceId).toBe(workspace);
		expect(current().implementerId).not.toBe(previousImplementer);
		expect(current().implementationProviderSnapshot?.agentId).toBe(implementer.id);
		expect(f.agents.dispatch.mock.lastCall?.[2]).toContain(reviewFindingSummary);
		expect(f.agents.dispatch.mock.lastCall?.[5]).toMatchObject({ permissions: "full-access" });
		if (failure !== "unchanged") f.merges.candidate.mockResolvedValue(String(repairs + 1).repeat(40));
		f.complete(current().implementerId!);
		await tick();
		if (failure === "unchanged") break;
	}
	expect(current()).toMatchObject({ phase: "implementation", state: "failed" });
	expect(current().mergeCheck?.reason).toContain("Send follow-up guidance");
	await expect(f.service.queueMerge(actor, ticket)).rejects.toThrow("ticket-conflict");
	await tick();
	expect(f.merges.merge).not.toHaveBeenCalled();
	await f.service.message(actor, ticket, "Use a narrow empty-query check.");
	expect(current()).toMatchObject({ phase: "implementation", state: "queued" });
});

test("a malformed review retries in a fresh thread and cancellation stops the active Reviewer", async () => {
	const f = requiredCheckFixture();
	f.policy.requiredWorkflowPath = null;
	const { ticket, service } = await f.start({ reviewEnabled: true });
	const current = () => f.jobs.get(ticket.id)!;
	await service.tick(actor);
	await service.tick(actor);
	const first = current().reviewerId!;
	f.complete(first);
	await service.tick(actor);
	expect(current()).toMatchObject({ state: "failed", mergeRetryEligible: true });
	expect(current().mergeCheck?.reason).toContain("invalid review");
	await service.queueMerge(actor, ticket);
	await service.tick(actor);
	await service.tick(actor);
	const second = current().reviewerId!;
	expect(second).not.toBe(first);
	await service.move(actor, ticket, { status: "backlog" });
	await service.recover(actor, ticket.id);
	expect(f.agents.stopTicket.mock.calls.at(-1)?.[1]).toContain(second);
	expect(f.cleanupAbandoned).toHaveBeenCalled();
	expect(f.merges.merge).not.toHaveBeenCalled();
});

test.each(["matching", "diverged", "historical"] as const)("merge retry with a %s review", async (base) => {
	const f = requiredCheckFixture();
	f.policy.requiredWorkflowPath = null;
	const { ticket, service } = await f.start({ reviewEnabled: true });
	const current = () => f.jobs.get(ticket.id)!;
	await service.tick(actor);
	await service.tick(actor);
	f.agents.finalAnswer.mockResolvedValueOnce(reviewAnswer());
	f.complete(current().reviewerId!);
	await service.tick(actor);
	f.merges.merge.mockRejectedValueOnce(new Error("Git unavailable"));
	await service.tick(actor);
	expect(current()).toMatchObject({ state: "failed", mergeRetryEligible: true, review: { outcome: "approve" } });
	if (base === "historical") delete current().review!.findings;
	await service.queueMerge(actor, ticket);
	if (base === "diverged") f.merges.reviewBase.mockResolvedValue({ sha: "c".repeat(40), diverged: true });
	await service.tick(actor);
	if (base === "matching") {
		expect(ticket.status).toBe("done");
		expect(f.agents.createTicketThread).toHaveBeenCalledTimes(2);
		expect(f.merges.merge).toHaveBeenCalledTimes(2);
	} else if (base === "historical") {
		expect(current()).toMatchObject({
			phase: "code-review",
			state: "queued",
			review: { outcome: "approve", superseded: true },
		});
		expect(f.merges.merge).toHaveBeenCalledTimes(1);
		await service.tick(actor);
		f.agents.finalAnswer.mockResolvedValueOnce(reviewAnswer());
		f.complete(current().reviewerId!);
		await service.tick(actor);
		await service.tick(actor);
		expect(ticket.status).toBe("done");
		expect(current().review?.findings).toEqual([]);
	} else {
		expect(current()).toMatchObject({ phase: "rebase", state: "queued", review: { superseded: true } });
		expect(f.merges.merge).toHaveBeenCalledTimes(1);
		await service.tick(actor);
		f.merges.reviewBase.mockResolvedValue({ sha: "c".repeat(40), diverged: false });
		f.merges.candidate.mockResolvedValue("d".repeat(40));
		f.complete(current().implementerId!);
		await service.tick(actor);
		await service.tick(actor);
		expect(current()).toMatchObject({ phase: "code-review", state: "queued", resultSha: "d".repeat(40) });
	}
});

test("reuses waiting and running check intents across restarts and repairs a failed commit on its existing thread", async () => {
	const f = requiredCheckFixture();
	const { ticket, implementer, service } = await f.start();
	f.submitRequired.mockImplementationOnce(async () => undefined!);
	await service.tick(actor);
	const queued = f.jobs.get(ticket.id)?.mergeCheck;
	expect(queued).toMatchObject({ state: "waiting", runId: expect.any(String) });
	const restarted = f.restart();
	await restarted.tick(actor);
	await restarted.tick(actor);
	expect(f.jobs.get(ticket.id)?.mergeCheck).toEqual({ ...queued, state: "running" });
	expect(f.runs.size).toBe(1);
	expect(f.merges.merge).not.toHaveBeenCalled();
	f.finish("failure");
	await restarted.tick(actor);
	const visit = f.restart();
	await visit.recover(actor);
	await visit.tick(actor);
	expect(f.agents.dispatch.mock.lastCall?.[1]).toBe(implementer);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("test failure");
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("untrusted");
	f.merges.candidate.mockResolvedValue("c".repeat(40));
	f.complete(implementer);
	await visit.tick(actor);
	await visit.tick(actor);
	expect(f.merges.merge).not.toHaveBeenCalled();
	f.finish("success");
	await visit.tick(actor);
	expect(f.merges.merge.mock.calls[0]?.[2]).toBe("c".repeat(40));
	expect(f.tickets.get(ticket.id)?.status).toBe("done");
	expect([...f.runs.values()].map(({ state }) => state)).toEqual(["failed", "succeeded"]);
});

test("rejects obsolete successes after policy, destination and rebase changes", async () => {
	const f = requiredCheckFixture();
	const { ticket, implementer, service } = await f.start();
	await service.tick(actor);
	f.finish("success");
	f.policy.revision++;
	await service.tick(actor);
	f.finish("success");
	f.destination.repository = "owner/other";
	f.destination.revision++;
	await service.tick(actor);
	expect(f.merges.merge).not.toHaveBeenCalled();
	expect(f.runs.size).toBe(3);
	f.merges.merge.mockResolvedValueOnce({ status: "rebase" });
	f.finish("success");
	await service.tick(actor);
	await service.tick(actor);
	f.merges.candidate.mockResolvedValue("c".repeat(40));
	f.complete(implementer);
	await service.tick(actor);
	await service.tick(actor);
	expect(f.runs.size).toBe(4);
	expect(f.merges.merge).toHaveBeenCalledTimes(1);
	f.finish("success");
	await service.tick(actor);
	expect(f.tickets.get(ticket.id)?.status).toBe("done");
});

test.each([true, false])(
	"blocks CI when a repair returns no progress (%s) or exhausts its budget",
	async (unchanged) => {
		const f = requiredCheckFixture();
		const { ticket, implementer, service } = await f.start();
		for (let index = 0; index < (unchanged ? 1 : 3); index++) {
			await service.tick(actor);
			f.finish("failure");
			await service.tick(actor);
			await service.tick(actor);
			if (!unchanged) f.merges.candidate.mockResolvedValue(String(index + 1).repeat(40));
			f.complete(implementer);
			await service.tick(actor);
		}
		if (!unchanged) {
			await service.tick(actor);
			f.finish("failure");
			await service.tick(actor);
		}
		expect(f.jobs.get(ticket.id)).toMatchObject({
			state: "failed",
			ciRepairAttempts: unchanged ? 1 : 3,
			mergeCheck: { state: "blocked", reason: expect.stringContaining(unchanged ? "same commit" : "three") },
		});
		expect(f.merges.merge).not.toHaveBeenCalled();
	},
);

test.each(["cancelled", "unconfigured"] as const)(
	"a %s required check blocks automatic merging and allows the manual override",
	async (mode) => {
		const f = requiredCheckFixture();
		const { ticket, service } = await f.start();
		if (mode === "unconfigured") f.destination.repository = null;
		await service.tick(actor);
		if (mode === "cancelled") {
			f.finish("cancelled");
			await service.tick(actor);
		}
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", mergeCheck: { state: "blocked" } });
		expect(f.merges.merge).not.toHaveBeenCalled();
		await service.mergeIntoMain(actor, ticket.id);
		expect(f.tickets.get(ticket.id)?.status).toBe("done");
	},
);

test("reconciles a repair accepted before restart without dispatching its prompt twice", async () => {
	const f = requiredCheckFixture();
	const { ticket, service, implementer } = await f.start();
	await service.tick(actor);
	f.finish("failure");
	await service.tick(actor);
	await service.tick(actor);
	const running = f.jobs.get(ticket.id)!;
	// The app-server accepted the repair while the durable ticket record was still dispatching.
	f.jobs.set(ticket.id, { ...running, state: "dispatching", turnId: undefined });
	f.merges.candidate.mockResolvedValue("c".repeat(40));
	f.complete(implementer);
	const restarted = f.restart();
	await restarted.recover(actor);
	await restarted.tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "merge-queued", resultSha: "c".repeat(40) });
});

test("a stale branch cannot authorize a different SHA, and a committed merge recovers across a policy change", async () => {
	const f = requiredCheckFixture();
	const { ticket, service } = await f.start();
	await service.tick(actor);
	f.finish("success");
	f.merges.merge.mockRejectedValueOnce(new Error("Branch changed"));
	await service.tick(actor);
	expect(f.tickets.get(ticket.id)?.status).toBe("in-progress");
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", mergeCheck: { state: "blocked" } });
	expect(f.merges.merge.mock.calls.map(([, , sha]) => sha)).toEqual(["b".repeat(40)]);
	// A restart can take place after the atomic Git update and before recording Done.
	f.jobs.get(ticket.id)!.state = "merge-queued";
	f.merges.isMerged.mockResolvedValueOnce(true);
	f.policy.revision++;
	await f.restart().tick(actor);
	expect(f.tickets.get(ticket.id)?.status).toBe("done");
	expect(f.merges.merge).toHaveBeenCalledTimes(1);
});

test.each(["running", "uncertain"] as const)("manual utilities run without runtime calls while %s", async (state) => {
	const f = fixture(() => "stopped");
	const ticket = f.create();
	ticket.status = "in-progress";
	const implementerId = "93cff870-33b7-4e99-aa02-04cd72dafeb0";
	const reviewerId = state === "running" ? "de94c443-1230-4130-a1dd-77773d201958" : undefined;
	if (reviewerId) ticket.executionSettings = { reviewEnabled: true };
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: reviewerId ? "code-review" : "implementation",
		state,
		mergeAttempts: 0,
		workspaceId: "work",
		implementerId,
		reviewerId,
		reservation: "provider",
	});
	f.agents.get.mockRejectedValue(new Error("Runtime unavailable"));
	if (reviewerId) f.agents.stopTicket.mockResolvedValue(false);
	else f.agents.stopTicket.mockRejectedValue(new Error("Runtime unavailable"));
	await expect(f.service.commitCheckpoint(actor, ticket.id)).resolves.toEqual({
		outcome: "committed",
		sha: "b".repeat(40),
	});
	expect(f.checkpoint).toHaveBeenCalledWith("Checkpoint TASK-1");
	expect(f.jobs.get(ticket.id)?.state).toBe(state);
	await expect(f.service.mergeIntoMain(actor, ticket.id)).resolves.toMatchObject({
		sha: "b".repeat(40),
		workflow: { state: "idle", cleanupPending: true },
	});
	expect(f.postMerge).toHaveBeenCalledExactlyOnceWith(actor, ticket.id, "work", "b".repeat(40), projectId);
	for (const call of Object.values(f.agents)) expect(call).not.toHaveBeenCalled();
	expect(ticket.status).toBe("done");
	expect(f.jobs.get(ticket.id)?.reservation).toBe("provider");
	await f.service.tick(actor);
	const threads = reviewerId ? [implementerId, reviewerId] : [implementerId];
	expect(f.agents.stopTicket).toHaveBeenCalledWith(actor, threads);
	expect(f.cleanup).not.toHaveBeenCalled();
	expect(f.jobs.get(ticket.id)?.reservation).toBe("provider");
	f.agents.stopTicket.mockResolvedValue(true);
	await f.service.tick(actor);
	await vi.waitFor(() =>
		expect(f.jobs.get(ticket.id)).toMatchObject({ workspaceCleaned: true, reservation: undefined }),
	);
	expect(f.agents.stopTicket).toHaveBeenLastCalledWith(actor, threads);
	expect(f.cleanup).toHaveBeenCalledOnce();
});

test("manual divergence clears intent, and a pending merge serializes against reset and repeat merge", async () => {
	const f = fixture();
	const ticket = f.create();
	ticket.status = "in-progress";
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "implementation",
		state: "failed",
		mergeAttempts: 0,
		workspaceId: "work",
	});
	f.merges.merge.mockResolvedValueOnce({ status: "rebase" });
	await expect(f.service.mergeIntoMain(actor, ticket.id)).rejects.toThrow("ticket-branch-diverged");
	expect(f.jobs.get(ticket.id)?.manualMergeSha).toBeUndefined();
	expect(ticket.status).toBe("in-progress");
	const { promise, resolve } = Promise.withResolvers<{ status: "merged" }>();
	f.merges.merge.mockReturnValueOnce(promise);
	const merge = f.service.mergeIntoMain(actor, ticket.id);
	await vi.waitFor(() => expect(f.jobs.get(ticket.id)?.manualMergeSha).toBe("b".repeat(40)));
	const reset = expect(f.service.move(actor, ticket, { status: "backlog" })).rejects.toThrow("ticket-conflict");
	const repeat = expect(f.service.mergeIntoMain(actor, ticket.id)).rejects.toThrow("ticket-conflict");
	resolve({ status: "merged" });
	await Promise.all([merge, reset, repeat]);
	expect(f.merges.merge).toHaveBeenCalledTimes(2);
	expect(f.store.save.mock.calls.filter(([, move]) => move?.status === "done")).toHaveLength(1);
});

test("records the squashed main commit on the workflow after automatic and manual merges", async () => {
	const automatic = fixture();
	const ticket = automatic.create();
	automatic.merges.merge.mockResolvedValue({ status: "merged", sha: "e".repeat(40) });
	const implementer = await implement(automatic, ticket);
	automatic.complete(implementer);
	await automatic.service.tick(actor);
	await automatic.service.tick(actor);
	expect(automatic.merges.merge).toHaveBeenCalledOnce();
	expect(await automatic.service.get(actor, ticket.id)).toMatchObject({
		state: "idle",
		resultSha: "b".repeat(40),
		mergedSha: "e".repeat(40),
	});
	const manual = fixture();
	const done = manual.create();
	done.status = "in-progress";
	manual.jobs.set(done.id, {
		ticketId: done.id,
		phase: "implementation",
		state: "failed",
		mergeAttempts: 0,
		workspaceId: "work",
	});
	manual.merges.merge.mockResolvedValue({ status: "merged", sha: "e".repeat(40) });
	await expect(manual.service.mergeIntoMain(actor, done.id)).resolves.toMatchObject({
		sha: "b".repeat(40),
		workflow: { resultSha: "b".repeat(40), mergedSha: "e".repeat(40) },
	});
	expect(manual.jobs.get(done.id)).toMatchObject({ resultSha: "b".repeat(40), mergedSha: "e".repeat(40) });
});

test.each([false, true])("restart reconciles a manual merge intent with landed=%s", async (landed) => {
	const f = fixture();
	const ticket = f.create();
	ticket.status = "in-progress";
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "implementation",
		state: "failed",
		mergeAttempts: 0,
		workspaceId: "work",
	});
	f.merges.merge.mockRejectedValueOnce(new Error("Git response lost"));
	await expect(f.service.mergeIntoMain(actor, ticket.id)).rejects.toThrow("Git response lost");
	expect(f.postMerge).not.toHaveBeenCalled();
	f.merges.isMerged.mockRejectedValueOnce(new Error("Git unavailable")).mockResolvedValue(landed);
	const restarted = f.makeService();
	await restarted.recover(actor);
	expect(f.jobs.get(ticket.id)?.manualMergeSha).toBe("b".repeat(40));
	await restarted.recover(actor);
	await restarted.recover(actor);
	expect(f.jobs.get(ticket.id)?.manualMergeSha).toBeUndefined();
	expect(ticket.status).toBe(landed ? "done" : "in-progress");
	expect(f.merges.merge).toHaveBeenCalledOnce();
	expect(f.store.save.mock.calls.filter(([, move]) => move?.status === "done")).toHaveLength(landed ? 1 : 0);
	expect(f.postMerge).toHaveBeenCalledTimes(landed ? 1 : 0);
	if (landed) expect(f.postMerge).toHaveBeenCalledWith(actor, ticket.id, "work", "b".repeat(40), projectId);
});

test("Ready requires a first ready repository and dispatch revalidates it", async () => {
	const f = fixture();
	const ticket = f.create();
	ticket.projectId = null;
	await expect(f.service.move(actor, ticket, { status: "todo" })).rejects.toThrow("ticket-conflict");
	expect(f.jobs.size).toBe(0);
	ticket.projectId = projectId;
	f.agents.assertRepositoryReady.mockRejectedValueOnce(new Error("Repository unavailable"));
	await expect(f.service.move(actor, ticket, { status: "todo" })).rejects.toThrow("ticket-conflict");
	await f.service.move(actor, ticket, { status: "todo" });
	f.agents.assertRepositoryReady.mockRejectedValueOnce(new Error("Repository unavailable"));
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("setup-failed");
	expect(f.agents.createTicketThread).not.toHaveBeenCalled();
});

test("unclaimed Ready returns while paused and revalidates edited scope", async () => {
	let paused = true;
	const f = fixture(() => (paused ? "paused" : "running"));
	const ticket = f.create();
	ticket.epicId = "EPIC-1";
	ticket.executionSettings = { permissions: "full-access" };
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	expect(f.agents.createTicketThread).not.toHaveBeenCalled();
	expect(await f.service.capabilities(actor, ticket)).toEqual({ canReturnToBacklog: true });
	await f.service.move(actor, ticket, { status: "backlog" });
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "planning", state: "idle" });
	expect(ticket).toMatchObject({ epicId: "EPIC-1", executionSettings: { permissions: "full-access" } });
	const firstProject = "123e4567-e89b-42d3-a456-426614174099";
	await f.service.update(actor, ticket.id, {
		title: "Updated scope",
		description: "New description",
		projectId: firstProject,
		epicId: null,
	});
	f.agents.assertRepositoryReady.mockRejectedValueOnce(new Error("Unavailable"));
	await expect(f.service.move(actor, ticket, { status: "todo" })).rejects.toThrow("ticket-conflict");
	await f.service.move(actor, ticket, { status: "todo" });
	paused = false;
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.executionRepositoryId).toBe(firstProject);
	expect(f.agents.createTicketThread).toHaveBeenCalledWith(
		actor,
		firstProject,
		`${ticket.id} planning`,
		undefined,
		expect.any(Function),
		undefined,
		"planning",
		expect.objectContaining({ ticketId: ticket.id }),
	);
	expect(f.agents.dispatch.mock.calls[0]?.[2]).toContain("Updated scope");
});

test("return winning serialization prevents a concurrent scheduler dispatch", async () => {
	const f = fixture();
	const ticket = f.create();
	let release!: () => void;
	let entered!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	f.agents.catalogOptions.mockImplementationOnce(async () => {
		entered();
		await held;
		return { models: [], skills: [] };
	});
	const blocker = f.service.settings(actor, ticket, {});
	await started;
	const ready = f.service.move(actor, { ...ticket }, { status: "todo" });
	const returning = f.service.move(actor, { ...ticket }, { status: "backlog" });
	const ticking = f.service.tick(actor);
	release();
	await Promise.all([blocker, ready, returning, ticking]);
	expect(ticket.status).toBe("backlog");
	expect(f.agents.createTicketThread).not.toHaveBeenCalled();
});

test.each(["success", "setup-failure", "capacity"] as const)(
	"pickup racing return rechecks eligibility after %s",
	async (outcome) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.move(actor, ticket, { status: "todo" });
		const stale = { ...ticket };
		let release!: () => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const original = f.agents.createTicketThread.getMockImplementation()!;
		f.agents.createTicketThread.mockImplementationOnce(async (...args) => {
			entered();
			await held;
			if (outcome === "setup-failure") throw new Error("Setup failed");
			if (outcome === "capacity") throw new AgentError("agent-capacity");
			return original(...args);
		});
		const ticking = f.service.tick(actor);
		await started;
		expect(await f.service.capabilities(actor, stale)).toEqual({ canReturnToBacklog: true });
		const returning = f.service.move(actor, stale, { status: "backlog" });
		release();
		await ticking;
		await returning;
		await f.service.recover(actor, ticket.id);
		expect(ticket.status).toBe("backlog");
	},
);

test("return eligibility covers recorded execution context and later workflow states", async () => {
	const f = fixture();
	const ticket = f.create();
	ticket.status = "todo";
	const base: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	for (const context of [
		{ executionRepositoryId: projectId },
		{ workspaceId: projectId },
		{ plannerId: projectId },
		{ implementerId: projectId },
		{ turnId: "turn" },
		{ previousTurnId: "turn" },
		{ state: "setup-failed" },
		{ state: "failed" },
		{ state: "running" },
		{ state: "dispatching" },
		{ state: "uncertain" },
		{ state: "merge-queued" },
		{ phase: "implementation" },
	] as Partial<TicketWorkflowRecord>[]) {
		ticket.status = "todo";
		f.jobs.set(ticket.id, { ...base, ...context });
		expect(await f.service.capabilities(actor, ticket)).toEqual({ canReturnToBacklog: true });
		await f.service.move(actor, ticket, { status: "backlog" });
		await f.service.recover(actor, ticket.id);
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "idle", phase: "planning" });
	}
});

test.each(["planning", "implementation", "review", "rebase"] as const)(
	"abandon %s, wait for settlement, retry cleanup and ignore late results",
	async (phase) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		const original = f.jobs.get(ticket.id)!;
		f.jobs.set(ticket.id, {
			...original,
			phase,
			plan: { revision: 2, text: "Saved plan" },
			approvedRevision: 2,
			message: "Feedback",
			resultSha: "b".repeat(40),
			mergeAttempts: 3,
		});
		f.agents.stopTicket.mockResolvedValue(false);
		await f.service.move(actor, ticket, { status: "backlog" });
		await f.service.recover(actor, ticket.id);
		expect(await f.service.get(actor, ticket.id)).toMatchObject({
			state: "resetting",
			resetStage: "stopping",
			plan: { text: "Saved plan" },
		});
		expect(await f.service.get(actor, ticket.id)).not.toHaveProperty("abandonment");
		expect(f.cleanupAbandoned).not.toHaveBeenCalled();
		await expect(f.service.clearPlan(actor, ticket)).rejects.toThrow("ticket-conflict");
		await expect(f.service.move(actor, ticket, { status: "todo" })).rejects.toThrow("ticket-conflict");
		await expect(f.service.message(actor, ticket, "late feedback")).rejects.toThrow("ticket-conflict");
		f.complete(original.plannerId!, "Late plan");
		f.agents.stopTicket.mockResolvedValue(true);
		f.cleanupAbandoned.mockRejectedValueOnce(new Error("Disk busy"));
		await f.service.recover(actor, ticket.id);
		expect(await f.service.get(actor, ticket.id)).toMatchObject({
			state: "resetting",
			resetStage: "cleanup",
			resetError: expect.any(String),
		});
		await f.service.recover(actor, ticket.id);
		expect(f.jobs.get(ticket.id)).toEqual({
			ticketId: ticket.id,
			plan: { revision: 2, text: "Saved plan", sourceThreadId: original.plannerId },
			mergeAttempts: 0,
			phase: "planning",
			approvedRevision: undefined,
			state: "idle",
		});
		expect(f.merges.merge).not.toHaveBeenCalled();
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", state: "running", approvedRevision: 2 });
		expect(f.agents.createTicketThread).toHaveBeenLastCalledWith(
			actor,
			projectId,
			`${ticket.id} implementation`,
			undefined,
			expect.any(Function),
			undefined,
			"implementation",
			expect.objectContaining({ ticketId: ticket.id }),
		);
		expect(f.jobs.get(ticket.id)?.workspaceId).not.toBe(original.workspaceId);
		expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("Saved plan");
	},
);

test("clear plan is idempotent and restarts planning with current scope", async () => {
	const f = fixture();
	const ticket = f.create();
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "planning",
		state: "idle",
		mergeAttempts: 0,
		plan: { revision: 1, text: "Old plan" },
		approvedRevision: 1,
	});
	await expect(f.service.clearPlan({ username: "outsider" }, ticket)).rejects.toThrow("Access denied");
	await f.service.clearPlan(actor, ticket);
	await f.service.clearPlan(actor, ticket);
	await f.service.update(actor, ticket.id, {
		title: "New scope",
		description: "Current description",
		projectId,
	});
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.phase).toBe("planning");
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("New scope. Current description");
	await expect(f.service.clearPlan(actor, ticket)).rejects.toThrow("ticket-conflict");
});

test.each(["stopping", "cleanup"] as const)(
	"startup resumes abandonment in %s without replaying agents",
	async (stage) => {
		const f = fixture();
		const ticket = f.create();
		f.jobs.set(ticket.id, {
			ticketId: ticket.id,
			state: "resetting",
			phase: "planning",
			mergeAttempts: 0,
			plan: { revision: 1, text: "Retained" },
			resetStage: stage,
			abandonment: { workspaceId: "old-workspace", plannerId: "old-planner" },
		});
		const restarted = f.makeService();
		await restarted.recover(actor, ticket.id);
		expect(f.agents.stopTicket).toHaveBeenCalledTimes(stage === "stopping" ? 1 : 0);
		expect(f.cleanupAbandoned).toHaveBeenCalledWith(actor, "old-workspace");
		expect(f.jobs.get(ticket.id)).toMatchObject({ state: "idle", plan: { text: "Retained" } });
		expect(f.agents.dispatch).not.toHaveBeenCalled();
	},
);

test("delayed termination does not hold workflow serialization or dispatch unrelated tickets", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const stop = Promise.withResolvers<boolean>();
	f.agents.stopTicket.mockReturnValue(stop.promise);
	await f.service.move(actor, ticket, { status: "backlog" });
	const other = f.create("TASK-2");
	await f.service.move(actor, other, { status: "todo" });
	await f.service.tick(actor);
	expect(f.jobs.get(other.id)?.state).toBe("running");
	expect(f.jobs.get(ticket.id)?.state).toBe("resetting");
	await f.service.move(actor, ticket, { status: "backlog" });
	expect(f.agents.stopTicket).toHaveBeenCalledTimes(1);
	stop.resolve(true);
	await f.service.recover(actor, ticket.id);
	expect(f.jobs.get(ticket.id)?.state).toBe("idle");
});

test("return cancels a queued merge, but rejects a merge that already completed", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	f.jobs.set(ticket.id, { ...job, phase: "implementation", state: "merge-queued", resultSha: "b".repeat(40) });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.recover(actor, ticket.id);
	expect(f.merges.merge).not.toHaveBeenCalled();
	ticket.status = "in-progress";
	f.jobs.set(ticket.id, { ...job, phase: "implementation", state: "merge-queued", resultSha: "b".repeat(40) });
	const stale = { ...ticket };
	await f.service.tick(actor);
	await expect(f.service.move(actor, stale, { status: "backlog" })).rejects.toThrow("ticket-conflict");
	expect(ticket.status).toBe("done");
});

test("scheduler ticks retry failed Backlog abandonment without blocking dispatch", async () => {
	const f = fixture();
	const ticket = f.create();
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		state: "resetting",
		phase: "planning",
		mergeAttempts: 0,
		resetStage: "cleanup",
		abandonment: { workspaceId: "old-workspace" },
	});
	f.cleanupAbandoned.mockRejectedValueOnce(new Error("Busy"));
	await f.service.recover(actor, ticket.id);
	expect(f.jobs.get(ticket.id)?.resetError).toBeDefined();
	await f.service.tick(actor);
	await vi.waitFor(() => expect(f.jobs.get(ticket.id)?.state).toBe("idle"));
	expect(f.cleanupAbandoned).toHaveBeenCalledTimes(2);
});

test("return recovers an already applied Git merge before moving the ticket", async () => {
	const f = fixture();
	const ticket = f.create();
	ticket.status = "in-progress";
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "implementation",
		state: "merge-queued",
		mergeAttempts: 0,
		workspaceId: "workspace",
		resultSha: "b".repeat(40),
	});
	f.merges.isMerged.mockResolvedValue(true);
	await expect(f.service.move(actor, ticket, { status: "backlog" })).rejects.toThrow("ticket-conflict");
	expect(ticket.status).toBe("done");
	expect(f.agents.stopTicket).not.toHaveBeenCalled();
	expect(f.cleanupAbandoned).not.toHaveBeenCalled();
});

test("reset recovery proves merged state with the recorded squash SHA when present", async () => {
	const f = fixture();
	const ticket = f.create();
	ticket.status = "in-progress";
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "implementation",
		state: "merge-queued",
		mergeAttempts: 0,
		workspaceId: "workspace",
		resultSha: "b".repeat(40),
		mergedSha: "e".repeat(40),
	});
	f.merges.isMerged.mockResolvedValue(true);
	await expect(f.service.move(actor, ticket, { status: "backlog" })).rejects.toThrow("ticket-conflict");
	expect(f.merges.isMerged).toHaveBeenCalledWith(actor, "workspace", "e".repeat(40), undefined);
	expect(ticket.status).toBe("done");
});

test("execution records the first reference and reuses it and its workspace for implementation", async () => {
	const f = fixture();
	const ticket = f.create();
	const first = "123e4567-e89b-42d3-a456-426614174099";
	ticket.projectId = first;
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	expect(job.executionRepositoryId).toBe(first);
	expect(f.agents.createTicketThread).toHaveBeenCalledWith(
		actor,
		first,
		`${ticket.id} planning`,
		undefined,
		expect.any(Function),
		undefined,
		"planning",
		expect.objectContaining({ ticketId: ticket.id }),
	);
	f.complete(job.plannerId!, "# Plan");
	await f.service.tick(actor);
	await f.service.approve(actor, f.tickets.get(ticket.id)!, 1);
	// Recovery and later phases use the recorded context even if references change underneath them.
	f.tickets.get(ticket.id)!.projectId = projectId;
	await f.service.recover(actor, ticket.id);
	await f.service.tick(actor);
	expect(f.agents.createTicketThread).toHaveBeenLastCalledWith(
		actor,
		first,
		`${ticket.id} implementation`,
		job.workspaceId,
		expect.any(Function),
		undefined,
		"implementation",
		expect.objectContaining({ ticketId: ticket.id }),
	);
	expect(f.jobs.get(ticket.id)?.workspaceId).toBe(job.workspaceId);
	await expect(f.service.update(actor, ticket.id, { title: "Locked", description: "", projectId })).rejects.toThrow(
		"ticket-conflict",
	);
});

test("ticket settings validate before saving and each phase snapshots the current selection", async () => {
	const f = fixture();
	const ticket = f.create();
	const settings = { model: "test-model", reasoningEffort: "high", permissions: "full-access" } as const;
	await expect(f.service.settings({ username: "other" }, ticket, settings)).rejects.toThrow();
	await expect(f.service.settings(actor, ticket, { model: "invented" })).rejects.toThrow("unsupported-settings");
	await expect(
		f.service.settings(actor, ticket, { model: "test-model", reasoningEffort: "invented" }),
	).rejects.toThrow("unsupported-settings");
	await f.service.settings(actor, ticket, settings);
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls[0]?.[5]).toEqual(settings);
	await f.service.options(actor, ticket.id);
	expect(f.agents.catalogOptions).toHaveBeenLastCalledWith(actor, f.jobs.get(ticket.id)?.plannerId);
	await expect(f.service.settings(actor, ticket, {})).rejects.toThrow("ticket-conflict");
	expect(f.agents.dispatch.mock.calls[0]?.[5]).toEqual(settings);
	f.complete(f.jobs.get(ticket.id)!.plannerId!, "# Plan");
	await f.service.tick(actor);
	await f.service.approve(actor, f.tickets.get(ticket.id)!, 1);
	await f.service.options(actor, ticket.id);
	expect(f.agents.catalogOptions).toHaveBeenLastCalledWith(actor, undefined);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls[1]?.[5]).toEqual(settings);
	await expect(f.service.settings(actor, ticket, settings)).rejects.toThrow("ticket-conflict");
	const job = f.jobs.get(ticket.id)!;
	await f.service.message(actor, f.tickets.get(ticket.id)!, "Steer", job.turnId);
	expect(f.agents.dispatch.mock.calls[1]?.[5]).toEqual(settings);
	expect(f.agents.steer).toHaveBeenCalledWith(actor, job.implementerId, job.turnId, "Steer");
});

test("board summary maps execution and attention, checking only the current running agent", async () => {
	const { service, jobs, create, agents } = fixture();
	const ticket = create();
	const base: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	for (const state of [
		"queued",
		"dispatching",
		"idle",
		"setup-failed",
		"failed",
		"uncertain",
		"merge-queued",
	] as const) {
		jobs.set(ticket.id, { ...base, state });
		const flags = (await service.boardSummary(actor)).get(ticket.id);
		expect(flags).toEqual(
			state === "queued"
				? { agentStatus: "queued" }
				: state === "dispatching"
					? { agentStatus: "working" }
					: ["setup-failed", "failed", "uncertain"].includes(state)
						? { needsAttention: true }
						: {},
		);
	}
	for (const phase of ["planning", "implementation", "rebase"] as const) {
		jobs.set(ticket.id, { ...base, phase, state: "running", plannerId: "planner", implementerId: "implementer" });
		for (const status of ["running", "waiting"] as const) {
			agents.get.mockResolvedValueOnce({ thread: { status } } as AgentView);
			expect((await service.boardSummary(actor)).get(ticket.id)).toEqual(
				status === "waiting" ? { needsAttention: true } : { agentStatus: "working" },
			);
			expect(agents.get).toHaveBeenLastCalledWith(actor, phase === "planning" ? "planner" : "implementer");
		}
	}
	agents.get.mockRejectedValueOnce(new Error("offline"));
	expect((await service.boardSummary(actor)).get(ticket.id)).toEqual({ needsAttention: true });
	for (const phase of ["planning", "review"] as const) {
		jobs.set(ticket.id, { ...base, phase, state: "idle", plan: { revision: 1, text: "Plan" } });
		expect((await service.boardSummary(actor)).get(ticket.id)).toEqual({ needsAttention: true });
	}
	await expect(service.boardSummary({ username: "guest" })).rejects.toThrow("Access denied");
});

test("board shows working during thread setup and preserves setup failure attention", async () => {
	const { service, create, agents } = fixture();
	const ticket = create();
	await service.move(actor, ticket, { status: "todo" });
	let failSetup = () => {};
	const setup = new Promise<never>((_resolve, reject) => {
		failSetup = () => reject(new Error("setup failed"));
	});
	let started = () => {};
	const starting = new Promise<void>((resolve) => {
		started = resolve;
	});
	agents.createTicketThread.mockImplementationOnce(() => {
		started();
		return setup;
	});
	const tick = service.tick(actor);
	await starting;
	expect((await service.boardSummary(actor)).get(ticket.id)).toEqual({ agentStatus: "working" });
	failSetup();
	await tick;
	expect((await service.boardSummary(actor)).get(ticket.id)).toEqual({ needsAttention: true });
});

test.each(["implementation", "rebase"] as const)(
	"%s steering serializes with completion/merge and retains turn and slot accounting",
	async (phase) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		let job = f.jobs.get(ticket.id)!;
		await expect(f.service.message(actor, ticket, "Feedback", job.turnId)).rejects.toThrow("ticket-conflict");
		f.complete(job.plannerId!, "Implement tests");
		await f.service.tick(actor);
		await f.service.approve(actor, ticket, 1);
		await f.service.tick(actor);
		job = structuredClone(f.jobs.get(ticket.id)!);
		job.phase = phase;
		job.context = { stage: "work", prompt: "Original assignment ".repeat(1000) };
		f.jobs.set(ticket.id, structuredClone(job));
		await expect(f.service.message({ username: "stranger" }, ticket, "Feedback", job.turnId)).rejects.toThrow();
		await expect(f.service.message(actor, ticket, "Feedback", "stale")).rejects.toThrow("ticket-conflict");
		await f.service.message(actor, ticket, "  Focus on tests\n", job.turnId);
		expect(f.agents.steer.mock.calls).toEqual([[actor, job.implementerId, job.turnId, "Focus on tests"]]);
		expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
		expect(f.jobs.get(ticket.id)).toEqual(job);
		expect(f.pool.activeIds()).toEqual([job.implementerId]);
		f.agents.steer.mockRejectedValueOnce(new Error("Transport lost"));
		await expect(f.service.message(actor, ticket, "Feedback", job.turnId)).rejects.toThrow("Transport lost");
		expect(f.jobs.get(ticket.id)).toEqual(job);
		expect(f.agents.steer).toHaveBeenCalledTimes(2);
		let release = () => {};
		f.agents.steer.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return structuredClone(f.views.get(job.implementerId!)!);
		});
		const send = f.service.message(actor, ticket, "Before completion", job.turnId);
		await vi.waitFor(() => expect(f.agents.steer).toHaveBeenCalledTimes(3));
		f.complete(job.implementerId!);
		const completion = f.service.tick(actor);
		expect(f.jobs.get(ticket.id)?.state).toBe("running");
		release();
		await send;
		await completion;
		expect(f.jobs.get(ticket.id)?.state).toBe("merge-queued");
		await expect(f.service.message(actor, ticket, "Too late", job.turnId)).rejects.toThrow("ticket-conflict");
		await expect(f.service.message(actor, ticket, "Too late")).rejects.toThrow("ticket-conflict");
		await f.service.tick(actor);
		await expect(f.service.message(actor, ticket, "After merge", job.turnId)).rejects.toThrow("ticket-conflict");
		expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
	},
);

test("archiving serializes with ticket execution and preserves workflow history", async () => {
	const f = fixture();
	const queued = f.create();
	const running = f.create("TASK-2");
	const archivedAt = "2026-11-04T00:00:00.000Z";
	await f.service.move(actor, queued, { status: "todo" });
	const queuedWorkflow = await f.service.get(actor, queued.id);
	await f.service.move(actor, running, { status: "todo" });
	await Promise.all([f.service.archive(actor, queued, archivedAt), f.service.tick(actor)]);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(1);
	expect(await f.service.get(actor, queued.id)).toEqual(queuedWorkflow);
	await expect(f.service.recover(actor, queued.id)).rejects.toThrow("ticket-conflict");
	await expect(f.service.archive(actor, running, archivedAt)).rejects.toThrow("ticket-conflict");
	expect(f.tickets.get(running.id)?.archivedAt).toBeUndefined();
	const current = await f.service.get(actor, running.id);
	expect(current.state).toBe("running");
	f.complete(current.plannerId!, "Implement search");
	await f.service.tick(actor);
	const idle = await f.service.get(actor, running.id);
	expect(idle).toMatchObject({ state: "idle", plan: { revision: 1 } });
	await f.service.archive(actor, running, archivedAt);
	await expect(f.service.approve(actor, running, 1)).rejects.toThrow("ticket-conflict");
	expect(await f.service.get(actor, running.id)).toEqual(idle);
});

test("planning starts in progress and approves only the displayed revision", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	expect(f.wake).toHaveBeenCalledOnce();
	await f.service.tick(actor);
	expect(ticket.status).toBe("in-progress");
	const planning = f.jobs.get(ticket.id)!;
	expect(planning).toMatchObject({ phase: "planning", state: "running", baseSha: "a".repeat(40) });
	const planner = planning.plannerId!;
	f.complete(planner, "# Plan");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.plan).toMatchObject({ revision: 1, structured: { subtasks: [{ number: 1 }] } });
	await f.service.message(actor, ticket, "Include filtering");
	await expect(f.service.approve(actor, ticket, 1)).rejects.toThrow("ticket-conflict");
	await f.service.tick(actor);
	await expect(f.service.approve(actor, ticket, 1)).rejects.toThrow("ticket-conflict");
	expect(f.agents.dispatch.mock.calls.at(-1)?.[1]).toBe(planner);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toMatch(/^Include filtering/);
	f.complete(planner, "# Revised plan");
	await f.service.tick(actor);
	await expect(f.service.approve(actor, ticket, 1)).rejects.toThrow("ticket-conflict");
	const revisedPlan = f.jobs.get(ticket.id)!.plan;
	await f.service.approve(actor, ticket, 2);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		plan: revisedPlan,
		approvedRevision: 2,
		phase: "implementation",
		state: "queued",
	});
	await f.service.tick(actor);
	const implementation = f.jobs.get(ticket.id)!;
	expect(implementation).toMatchObject({
		approvedRevision: 2,
		phase: "implementation",
		state: "running",
		workspaceId: planning.workspaceId,
	});
	expect(implementation.implementerId).not.toBe(planner);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("# Revised plan");
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).not.toContain("FORGE_RESULT");
});

const fullPlan =
	"## Goals\nGoal\n\n## Scope\nScope\n\n## Decisions\nDecision\n\n## Acceptance criteria\nCriteria\n\n## Tests\nTests";
const subtaskPlan = `${fullPlan}\n\n## Ordered subtasks\n### 1. First\n- Files: a\n- Dependencies: None\n- Expected changes: First\n- Exclusions: None\n- Completion criteria: Done\n### 2. Second\n- Files: b\n- Dependencies: 1\n- Expected changes: Second\n- Exclusions: None\n- Completion criteria: Done`;
const implementationDispatches = (f: ReturnType<typeof fixture>) =>
	f.agents.dispatch.mock.calls.filter((call) => call[3]?.phase === "implementation");

const autoApproveCases: [string, TicketExecutionSettings, string][] = [
	["default planning workflow", { autoApprovePlan: true }, subtaskPlan],
	["planner-implementer", { workflowPreset: "planner-implementer", autoApprovePlan: true }, fullPlan],
	["planner-subtasks", { workflowPreset: "planner-subtasks", autoApprovePlan: true }, subtaskPlan],
];

test.each(autoApproveCases)("%s auto-approves a valid proposal", async (_name, settings, text) => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, settings);
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const planner = f.jobs.get(ticket.id)!.plannerId!;
	f.agents.plan.mockResolvedValueOnce(text);
	f.complete(planner);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		phase: "implementation",
		state: "queued",
		approvedRevision: 1,
		plan: { revision: 1 },
	});
	expect(f.jobs.get(ticket.id)?.reservation).toBeUndefined();
	expect(f.jobs.get(ticket.id)?.message).toBeUndefined();
	// Repeated ticks keep a single approval and a single initial implementation dispatch.
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(implementationDispatches(f)).toHaveLength(1);
	expect(f.jobs.get(ticket.id)?.plan).toMatchObject({ revision: 1 });
	const implementation = f.jobs.get(ticket.id)!;
	expect(implementation).toMatchObject({ phase: "implementation", approvedRevision: 1, state: "running" });
	expect(implementation.implementerId).not.toBe(planner);
	const prompt = implementationDispatches(f)[0]![2];
	if (settings.workflowPreset !== "planner-implementer") {
		expect(prompt).toContain("only subtask 1: First");
		expect(prompt).toContain(fullPlan);
		expect(prompt).not.toContain("## Ordered subtasks");
	} else {
		expect(prompt).toMatch(/## Goals\nGoal[\s\S]*## Tests\nTests/);
	}
});

test.each([
	["disabled", { autoApprovePlan: false }],
	["omitted", {}],
] as const)("auto-approval %s keeps manual review", async (_name, settings) => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, settings);
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const planner = f.jobs.get(ticket.id)!.plannerId!;
	f.agents.plan.mockResolvedValueOnce(subtaskPlan);
	f.complete(planner);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "planning", state: "idle", plan: { revision: 1 } });
	expect(f.jobs.get(ticket.id)?.approvedRevision).toBeUndefined();
	expect(implementationDispatches(f)).toHaveLength(0);
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", state: "running", approvedRevision: 1 });
	expect(implementationDispatches(f)).toHaveLength(1);
});

test("the default workflow rejects a five-section proposal until ordered subtasks arrive", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const planner = f.jobs.get(ticket.id)!.plannerId!;
	f.agents.plan.mockResolvedValueOnce(fullPlan);
	f.complete(planner);
	await f.service.tick(actor);
	// A five-section proposal without ordered subtasks fails planning under the default.
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "planning", state: "failed" });
	expect(f.jobs.get(ticket.id)?.plan).toBeUndefined();
	expect(implementationDispatches(f)).toHaveLength(0);
	// Owner feedback keeps the same pinned thread and the ordered proposal awaits manual review.
	await f.service.message(actor, ticket, "Add ordered subtasks");
	await f.service.tick(actor);
	f.agents.plan.mockResolvedValueOnce(subtaskPlan);
	f.complete(planner);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "planning", state: "idle", plan: { revision: 1 } });
	expect(f.jobs.get(ticket.id)?.approvedRevision).toBeUndefined();
	expect(implementationDispatches(f)).toHaveLength(0);
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", state: "running", approvedRevision: 1 });
	expect(implementationDispatches(f)).toHaveLength(1);
	expect(implementationDispatches(f)[0]![2]).toContain("only subtask 1: First");
});

test("a saved five-section plan remains dispatchable in full under the default", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	const structured = parseTicketPlan(fullPlan)!;
	expect(structured.subtasks).toHaveLength(0);
	f.jobs.set(ticket.id, { ...job, state: "idle", plan: { revision: 1, text: fullPlan, structured } });
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("## Tests");
	expect(implementationDispatches(f)).toHaveLength(1);
});

test("auto-approval keeps the failure path for missing or preset-incompatible plans", async () => {
	const missing = fixture();
	const absent = missing.create();
	await missing.service.settings(actor, absent, { autoApprovePlan: true });
	await missing.service.move(actor, absent, { status: "todo" });
	await missing.service.tick(actor);
	missing.complete(missing.jobs.get(absent.id)!.plannerId!);
	await missing.service.tick(actor);
	expect(missing.jobs.get(absent.id)).toMatchObject({ phase: "planning", state: "failed" });
	expect(missing.jobs.get(absent.id)?.plan).toBeUndefined();
	expect(implementationDispatches(missing)).toHaveLength(0);
	const incompatible = fixture();
	const plan = incompatible.create();
	await incompatible.service.settings(actor, plan, { workflowPreset: "planner-implementer", autoApprovePlan: true });
	await incompatible.service.move(actor, plan, { status: "todo" });
	await incompatible.service.tick(actor);
	incompatible.agents.plan.mockResolvedValueOnce(subtaskPlan);
	incompatible.complete(incompatible.jobs.get(plan.id)!.plannerId!);
	await incompatible.service.tick(actor);
	expect(incompatible.jobs.get(plan.id)).toMatchObject({ phase: "planning", state: "failed" });
	expect(incompatible.jobs.get(plan.id)?.approvedRevision).toBeUndefined();
	expect(implementationDispatches(incompatible)).toHaveLength(0);
});

test("planner completion during recovery auto-approves through observe", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { autoApprovePlan: true });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.complete(f.jobs.get(ticket.id)!.plannerId!, "# Recovered plan");
	await f.makeService().recover(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		phase: "implementation",
		state: "queued",
		approvedRevision: 1,
		plan: { revision: 1 },
	});
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "implementation", state: "running", approvedRevision: 1 });
	expect(implementationDispatches(f)).toHaveLength(1);
});
test("legacy Markdown plans approve and dispatch unchanged", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	const text = "# Legacy plan\n\nOriginal **Markdown**.";
	f.jobs.set(ticket.id, { ...job, state: "idle", plan: { revision: 1, text } });
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain(text);
});

test("invalid planning output retains the last revision and allows correction on the same thread", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const planner = f.jobs.get(ticket.id)!.plannerId!;
	f.agents.plan.mockResolvedValueOnce("invalid");
	f.complete(planner, "First");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("failed");
	expect(f.jobs.get(ticket.id)?.plan).toBeUndefined();
	await f.service.message(actor, ticket, "Correct the format");
	await f.service.tick(actor);
	f.complete(planner, "First");
	await f.service.tick(actor);
	const first = f.jobs.get(ticket.id)!.plan;
	expect(first).toMatchObject({ revision: 1, structured: { subtasks: [{ number: 1 }] } });
	await f.service.message(actor, ticket, "Revise", undefined, 1);
	await f.service.tick(actor);
	f.agents.plan.mockResolvedValueOnce("invalid follow-up");
	f.complete(planner, "Second");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", plan: first, plannerId: planner });
	await f.service.message(actor, ticket, "Fix it", undefined, 1);
	await f.service.tick(actor);
	f.complete(planner, "Second");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ plannerId: planner, plan: { revision: 2 } });
	await expect(f.service.approve(actor, ticket, 1)).rejects.toThrow("ticket-conflict");
	await f.service.approve(actor, ticket, 2);
	await f.service.tick(actor);
	// The default Planner + subtasks workflow dispatches the first subtask with plan context.
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("Implement only subtask 1: Work");
});

test("a failed feedback revision leaves the prior plan approvable", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const planner = f.jobs.get(ticket.id)!.plannerId!;
	f.complete(planner, "First");
	await f.service.tick(actor);
	await f.service.message(actor, ticket, "Revise", undefined, 1);
	await f.service.tick(actor);
	f.agents.plan.mockResolvedValueOnce("invalid");
	f.complete(planner, "Second");
	await f.service.tick(actor);
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("approved plan");
});

test("planner-implementer accepts a five-section plan and sends it in full", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { workflowPreset: "planner-implementer" });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const planner = f.jobs.get(ticket.id)!.plannerId!;
	const text =
		"## Goals\nGoal\n## Scope\nScope\n## Decisions\nDecision\n## Acceptance criteria\nCriteria\n## Tests\nTests";
	f.agents.plan.mockResolvedValueOnce(text);
	f.complete(planner, "Plan");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.plan?.structured?.subtasks).toEqual([]);
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toMatch(/## Goals\nGoal[\s\S]*## Tests\nTests/);
});

test("ordered subtasks recover a bounded checkpoint completion summary and retain it through retry", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.settings(actor, ticket, { workflowPreset: "planner-subtasks" });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const planner = f.jobs.get(ticket.id)!.plannerId!;
	const overallPlan =
		"## Goals\nGoal\n\n## Scope\nScope\n\n## Decisions\nDecision\n\n## Acceptance criteria\nCriteria\n\n## Tests\nTests";
	const text = `${overallPlan}\n\n## Ordered subtasks\n### 1. First\n- Files: a\n- Dependencies: None\n- Expected changes: First\n- Exclusions: None\n- Completion criteria: Done\n### 2. Second\n- Files: b\n- Dependencies: 1\n- Expected changes: Second\n- Exclusions: None\n- Completion criteria: Done`;
	f.agents.plan.mockResolvedValueOnce(text);
	f.complete(planner, "Plan");
	await f.service.tick(actor);
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	const first = f.jobs.get(ticket.id)!.implementerId!;
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("only subtask 1: First");
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain(overallPlan);
	expect(f.agents.dispatch.mock.lastCall?.[2]).not.toMatch(/## Ordered subtasks|Second/);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("summary is required");
	f.agents.contextSample.mockResolvedValue({ used: 96000, peak: 96000, max: 128000, crossed: true });
	await f.service.tick(actor);
	f.complete(first);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.lastCall?.[1]).toBe(first);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("summary is required");
	expect(f.jobs.get(ticket.id)?.reportRetrySourceTurnId).toBeDefined();
	const summary = "x".repeat(8000);
	f.agents.finalAnswer.mockResolvedValueOnce(JSON.stringify({ status: "complete", summary: ` ${summary}extra ` }));
	f.complete(first);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "queued",
		subtaskIndex: 1,
		context: { previousSubtaskSummary: summary },
	});
	expect(f.jobs.get(ticket.id)?.context?.handover).toBeUndefined();
	expect(f.merges.merge).not.toHaveBeenCalled();
	const queued = f.jobs.get(ticket.id)!;
	queued.context = ticketWorkflowRecordSchema.shape.context.parse(
		JSON.parse(JSON.stringify({ ...queued.context, prompt: text })),
	);
	await f.makeService().tick(actor);
	const initialSecond = f.jobs.get(ticket.id)!.implementerId!;
	expect(initialSecond).not.toBe(first);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("only subtask 2: Second");
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain(overallPlan);
	expect(f.agents.dispatch.mock.lastCall?.[2]).not.toMatch(/## Ordered subtasks|First/);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain(`Previous subtask summary:\n${summary}\n\n`);
	f.agents.contextSample.mockResolvedValue({ used: 127000, peak: 127000, max: 128000, crossed: true });
	await f.service.tick(actor);
	f.agents.finalAnswer.mockResolvedValueOnce(undefined);
	f.complete(initialSecond);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "failed", contextFailure: "headroom" });
	f.jobs.get(ticket.id)!.context!.prompt = text;
	await f.service.message(actor, ticket, "  Recover the second subtask  ");
	await f.makeService().tick(actor);
	const second = f.jobs.get(ticket.id)!.implementerId!;
	expect(second).not.toBe(initialSecond);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toBe(
		[
			"The approved plan below describes the overall project. Your assigned subtask is one part of that project. Use the plan as context for your assignment.",
			overallPlan,
			"## Assigned subtask",
			"Implement only subtask 2: Second. Keep all changes within this subtask’s scope and commit them on this branch.",
			"- Files: b\n- Dependencies: 1\n- Expected changes: Second\n- Exclusions: None\n- Completion criteria: Done",
			"The previous run may have left partial work in this worktree. Inspect the current changes and commits before continuing.",
			"Recovery instruction:\nRecover the second subtask",
			`Previous subtask summary:\n${summary}`,
			ticketCompletionInstructions(),
		].join("\n\n"),
	);
	f.agents.contextSample.mockResolvedValue({ used: 1000, peak: 1000, max: 128000, crossed: false });
	f.agents.finalAnswer.mockResolvedValueOnce('{"status":"incomplete","remaining":"Finish verification"}');
	f.complete(second);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", subtaskIndex: 1 });
	await f.makeService().tick(actor);
	expect(f.agents.dispatch.mock.lastCall?.[1]).toBe(second);
	expect(f.agents.dispatch.mock.lastCall?.[2]).toContain("You’ve made a start");
	f.complete(second);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("merge-queued");
	expect(f.jobs.get(ticket.id)?.context).toBeUndefined();
});

const implement = async (f: ReturnType<typeof fixture>, ticket: Ticket) => {
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.complete(f.jobs.get(ticket.id)!.plannerId!, "# Plan");
	await f.service.tick(actor);
	await f.service.approve(actor, ticket, 1);
	await f.service.tick(actor);
	return f.jobs.get(ticket.id)!.implementerId!;
};

test.each(["chat", "ticket"] as const)(
	"the last provider slot goes to the %s that enters admission first",
	async (first) => {
		let claims = 0;
		const entered = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const countClaims = vi.fn(async () => {
			entered.resolve();
			await gate.promise;
			return claims;
		});
		const f = namedFixture(undefined, undefined, countClaims);
		const agent = await f.addAgent("Planner");
		const ticket = f.create();
		await f.ready(ticket, agent);
		const check = providerCapacityCheck(f.store, { countClaims });
		const chat = () =>
			f.service.serialize(async () => {
				if (!(await check(f.planner.id, 1))) return false;
				claims++;
				return true;
			});
		const ticketTurn = () => f.service.tick(actor);
		const winner = (first === "chat" ? chat : ticketTurn)();
		await entered.promise;
		const contender = (first === "chat" ? ticketTurn : chat)();
		gate.resolve();
		const results = await Promise.all([winner, contender]);
		expect(results[first === "chat" ? 0 : 1]).toBe(first === "chat");
		expect(claims + (await f.store.countReservations(f.planner.id))).toBe(1);
		expect(f.jobs.get(ticket.id)?.reservation).toBe(first === "ticket" ? f.planner.id : undefined);
	},
);

test("chat claims participate in priority fallback and current provider limits after restart", async () => {
	let claims = 1;
	const cloud = "123e4567-e89b-42d3-a456-426614174001";
	const f = namedFixture(undefined, undefined, async (id) => (id === cloud ? claims : 0));
	const primary = await f.addAgent("Cloud");
	const fallback = await f.addAgent("Fallback", [
		...primary.models,
		{ providerId: f.implementer.id, model: "local" },
	]);
	const routed = f.create("TASK-1");
	const mixed = f.create("TASK-2");
	const queued = f.create("TASK-3");
	await f.ready(routed, fallback);
	await f.ready(mixed, primary);
	await f.ready(queued, primary);
	await f.service.tick(actor);
	expect(f.jobs.get(routed.id)?.reservation).toBe(f.implementer.id);
	expect(f.jobs.get(mixed.id)?.state).toBe("queued");
	await f.providers.update(actor, cloud, { maxConcurrentAgents: 2 });
	const restarted = f.makeService();
	await restarted.tick(actor);
	expect(f.jobs.get(mixed.id)?.reservation).toBe(cloud);
	expect(f.jobs.get(queued.id)?.state).toBe("queued");
	await f.providers.update(actor, cloud, { maxConcurrentAgents: 1 });
	claims = 0;
	await restarted.tick(actor);
	expect(f.jobs.get(mixed.id)?.reservation).toBe(cloud);
	expect(f.jobs.get(queued.id)?.state).toBe("queued");
});

test.each([
	{ first: "chat", limit: 1 },
	{ first: "ticket", limit: 1 },
	{ first: "chat", limit: 2 },
	{ first: "ticket", limit: 2 },
])("shared admission with $first first and $limit provider slots", async ({ first, limit }) => {
	const records = new Map<string, AgentThreadRecord>();
	const countClaims = async (id: string) =>
		[...records.values()].filter(({ capacityProviderId }) => capacityProviderId === id).length;
	const f = namedFixture(undefined, undefined, countClaims);
	const providerId = f.planner.id;
	await f.providers.update(actor, providerId, { maxConcurrentAgents: limit });
	const planner = await f.addAgent("Planner", [{ providerId, model: "test-model" }], 4);
	const ticket = f.create("TASK-1");
	const queued = f.create("TASK-2");
	const { createdAt } = ticket;
	const { projectId } = f;
	const hasCapacity = providerCapacityCheck(f.store, { countClaims });
	const workspace = {
		id: randomUUID(),
		projectId,
		createdAt,
		name: "Chat",
		branch: "chat",
		status: "ready" as const,
	};
	const view: AgentRuntimeView = { status: "idle", items: [], requests: [], truncated: false };
	const update = async (record: AgentThreadRecord) => {
		records.set(record.id, structuredClone(record));
	};
	let wokenTick: Promise<void> | undefined;
	const wake = vi.fn(() => {
		wokenTick = f.service.tick(actor);
	});
	let changed: (id: string) => void = () => {};
	const chats = new AgentService(
		{
			insert: update,
			update,
			get: async (id) => structuredClone(records.get(id)),
			listTicketThreads: async () => [],
			list: async () => [...records.values()],
			listForRecovery: vi.fn(),
			archive: async () => {},
			archived: async () => [],
			touch: async () => {},
			interactions: async () => ({}),
			recover: vi.fn(),
		},
		{
			start: async () => "codex-chat",
			read: () => structuredClone(view),
			send: async () => {
				view.status = "running";
				view.turnId = "turn-1";
			},
			subscribe: (listener) => {
				changed = listener;
				return () => {};
			},
			interrupt: vi.fn(),
			reconcile: vi.fn(),
			resume: vi.fn(),
			loadHistory: vi.fn(),
			options: vi.fn(),
			files: vi.fn(),
			steer: vi.fn(),
			reply: vi.fn(),
		},
		{
			create: vi.fn(async () => workspace),
			resolve: async () => ({ path: "/work/chat", workspace }),
			get: vi.fn(),
			retry: vi.fn(),
			tree: vi.fn(),
		},
		{
			get: async () => ({ id: projectId, name: "Project", status: "ready", createdAt }),
			list: vi.fn(),
			create: vi.fn(),
			retry: vi.fn(),
			recover: vi.fn(),
		},
		new AccessService({ owner: "owner", origin: "https://forge.example" }),
		randomUUID,
		() => new Date(createdAt),
		new AgentExecutionTracker(),
		undefined,
		undefined,
		undefined,
		true,
		wake,
		{
			serialize: (operation) => f.service.serialize(operation),
			providerId: async (thread) => thread.providerId,
			check: async (owner, id) => {
				const available = await hasCapacity(id, (await f.providers.require(owner, id)).maxConcurrentAgents);
				const blockingTicket =
					!available && f.jobs.get(ticket.id)?.reservation === id
						? { id: ticket.id, key: ticket.id }
						: undefined;
				return { available, blockingTicket };
			},
		},
		f.providers,
	);
	const send = () => chats.create(actor, projectId, { providerId, text: "Start a chat" });
	try {
		await f.ready(ticket, planner);
		if (first === "ticket") await f.service.tick(actor);
		if (first === "ticket" && limit === 1) {
			const blocked = send();
			await expect(blocked).rejects.toBeInstanceOf(StandaloneCapacityError);
			await expect(blocked).rejects.toMatchObject({
				providerId,
				blockingTicket: { id: ticket.id, key: ticket.id },
			});
			expect(records.size).toBe(0);
			return;
		}
		await expect(send()).resolves.toMatchObject({ thread: { status: "running" } });
		await f.ready(queued, planner);
		await f.service.tick(actor);
		expect((await countClaims(providerId)) + (await f.store.countReservations(providerId))).toBe(limit);
		expect(f.jobs.get(queued.id)).toMatchObject({ state: "queued" });
		expect(f.jobs.get(ticket.id)?.reservation).toBe(limit === 2 ? providerId : undefined);

		wake.mockClear();
		view.status = "completed";
		changed("codex-chat");
		const next = limit === 1 ? ticket : queued;
		await vi.waitFor(() =>
			expect(f.jobs.get(next.id)).toMatchObject({ state: "running", reservation: providerId }),
		);
		expect(wake).toHaveBeenCalledOnce();
		expect(await countClaims(providerId)).toBe(0);
	} finally {
		await chats.shutdown();
		await wokenTick;
	}
});

test("planning holds capacity through waits, feedback and restart, then approval releases it", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner");
	const implementer = await f.addAgent("Implementer", [{ providerId: f.implementer.id, model: "local" }]);
	const first = f.create();
	const second = f.create("TASK-2");
	await f.ready(first, planner, implementer);
	await f.ready(second, planner);
	await f.service.tick(actor);
	const thread = f.jobs.get(first.id)!.plannerId!;
	f.views.get(thread)!.thread.status = "waiting";
	const restarted = f.makeService();
	await restarted.recover(actor);
	await restarted.tick(actor);
	expect(second.status).toBe("todo");
	expect(f.jobs.get(first.id)?.reservation).toBe(f.planner.id);
	f.complete(thread, "# Plan");
	await f.service.tick(actor);
	expect(second.status).toBe("todo");
	await f.service.message(actor, first, "Revise the plan");
	await f.service.tick(actor);
	f.complete(thread, "# Revised");
	await f.service.tick(actor);
	await f.service.approve(actor, first, 2);
	expect(f.jobs.get(first.id)?.reservation).toBeUndefined();
	await f.service.tick(actor);
	expect(f.jobs.get(first.id)).toMatchObject({
		phase: "implementation",
		state: "running",
		reservation: f.implementer.id,
	});
	expect(f.jobs.get(second.id)).toMatchObject({ phase: "planning", state: "running", reservation: f.planner.id });
});

test.each(["setup-failed", "failed", "uncertain", "idle"] as const)(
	"persisted %s reservations retain capacity after service restart",
	async (state) => {
		const f = namedFixture();
		const agent = await f.addAgent("Planner");
		const first = f.create();
		first.status = "in-progress";
		f.jobs.set(first.id, {
			ticketId: first.id,
			state,
			phase: "planning",
			mergeAttempts: 0,
			reservation: f.planner.id,
		});
		const second = f.create("TASK-2");
		await f.ready(second, agent);
		const restarted = f.makeService();
		await restarted.recover(actor);
		await restarted.tick(actor);
		expect(second.status).toBe("todo");
		expect(f.agents.createTicketThread).not.toHaveBeenCalled();
	},
);

test("admission precedes setup, failures hold capacity, and limit changes preserve board order", async () => {
	const f = namedFixture();
	const agent = await f.addAgent("Planner", undefined, 3);
	const tickets = [f.create(), f.create("TASK-2"), f.create("TASK-3")];
	for (const ticket of tickets) await f.ready(ticket, agent);
	f.agents.createTicketThread.mockImplementationOnce(async () => {
		expect(tickets[0]!.status).toBe("in-progress");
		expect(f.jobs.get(tickets[0]!.id)).toMatchObject({
			reservation: f.planner.id,
			planningProviderSnapshot: { providerId: f.planner.id, model: "test-model" },
		});
		throw new Error("Setup unavailable");
	});
	await f.service.tick(actor);
	expect(tickets.map((ticket) => ticket.status)).toEqual(["in-progress", "todo", "todo"]);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 2 });
	await f.service.tick(actor);
	expect(tickets.map((ticket) => ticket.status)).toEqual(["in-progress", "in-progress", "todo"]);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 1 });
	await f.service.tick(actor);
	expect(f.jobs.get(tickets[1]!.id)?.state).toBe("running");
	await f.service.archive(actor, tickets[0]!, "2026-11-14T00:00:00.000Z");
	await f.service.tick(actor);
	expect(tickets[2]!.status).toBe("todo");
	f.agents.stopTicket.mockResolvedValue(false);
	await f.service.move(actor, tickets[1]!, { status: "backlog" });
	await f.service.tick(actor);
	expect(tickets[2]!.status).toBe("todo");
	expect(f.jobs.get(tickets[1]!.id)?.state).toBe("resetting");
	expect(f.cleanupAbandoned).not.toHaveBeenCalled();
	await expect(f.service.move(actor, tickets[1]!, { status: "todo" })).rejects.toThrow("ticket-conflict");
	f.agents.stopTicket.mockResolvedValue(true);
	await f.service.recover(actor, tickets[1]!.id);
	await f.service.tick(actor);
	expect(tickets[2]!.status).toBe("in-progress");
});

test("agent slots are shared across providers and phases and survive a scheduler restart", async () => {
	const f = namedFixture();
	const local = { providerId: f.implementer.id, model: "local" };
	const agent = await f.addAgent("Shared", [{ providerId: f.planner.id, model: "test-model" }, local]);
	const other = await f.addAgent("Other", [local]);
	const first = f.create();
	const second = f.create("TASK-2");
	const third = f.create("TASK-3");
	await f.ready(first, agent, agent, true);
	await f.ready(second, agent);
	await f.ready(third, other);
	await f.service.tick(actor);
	expect(f.jobs.get(first.id)).toMatchObject({ state: "running", reservation: f.planner.id });
	expect(f.jobs.get(second.id)).toMatchObject({ state: "queued" });
	expect(f.jobs.get(third.id)).toMatchObject({ state: "running", reservation: f.implementer.id });
	const restarted = f.makeService();
	await restarted.tick(actor);
	expect(second.status).toBe("todo");
	await f.taskAgents.save(actor, { name: agent.name, models: agent.models, maxConcurrentTickets: 2 }, agent.id);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 2 });
	await restarted.tick(actor);
	expect(f.jobs.get(second.id)).toMatchObject({ state: "running", reservation: f.implementer.id });
	await f.taskAgents.save(actor, { name: agent.name, models: agent.models, maxConcurrentTickets: 1 }, agent.id);
	expect(f.jobs.get(first.id)?.state).toBe("running");
	expect(f.jobs.get(second.id)?.state).toBe("running");
});

test("unlimited agent concurrency releases queued work while respecting provider limits", async () => {
	const f = namedFixture();
	const agent = await f.addAgent("Shared");
	const first = f.create();
	const second = f.create("TASK-2");
	await f.ready(first, agent);
	await f.ready(second, agent);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 2 });
	await f.service.tick(actor);
	expect(f.jobs.get(second.id)?.state).toBe("queued");
	await f.taskAgents.save(actor, { name: agent.name, models: agent.models, maxConcurrentTickets: null }, agent.id);
	await f.service.tick(actor);
	expect(f.jobs.get(second.id)?.state).toBe("running");
});

test("unhealthy Ollama providers are skipped and queued tickets start after recovery", async () => {
	const f = namedFixture();
	const local = { providerId: f.implementer.id, model: "local" };
	const localOnly = await f.addAgent("Local only", [local]);
	const fallback = await f.addAgent("Fallback", [local, { providerId: f.planner.id, model: "test-model" }]);
	const waiting = f.create();
	const routed = f.create("TASK-2");
	await f.ready(waiting, localOnly);
	await f.ready(routed, fallback);

	f.checkHealth.mockResolvedValue("unhealthy");
	await f.service.tick(actor);
	expect(f.checkHealth).toHaveBeenCalledExactlyOnceWith(f.implementer);
	expect(f.jobs.get(waiting.id)).toMatchObject({ state: "queued" });
	expect(f.jobs.get(waiting.id)?.reservation).toBeUndefined();
	expect(f.jobs.get(routed.id)).toMatchObject({ state: "running", reservation: f.planner.id });
	expect(f.agents.createTicketThread).toHaveBeenCalledOnce();

	f.checkHealth.mockResolvedValue("healthy");
	await f.service.tick(actor);
	expect(f.jobs.get(waiting.id)).toMatchObject({ state: "running", reservation: f.implementer.id });
});

test("dispatch reserves the next ready relay worker when the preferred worker is unhealthy", async () => {
	const f = namedFixture();
	const origin = "http://ollama-relay:8081";
	const preferred = await f.providers.update(actor, f.implementer.id, {
		endpoint: `${origin}/preferred/openai/v1`,
	});
	const fallback = await f.providers.create(actor, {
		name: "Fallback worker",
		kind: "ollama",
		endpoint: `${origin}/fallback/openai/v1`,
	});
	const agent = await f.addAgent(
		"Local Mid",
		[preferred, fallback].map(({ id }) => ({ providerId: id, model: "local" })),
	);
	const ticket = f.create();
	await f.ready(ticket, agent, agent, true);
	const request = vi
		.fn<typeof fetch>()
		.mockResolvedValueOnce(Response.json({ workerId: "preferred", status: "unhealthy" }, { status: 503 }))
		.mockResolvedValueOnce(Response.json({ workerId: "fallback", status: "ready" }));
	f.checkHealth.mockImplementation(
		modelProviderHealth(
			request,
			async () => {},
			async () => false,
			sleep,
			origin,
		),
	);

	await f.service.tick(actor);

	expect(request.mock.calls.map(([url]) => String(url))).toEqual([
		`${origin}/preferred/health`,
		`${origin}/fallback/health`,
	]);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "running", reservation: fallback.id });
	const [, , , , , snapshot] = f.agents.createTicketThread.mock.lastCall!;
	expect(snapshot?.configuration).toMatchObject({
		endpoint: fallback.endpoint,
	});
});

test("exhausted OpenAI quota routes new work to the next provider and queues cloud-only work", async () => {
	const quota = vi.fn(async () => true);
	const f = namedFixture(undefined, quota);
	const cloud = await f.addAgent("Cloud");
	const fallback = await f.addAgent("Fallback", [...cloud.models, { providerId: f.implementer.id, model: "local" }]);
	const waiting = f.create();
	const routed = f.create("TASK-2");
	await f.ready(waiting, cloud);
	await f.ready(routed, fallback);
	await f.service.tick(actor);
	expect(quota).toHaveBeenCalledTimes(1);
	expect(f.jobs.get(waiting.id)).toMatchObject({ state: "queued" });
	expect(f.jobs.get(routed.id)).toMatchObject({ state: "running", reservation: f.implementer.id });
	quota.mockResolvedValue(false);
	await f.service.tick(actor);
	expect(f.jobs.get(waiting.id)).toMatchObject({ state: "running", reservation: f.planner.id });
});

test.each(["todo", "backlog"] as const)("return to %s holds capacity until cancellation settles", async (status) => {
	const f = namedFixture();
	const agent = await f.addAgent("Implementer");
	const first = f.create();
	await f.ready(first, agent, agent, true);
	await f.service.tick(actor);
	const next = f.create("TASK-2");
	await f.ready(next, agent);
	f.agents.stopTicket.mockResolvedValue(false);
	await f.service.move(actor, first, { status });
	await f.service.tick(actor);
	expect(next.status).toBe("todo");
	expect(f.jobs.get(first.id)).toMatchObject({ state: "resetting", reservation: f.planner.id });
	expect(f.cleanupAbandoned).not.toHaveBeenCalled();
});

test("startup releases a Backlog reservation before retrying failed workspace cleanup", async () => {
	const f = namedFixture();
	const abandoned = f.create();
	const next = f.create("TASK-2");
	await f.ready(next, await f.addAgent("Planner"));
	f.jobs.set(abandoned.id, {
		ticketId: abandoned.id,
		state: "resetting",
		resetStage: "stopping",
		phase: "implementation",
		abandonment: { workspaceId: "old-workspace", implementerId: "old-agent" },
		reservation: f.planner.id,
		mergeAttempts: 0,
		plan: { revision: 1, text: "Retained plan" },
	});
	f.agents.stopTicket.mockResolvedValueOnce(false);
	await f.service.tick(actor);
	expect(next.status).toBe("todo");
	expect(f.jobs.get(abandoned.id)?.reservation).toBe(f.planner.id);

	f.cleanupAbandoned.mockRejectedValue(new Error("Workspace unavailable"));
	await f.makeService().recover(actor, abandoned.id);
	expect(f.jobs.get(abandoned.id)).toMatchObject({ state: "resetting", resetStage: "cleanup" });
	expect(f.jobs.get(abandoned.id)?.reservation).toBeUndefined();
	const restarted = f.makeService();
	await restarted.recover(actor, abandoned.id);
	await restarted.tick(actor);
	expect(f.jobs.get(next.id)).toMatchObject({ state: "running", reservation: f.planner.id });
	expect(f.jobs.get(abandoned.id)?.reservation).toBeUndefined();
	expect(f.agents.stopTicket).toHaveBeenCalledTimes(2);

	f.cleanupAbandoned.mockResolvedValue(undefined);
	await restarted.recover(actor, abandoned.id);
	expect(f.jobs.get(abandoned.id)).toMatchObject({ state: "idle", plan: { text: "Retained plan" } });
});

test("a post-commit notification failure still wakes dispatch after releasing the reservation", async () => {
	const f = namedFixture();
	const ticket = f.create();
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		state: "resetting",
		resetStage: "stopping",
		phase: "implementation",
		mergeAttempts: 0,
		abandonment: { workspaceId: "old-workspace", implementerId: "old-agent" },
		reservation: f.planner.id,
	});
	f.store.save.mockImplementationOnce(async (job) => {
		f.jobs.set(job.ticketId, job);
		throw new Error("Notification write failed");
	});

	await f.service.recover(actor, ticket.id);

	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "resetting", resetStage: "cleanup" });
	expect(f.jobs.get(ticket.id)?.reservation).toBeUndefined();
	expect(f.wake).toHaveBeenCalledOnce();
	await f.makeService().recover(actor, ticket.id);
	expect(f.agents.stopTicket).toHaveBeenCalledOnce();
	expect(f.jobs.get(ticket.id)?.state).toBe("idle");
});

test("failure, stop and rebases retain implementation capacity until Done", async () => {
	let mode: "running" | "stopped" = "running";
	const f = namedFixture(() => mode);
	const agent = await f.addAgent("Implementer");
	const ticket = f.create();
	await f.ready(ticket, agent, agent, true);
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.implementerId!;
	const next = f.create("TASK-2");
	await f.ready(next, await f.addAgent("Competitor"));
	for (const slot of ["one", "two", "three"]) f.pool.claim(slot);
	f.views.get(id)!.thread.status = "failed";
	mode = "stopped";
	await f.service.tick(actor);
	await f.taskAgents.save(
		actor,
		{ name: agent.name, models: [{ providerId: f.implementer.id, model: "other-model" }] },
		agent.id,
	);
	await f.service.message(actor, ticket, "Retry");
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "queued", reservation: f.planner.id });
	mode = "running";
	await f.service.tick(actor);
	expect(next.status).toBe("todo");
	expect(f.agents.dispatch.mock.lastCall?.[5]?.model).toBe("test-model");
	f.complete(id);
	await f.service.tick(actor);
	f.merges.merge.mockResolvedValueOnce({ status: "rebase" });
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(next.status).toBe("todo");
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "rebase", state: "running", reservation: f.planner.id });
	expect(f.agents.dispatch.mock.lastCall?.[5]?.model).toBe("test-model");
	f.merges.candidate.mockResolvedValueOnce("c".repeat(40));
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
	expect(f.postMerge).toHaveBeenCalledExactlyOnceWith(
		actor,
		ticket.id,
		f.jobs.get(ticket.id)!.workspaceId,
		"c".repeat(40),
		projectId,
	);
	expect(f.jobs.get(ticket.id)?.reservation).toBeUndefined();
	expect(next.status).toBe("in-progress");
});

test("cleans up after Done and retries interrupted cleanup without replaying the merge", async () => {
	const f = fixture();
	const ticket = f.create();
	const id = await implement(f, ticket);
	f.complete(id);
	await f.service.tick(actor);
	const { workspaceId, resultSha } = f.jobs.get(ticket.id)!;
	let statusAtCleanup: Ticket["status"] | undefined;
	f.cleanup.mockImplementationOnce(async () => {
		statusAtCleanup = ticket.status;
		throw new Error("Cleanup interrupted");
	});
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
	expect(statusAtCleanup).toBe("done");
	expect(f.cleanup).toHaveBeenCalledExactlyOnceWith(actor, workspaceId, resultSha, undefined);
	await f.service.recover(actor, ticket.id);
	expect(f.cleanup).toHaveBeenCalledTimes(2);
	await f.service.archive(actor, ticket, "2026-11-04T00:00:00.000Z");
	await f.service.recover(actor);
	await f.service.recover(actor);
	expect(f.cleanup).toHaveBeenCalledTimes(2);
	expect(f.merges.merge).toHaveBeenCalledOnce();
	expect(f.postMerge).toHaveBeenCalledOnce();
	expect(await f.service.get(actor, ticket.id)).toMatchObject({ state: "idle", workspaceId, resultSha });
});

test("the automatic merge hands off the squash commit that advanced main", async () => {
	const f = fixture();
	const ticket = f.create();
	const id = await implement(f, ticket);
	f.merges.merge.mockResolvedValueOnce({ status: "merged", sha: "c".repeat(40) });
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
	expect(f.jobs.get(ticket.id)).toMatchObject({ resultSha: "b".repeat(40), mergedSha: "c".repeat(40) });
	expect(f.postMerge).toHaveBeenCalledExactlyOnceWith(
		actor,
		ticket.id,
		f.jobs.get(ticket.id)!.workspaceId,
		"c".repeat(40),
		projectId,
	);
	expect(f.merges.merge).toHaveBeenCalledOnce();
});

test("a manual merge hands off the squash commit that advanced main", async () => {
	const f = fixture();
	const ticket = f.create();
	ticket.status = "in-progress";
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "implementation",
		state: "failed",
		mergeAttempts: 0,
		workspaceId: "work",
	});
	f.merges.merge.mockResolvedValue({ status: "merged", sha: "c".repeat(40) });
	await expect(f.service.mergeIntoMain(actor, ticket.id)).resolves.toMatchObject({
		sha: "b".repeat(40),
		workflow: { resultSha: "b".repeat(40), mergedSha: "c".repeat(40) },
	});
	expect(f.postMerge).toHaveBeenCalledExactlyOnceWith(actor, ticket.id, "work", "c".repeat(40), projectId);
});

test("an already-landed merge hands off the recorded squash commit", async () => {
	const f = fixture();
	const ticket = f.create();
	ticket.status = "in-progress";
	f.jobs.set(ticket.id, {
		ticketId: ticket.id,
		phase: "implementation",
		state: "merge-queued",
		mergeAttempts: 0,
		workspaceId: "work",
		resultSha: "b".repeat(40),
		mergedSha: "e".repeat(40),
		automaticMergeSha: "b".repeat(40),
	});
	f.merges.isMerged.mockResolvedValue(true);
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
	expect(f.merges.merge).not.toHaveBeenCalled();
	expect(f.postMerge).toHaveBeenCalledExactlyOnceWith(actor, ticket.id, "work", "e".repeat(40), projectId);
});

test("cleans up without waiting for the post-merge handoff", async () => {
	const f = fixture();
	const ticket = f.create();
	const id = await implement(f, ticket);
	f.postMerge.mockImplementationOnce(() => new Promise<void>(() => {}));
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
	expect(f.postMerge).toHaveBeenCalledOnce();
	expect(f.cleanup).toHaveBeenCalledOnce();
});

test("does not hand off a merge when recording Done fails", async () => {
	const f = fixture();
	const ticket = f.create();
	const id = await implement(f, ticket);
	f.complete(id);
	await f.service.tick(actor);
	const save = f.store.save.getMockImplementation()!;
	f.store.save.mockImplementation(async (job, move) => {
		if (move?.status === "done") throw new Error("Database unavailable");
		return save(job, move);
	});
	await f.service.tick(actor).catch(() => {});
	expect(ticket.status).not.toBe("done");
	expect(f.postMerge).not.toHaveBeenCalled();
	expect(f.cleanup).not.toHaveBeenCalled();
});

test("cleans up after a rejected post-merge handoff", async () => {
	const f = fixture();
	const ticket = f.create();
	const id = await implement(f, ticket);
	f.postMerge.mockRejectedValueOnce(new Error("Sync failed"));
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
	expect(f.cleanup).toHaveBeenCalledOnce();
});

test("only a divergent fast-forward requests a rebase and recovery does not replay the turn", async () => {
	const f = fixture();
	const ticket = f.create();
	const id = await implement(f, ticket);
	f.merges.merge.mockResolvedValueOnce({ status: "rebase" });
	f.complete(id);
	await f.service.tick(actor);
	await f.service.tick(actor);
	expect(ticket.status).toBe("in-progress");
	expect(f.jobs.get(ticket.id)).toMatchObject({ phase: "rebase", state: "queued" });
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("Rebase");
	expect(f.agents.dispatch.mock.calls.at(-1)?.[3]).toEqual({ ticketId: ticket.id, phase: "rebase" });
	f.merges.candidate.mockResolvedValueOnce("c".repeat(40));
	f.complete(id);
	f.jobs.get(ticket.id)!.state = "uncertain";
	await f.service.recover(actor, ticket.id);
	await f.service.tick(actor);
	expect(ticket.status).toBe("done");
	expect(f.merges.merge).toHaveBeenCalledTimes(2);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(3);
});

test("an ambiguous follow-up cannot recover the previous plan as a new revision", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const id = f.jobs.get(ticket.id)!.plannerId!;
	f.complete(id, "# Plan");
	await f.service.tick(actor);
	await f.service.message(actor, ticket, "Revise");
	f.agents.dispatch.mockRejectedValueOnce(new Error("Lost connection"));
	await f.service.tick(actor);
	await expect(f.service.recover(actor, ticket.id)).rejects.toThrow("ticket-unavailable");
	expect(f.jobs.get(ticket.id)).toMatchObject({ state: "uncertain", plan: { revision: 1 } });
	await expect(f.service.approve(actor, ticket, 1)).rejects.toThrow("ticket-conflict");
});

test.each(["failed", "interrupted"] as const)(
	"%s execution without a turn ID leaves recovery and preserves work",
	async (status) => {
		const f = fixture();
		const ticket = f.create();
		await f.service.move(actor, ticket, { status: "todo" });
		await f.service.tick(actor);
		const job = f.jobs.get(ticket.id)!;
		const saved = { ...job };
		job.state = "uncertain";
		job.turnId = undefined;
		f.agents.get.mockResolvedValueOnce({ thread: { status }, items: [], requests: [], truncated: false } as never);
		await f.service.tick(actor);
		expect(f.jobs.get(ticket.id)).toMatchObject({
			state: "failed",
			workspaceId: saved.workspaceId,
			plannerId: saved.plannerId,
		});
		expect(f.agents.dispatch).toHaveBeenCalledTimes(1);
		expect(f.merges.merge).not.toHaveBeenCalled();
	},
);

test("a completed planning turn without a native plan requires attention", async () => {
	const f = fixture();
	const ticket = f.create();
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	f.complete(f.jobs.get(ticket.id)!.plannerId!);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("failed");
	expect(f.jobs.get(ticket.id)?.plan).toBeUndefined();
});

test("worktree setup failure stays visible and can be retried explicitly", async () => {
	const f = fixture();
	const ticket = f.create();
	f.agents.createTicketThread.mockRejectedValueOnce(new Error("Worktree unavailable"));
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	expect(ticket.status).toBe("in-progress");
	expect(f.jobs.get(ticket.id)?.state).toBe("setup-failed");
	await f.service.tick(actor);
	expect(f.agents.dispatch).not.toHaveBeenCalled();
	await f.service.recover(actor, ticket.id);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("running");
});

test("uncommitted implementation stays In progress and can receive a plain follow-up", async () => {
	const f = fixture();
	const ticket = f.create();
	const id = await implement(f, ticket);
	f.merges.candidate.mockRejectedValueOnce(new Error("Dirty files"));
	f.complete(id);
	await f.service.tick(actor);
	expect(ticket.status).toBe("in-progress");
	expect(f.jobs.get(ticket.id)?.state).toBe("failed");
	expect(f.merges.merge).not.toHaveBeenCalled();
	await f.service.message(actor, ticket, "Commit the changes");
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[1]).toBe(id);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toContain("Commit the changes");
});

test("workflow mutations reject nonowners before touching the board", async () => {
	const f = fixture();
	const ticket = f.create();
	await expect(f.service.move({ username: "outsider" }, ticket, { status: "todo" })).rejects.toThrow("Access denied");
	expect(ticket.status).toBe("backlog");
});

test("epic archive preflight conflicts on unsettled child work without reconciling records", async () => {
	const f = fixture();
	const stranger = { username: "outsider" };
	await expect(f.service.assertEpicArchiveable(stranger, "EPIC-1")).rejects.toThrow("Access denied");
	// Empty epics and children without workflow records are archiveable.
	await expect(f.service.assertEpicArchiveable(actor, "EPIC-1")).resolves.toBeUndefined();
	await expect(f.service.assertEpicArchiveable(actor, "EPIC-2")).resolves.toBeUndefined();
	const idle = f.create("TASK-1");
	idle.epicId = "EPIC-1";
	idle.status = "done";
	const queued = f.create("TASK-2");
	queued.epicId = "EPIC-1";
	f.jobs.set(queued.id, { ticketId: queued.id, phase: "planning", state: "queued", mergeAttempts: 0 });
	const archived = f.create("TASK-3");
	archived.epicId = "EPIC-1";
	archived.archivedAt = "2026-11-03T00:00:00.000Z";
	f.jobs.set(archived.id, { ticketId: archived.id, phase: "planning", state: "running", mergeAttempts: 0 });
	await expect(f.service.assertEpicArchiveable(actor, "EPIC-1")).resolves.toBeUndefined();
	const otherProject = f.create("TASK-4");
	otherProject.epicId = "EPIC-2";
	otherProject.projectId = "123e4567-e89b-42d3-a456-426614174001";
	await expect(f.service.assertEpicArchiveable(actor, "EPIC-2")).resolves.toBeUndefined();
	for (const state of ["running", "dispatching", "uncertain", "merge-queued", "resetting"] as const) {
		f.jobs.set(idle.id, { ticketId: idle.id, phase: "planning", state, mergeAttempts: 0 });
		await expect(f.service.assertEpicArchiveable(actor, "EPIC-1")).rejects.toMatchObject({
			code: "ticket-conflict",
		});
	}
	f.jobs.delete(idle.id);
	await expect(f.service.assertEpicArchiveable(actor, "EPIC-1")).resolves.toBeUndefined();
	for (const record of [
		{
			ticketId: idle.id,
			phase: "planning" as const,
			state: "idle" as const,
			mergeAttempts: 0,
			manualMergeSha: "b".repeat(40),
		},
		{
			ticketId: idle.id,
			phase: "planning" as const,
			state: "idle" as const,
			mergeAttempts: 0,
			manualCleanupThreads: ["123e4567-e89b-42d3-a456-426614174002"],
		},
	]) {
		f.jobs.set(idle.id, record);
		await expect(f.service.assertEpicArchiveable(actor, "EPIC-1")).rejects.toMatchObject({
			code: "ticket-conflict",
		});
	}
	// Preflight never mutates workflow records.
	const before = structuredClone(f.jobs.get(idle.id));
	await expect(f.service.assertEpicArchiveable(actor, "EPIC-1")).rejects.toMatchObject({ code: "ticket-conflict" });
	expect(f.store.save).not.toHaveBeenCalled();
	expect(f.jobs.get(idle.id)).toEqual(before);
	expect(f.wake).not.toHaveBeenCalled();
});

test("priority writes enforce eligibility and project scope and wake scheduling after commit", async () => {
	const f = fixture();
	const ticket = f.create("TASK-1");
	await expect(f.service.setPriority({ username: "other" }, ticket.id, "P0")).rejects.toThrow();
	expect(f.ticketStore.updatePriority).not.toHaveBeenCalled();
	for (const status of ["backlog", "todo", "in-progress"] as const) {
		f.tickets.get(ticket.id)!.status = status;
		f.wake.mockClear();
		await f.service.setPriority(actor, ticket.id, "P0");
		expect(f.tickets.get(ticket.id)).toMatchObject({ priority: "P0", status });
		expect(f.wake).toHaveBeenCalledTimes(1);
	}
	expect(f.ticketStore.updatePriority).toHaveBeenCalledTimes(3);
	f.tickets.get(ticket.id)!.status = "done";
	await expect(f.service.setPriority(actor, ticket.id, "P1")).rejects.toMatchObject({ code: "ticket-conflict" });
	f.tickets.get(ticket.id)!.archivedAt = "2026-11-03T00:00:00.000Z";
	await expect(f.service.setPriority(actor, ticket.id, "P1")).rejects.toMatchObject({ code: "ticket-conflict" });
	f.tickets.get(ticket.id)!.archivedAt = undefined;
	await expect(f.service.setPriority(actor, "TASK-2", "P0")).rejects.toMatchObject({ code: "ticket-not-found" });
	await expect(
		f.service.setPriority(actor, ticket.id, "P0", "123e4567-e89b-42d3-a456-426614174009"),
	).rejects.toMatchObject({ code: "ticket-not-found" });
	expect(f.ticketStore.updatePriority).toHaveBeenCalledTimes(3);
});

test("ready admissions scan the global queue in priority order across projects", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner", undefined, 10);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 10 });
	const otherProjectId = "123e4567-e89b-42d3-a456-426614174009";
	const standard = f.create("TASK-1");
	standard.priority = "P3";
	const critical = f.create("TASK-2");
	critical.priority = "P0";
	critical.projectId = otherProjectId;
	const major = f.create("TASK-3");
	major.priority = "P1";
	const lateStandard = f.create("TASK-4");
	lateStandard.priority = "P3";
	lateStandard.projectId = otherProjectId;
	const minor = f.create("TASK-5");
	minor.priority = "P4";
	for (const ticket of [standard, critical, major, lateStandard, minor]) await f.ready(ticket, planner);
	await f.service.tick(actor);
	// Later P0 and P1 work dispatches ahead of earlier P3 work, regardless of project or key order.
	expect(f.agents.createTicketThread.mock.calls.map((call) => [call[1], call[2]])).toEqual([
		[otherProjectId, "TASK-2 planning"],
		[f.projectId, "TASK-3 planning"],
		[f.projectId, "TASK-1 planning"],
		[otherProjectId, "TASK-4 planning"],
		[f.projectId, "TASK-5 planning"],
	]);
	expect([...f.tickets.values()].map((ticket) => ticket.status)).toEqual([
		"in-progress",
		"in-progress",
		"in-progress",
		"in-progress",
		"in-progress",
	]);
});

test("a normal tick reads the targeted scheduler queries once and never the broad listing", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner", undefined, 3);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 3 });
	const standard = f.create("TASK-1");
	standard.priority = "P3";
	await f.ready(standard, planner);
	f.store.list.mockClear();
	f.store.listExistingActive.mockClear();
	f.store.listResetting.mockClear();
	f.store.readyList.mockClear();
	await f.service.tick(actor);
	// The tick reads the resetting queue, the in-place work pass and one ordered Ready pass.
	expect(f.store.listResetting).toHaveBeenCalledTimes(1);
	expect(f.store.listExistingActive).toHaveBeenCalledTimes(1);
	expect(f.store.readyList).toHaveBeenCalledTimes(1);
	// Ordinary admission reads the whole Ready queue; only preemption narrows it, and preemption stayed dormant.
	expect(f.store.readyList.mock.calls).toEqual([[]]);
	expect(f.store.list).not.toHaveBeenCalled();
	expect(f.tickets.get(standard.id)?.status).toBe("in-progress");
});

test("existing In progress work is reconciled before a Ready admission opens a new thread", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner", undefined, 3);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 3 });
	const order: string[] = [];
	const observe = f.agents.get.getMockImplementation()!;
	f.agents.get.mockImplementation(async (...args) => {
		order.push(`observe:${String(args[1])}`);
		return observe(...args);
	});
	const createThread = f.agents.createTicketThread.getMockImplementation()!;
	f.agents.createTicketThread.mockImplementation(async (...args) => {
		order.push(`thread:${String(args[2])}`);
		return createThread(...args);
	});
	const running = f.create("TASK-1");
	running.status = "in-progress";
	running.executionSettings = { plannerAgentId: planner.id, workflowPreset: "one-shot" };
	f.jobs.set(running.id, {
		ticketId: running.id,
		phase: "planning",
		state: "running",
		mergeAttempts: 0,
		plannerId: planner.id,
		turnId: "turn-1",
	});
	f.views.set("thread-0", {
		thread: {
			id: "thread-0",
			projectId: f.projectId,
			title: "TASK-1 planning",
			workspaceId: "workspace-0",
			createdAt: "2026-11-03T00:00:00.000Z",
			status: "running",
			turnId: "turn-1",
		},
		items: [],
		requests: [],
		truncated: false,
	});
	const ready = f.create("TASK-2");
	ready.priority = "P0";
	await f.ready(ready, planner);
	order.length = 0;
	await f.service.tick(actor);
	// The existing job is observed first, so the Ready admission opens its thread afterwards.
	expect(order[0]).toBe(`observe:${planner.id}`);
	expect(order[1]).toBe("thread:TASK-2 planning");
	expect(order.filter((entry) => entry.startsWith("thread:"))).toEqual(["thread:TASK-2 planning"]);
	expect(f.tickets.get(running.id)?.status).toBe("in-progress");
	expect(f.tickets.get(ready.id)?.status).toBe("in-progress");
});

test("a blocked higher-priority candidate leaves other dispatchable tickets eligible", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner");
	const local = await f.addAgent("Local", [{ providerId: f.implementer.id, model: "local" }], 10);
	f.checkHealth.mockImplementation(async (provider) => (provider.id === f.implementer.id ? "unhealthy" : "healthy"));
	const critical = f.create("TASK-1");
	critical.priority = "P0";
	const standard = f.create("TASK-2");
	standard.priority = "P3";
	await f.ready(critical, local);
	await f.ready(standard, planner);
	await f.service.tick(actor);
	// The unhealthy provider leaves the P0 candidate queued without blocking the dispatchable P3 ticket.
	expect(f.tickets.get(critical.id)?.status).toBe("todo");
	expect(f.jobs.get(critical.id)?.state).toBe("queued");
	expect(f.jobs.get(critical.id)?.reservation).toBeUndefined();
	expect(f.tickets.get(standard.id)?.status).toBe("in-progress");
	expect(f.agents.createTicketThread.mock.calls.map((call) => call[2])).toEqual(["TASK-2 planning"]);
});

test("a dependency-blocked P0 claims no capacity ahead of eligible lower-priority work", async () => {
	const f = namedFixture();
	const planner = await f.addAgent("Planner", undefined, 3);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 3 });
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 1));
	const blocked = f.create("TASK-1");
	blocked.priority = "P0";
	blocked.dependencyIds = ["TASK-2"];
	await service.settings(actor, blocked, { plannerAgentId: planner.id, implementerAgentId: planner.id });
	await service.move(actor, blocked, { status: "todo" });
	const standard = f.create("TASK-2");
	standard.priority = "P3";
	await service.settings(actor, standard, { implementerAgentId: planner.id, workflowPreset: "one-shot" });
	await service.move(actor, standard, { status: "todo" });
	await service.tick(actor);
	// The P0 keeps its position and reserves nothing while the eligible P3 takes the only slot.
	expect(blocked.status).toBe("todo");
	expect(f.jobs.get(blocked.id)).toMatchObject({ state: "queued" });
	expect(f.jobs.get(blocked.id)?.reservation).toBeUndefined();
	expect(f.jobs.get(blocked.id)?.workspaceId).toBeUndefined();
	expect(f.agents.createTicketThread.mock.calls.map((call) => call[2])).toEqual(["TASK-2 implementation"]);
	expect(f.tickets.get(standard.id)?.status).toBe("in-progress");
	// Completing the dependency unblocks the dependent on a later pass, ahead of no other work.
	f.complete(f.jobs.get(standard.id)!.implementerId!);
	await service.tick(actor);
	await service.tick(actor);
	expect(f.tickets.get(standard.id)?.status).toBe("done");
	await service.tick(actor);
	expect(blocked.status).toBe("in-progress");
	expect(f.agents.createTicketThread.mock.calls.map((call) => call[2])).toEqual([
		"TASK-2 implementation",
		"TASK-1 planning",
	]);
});

test("the agent ticket limit keeps later equal-priority candidates queued without setup failure", async () => {
	const f = namedFixture();
	const limited = await f.addAgent("Limited", undefined, 1);
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 10 });
	const first = f.create("TASK-1");
	first.priority = "P0";
	const second = f.create("TASK-2");
	second.priority = "P0";
	await f.ready(first, limited);
	await f.ready(second, limited);
	await f.service.tick(actor);
	expect(f.tickets.get(first.id)?.status).toBe("in-progress");
	expect(f.jobs.get(first.id)?.reservation).toBe(f.planner.id);
	expect(f.tickets.get(second.id)?.status).toBe("todo");
	expect(f.jobs.get(second.id)?.state).toBe("queued");
	expect(f.jobs.get(second.id)?.reservation).toBeUndefined();
	expect(f.agents.createTicketThread.mock.calls.map((call) => call[2])).toEqual(["TASK-1 planning"]);
});

test("a Ready P0 displaces the lowest-priority feasible victim when the board is full", async () => {
	const f = namedFixture();
	let limit = 1;
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => limit));
	const agent = await f.addAgent("Worker", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const victim = f.create("TASK-1");
	victim.priority = "P4";
	victim.status = "in-progress";
	victim.executionSettings = { implementerAgentId: agent.id, workflowPreset: "one-shot" };
	f.jobs.set(victim.id, { ticketId: victim.id, phase: "implementation", state: "queued", mergeAttempts: 0 });
	const critical = f.create("TASK-3");
	critical.priority = "P0";
	await f.ready(critical, agent, agent, true);
	await service.tick(actor);
	// The displacement settled in the same tick: the victim is Back on Ready with its identity saved.
	expect(f.tickets.get(victim.id)?.status).toBe("todo");
	expect(await f.store.preemption()).toBeUndefined();
	const continuation = f.jobs.get(victim.id)!;
	expect(continuation).toMatchObject({ phase: "implementation", state: "queued" });
	expect(continuation.reservation).toBeUndefined();
	expect(continuation.turnId).toBeUndefined();
	expect(continuation.implementerId).toBeDefined();
	expect(continuation.workspaceId).toBeDefined();
	expect(continuation.implementationProviderSnapshot).toBeDefined();
	// The requeue move and the intent release shared one persistence step.
	expect(
		f.store.save.mock.calls.some(([, move, , preemption]) => move?.status === "todo" && preemption === null),
	).toBe(true);
	// The P0 candidate itself still waits for capacity through ordinary admission.
	expect(f.tickets.get(critical.id)?.status).toBe("todo");
	expect(f.jobs.get(critical.id)?.state).toBe("queued");
	// A later tick admits Ready work through ordinary scheduling now that a slot is free.
	limit = 2;
	await service.tick(actor);
	expect(f.tickets.get(critical.id)?.status).toBe("in-progress");
});

test("a P0 admitted earlier in the tick is absent from the later preemption query", async () => {
	const f = namedFixture();
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 2));
	const agent = await f.addAgent("Worker", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const victim = f.create("TASK-1");
	victim.priority = "P4";
	victim.status = "in-progress";
	victim.executionSettings = { implementerAgentId: agent.id, workflowPreset: "one-shot" };
	f.jobs.set(victim.id, { ticketId: victim.id, phase: "implementation", state: "queued", mergeAttempts: 0 });
	const critical = f.create("TASK-2");
	critical.priority = "P0";
	await f.ready(critical, agent, agent, true);
	f.store.readyList.mockClear();
	await service.tick(actor);
	// Ordinary admission reads every Ready job; the preemption guard reads only the current P0 queue.
	expect(f.store.readyList.mock.calls).toEqual([[], [true]]);
	// The admitted P0 already left the Ready queue, so no displacement was planned and the victim keeps its slot.
	expect(f.tickets.get(critical.id)?.status).toBe("in-progress");
	expect(f.tickets.get(victim.id)?.status).toBe("in-progress");
	expect(await f.store.preemption()).toBeUndefined();
	expect(f.agents.preemptTicket).not.toHaveBeenCalled();
});

test("an unsettled preemption holds the victim, blocks owner mutations, and settles after restart", async () => {
	const f = namedFixture();
	let limit = 1;
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => limit));
	const agent = await f.addAgent("Worker", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const victim = f.create("TASK-1");
	victim.priority = "P4";
	victim.status = "in-progress";
	victim.executionSettings = { implementerAgentId: agent.id, workflowPreset: "one-shot" };
	f.jobs.set(victim.id, { ticketId: victim.id, phase: "implementation", state: "queued", mergeAttempts: 0 });
	const critical = f.create("TASK-3");
	critical.priority = "P0";
	await f.ready(critical, agent, agent, true);
	f.agents.preemptTicket.mockResolvedValue(false);
	await service.tick(actor);
	// The interruption was requested but never confirmed: the victim keeps status and claims.
	expect(await f.store.preemption()).toMatchObject({ ticketId: victim.id });
	expect(f.tickets.get(victim.id)?.status).toBe("in-progress");
	expect(f.jobs.get(victim.id)?.reservation).toBe(f.implementer.id);
	// Repeated ticks neither settle early nor duplicate the intent.
	await service.tick(actor);
	expect(await f.store.preemption()).toMatchObject({ ticketId: victim.id });
	expect(f.tickets.get(victim.id)?.status).toBe("in-progress");
	// Owner mutations conflict while the intent holds the victim.
	const current = f.tickets.get(victim.id)!;
	await expect(service.message(actor, current, "Keep going")).rejects.toThrow("ticket-conflict");
	await expect(service.approve(actor, current, 1)).rejects.toThrow("ticket-conflict");
	await expect(service.queueMerge(actor, current)).rejects.toThrow("ticket-conflict");
	await expect(service.mergeIntoMain(actor, victim.id)).rejects.toThrow("ticket-conflict");
	// After a restart with a confirmed settlement, the victim requeues exactly once.
	f.agents.preemptTicket.mockResolvedValue(true);
	const restarted = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => limit));
	await restarted.tick(actor);
	expect(await f.store.preemption()).toBeUndefined();
	expect(f.tickets.get(victim.id)?.status).toBe("todo");
	expect(f.jobs.get(victim.id)).toMatchObject({ state: "queued", reservation: undefined });
});

test("preemption stays dormant for paused dispatch, uncapped boards, P0 workloads, and non-P0 Ready", async () => {
	const setup = (dispatchMode: () => "running" | "paused" | "stopped") => {
		const f = namedFixture(dispatchMode);
		const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 1));
		const victim = f.create("TASK-1");
		victim.status = "in-progress";
		f.jobs.set(victim.id, { ticketId: victim.id, phase: "planning", state: "queued", mergeAttempts: 0 });
		return { f, service, victim };
	};
	const readyP0 = async (f: ReturnType<typeof setup>) => {
		const agent = await f.f.addAgent("Worker", [{ providerId: f.f.implementer.id, model: "local" }], 3);
		await f.f.providers.update(actor, f.f.implementer.id, { maxConcurrentAgents: 3 });
		const critical = f.f.create("TASK-3");
		critical.priority = "P0";
		await f.f.ready(critical, agent, agent, true);
	};
	// Paused dispatch never preempts even at the cap.
	const paused = setup(() => "paused");
	await readyP0(paused);
	await paused.service.tick(actor);
	expect(await paused.f.store.preemption()).toBeUndefined();
	expect(paused.f.tickets.get("TASK-1")?.status).toBe("in-progress");
	// An uncapped board leaves the ordinary scheduler in charge.
	const uncapped = setup(() => "running");
	await readyP0(uncapped);
	const uncappedService = uncapped.f.makeService(
		undefined,
		new BoardConcurrencyService(uncapped.f.ticketStore, () => 2),
	);
	await uncappedService.tick(actor);
	expect(await uncapped.f.store.preemption()).toBeUndefined();
	// A board above its lowered cap follows ordinary scheduling, not preemption.
	const above = setup(() => "running");
	above.f.tickets.get("TASK-1")!.status = "in-progress";
	const extra = above.f.create("TASK-2");
	extra.status = "in-progress";
	above.f.jobs.set(extra.id, { ticketId: extra.id, phase: "planning", state: "queued", mergeAttempts: 0 });
	await above.service.tick(actor);
	expect(await above.f.store.preemption()).toBeUndefined();
	// P0 tickets never yield, so an all-P0 board leaves no feasible victim.
	const protectedBoard = setup(() => "running");
	protectedBoard.f.tickets.get("TASK-1")!.priority = "P0";
	await readyP0(protectedBoard);
	await protectedBoard.service.tick(actor);
	expect(await protectedBoard.f.store.preemption()).toBeUndefined();
	// Non-P0 Ready work never triggers preemption.
	const ordinary = setup(() => "running");
	const standard = ordinary.f.create("TASK-3");
	await ordinary.f.ready(
		standard,
		await ordinary.f.addAgent("Worker", [{ providerId: ordinary.f.implementer.id, model: "local" }], 3),
		undefined,
		true,
	);
	await ordinary.service.tick(actor);
	expect(await ordinary.f.store.preemption()).toBeUndefined();
});

test("tied victims break by the higher ticket number while P0 tickets stay protected", async () => {
	const f = namedFixture();
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 3));
	for (const [id, priority] of [
		["TASK-1", "P4"],
		["TASK-2", "P4"],
		["TASK-3", "P0"],
	] as const) {
		const ticket = f.create(id);
		ticket.priority = priority;
		ticket.status = "in-progress";
		f.jobs.set(ticket.id, {
			ticketId: ticket.id,
			phase: "planning",
			state: "queued",
			mergeAttempts: 0,
			plannerId: `thread-${id}`,
		});
	}
	const critical = f.create("TASK-4");
	critical.priority = "P0";
	const agent = await f.addAgent("Worker", [{ providerId: f.implementer.id, model: "local" }], 6);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 6 });
	await f.ready(critical, agent, agent, true);
	f.agents.preemptTicket.mockResolvedValue(false);
	await service.tick(actor);
	expect(await f.store.preemption()).toMatchObject({ ticketId: "TASK-2" });
	// The protected P0 ticket was never a candidate; the P4 victims ranked by descending number.
	expect(await f.store.preemption()).not.toMatchObject({ ticketId: "TASK-3" });
});

test("P0 feasibility projects the victim's released agent limit but not another ticket's", async () => {
	const f = namedFixture();
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 2));
	const limited = await f.addAgent("Limited", undefined, 1);
	const other = await f.addAgent("Other", undefined, 1);
	const planningSnapshot = (agentId: string) => ({
		providerId: f.planner.id,
		providerName: "OpenAI",
		configuration: { kind: "openai" as const, endpoint: "https://api.openai.com/v1", model: "test-model" },
		agentId,
		model: "test-model",
	});
	const victim = f.create("TASK-1");
	victim.priority = "P4";
	victim.status = "in-progress";
	victim.executionSettings = { plannerAgentId: limited.id };
	f.jobs.set(victim.id, {
		ticketId: victim.id,
		phase: "planning",
		state: "queued",
		mergeAttempts: 0,
		reservation: f.planner.id,
		plannerId: "thread-victim",
		planningProviderSnapshot: planningSnapshot(limited.id),
	});
	const standard = f.create("TASK-2");
	standard.status = "in-progress";
	standard.executionSettings = { plannerAgentId: other.id };
	f.jobs.set(standard.id, {
		ticketId: standard.id,
		phase: "planning",
		state: "queued",
		mergeAttempts: 0,
		reservation: f.planner.id,
		planningProviderSnapshot: planningSnapshot(other.id),
	});
	const critical = f.create("TASK-3");
	critical.priority = "P0";
	f.agents.preemptTicket.mockResolvedValue(false);
	// The P0's own Agent is free once the victim yields, so preemption is feasible.
	await f.service.settings(actor, critical, { plannerAgentId: limited.id, implementerAgentId: limited.id });
	await f.service.move(actor, critical, { status: "todo" });
	await service.tick(actor);
	expect(await f.store.preemption()).toMatchObject({ ticketId: victim.id });
	// A P0 pinned to an agent both remaining tickets hold stays infeasible even with a release:
	// the other ticket's claim is still counted when the victim's is excluded.
	await f.store.setPreemption(null);
	f.agents.preemptTicket.mockClear();
	f.jobs.set(standard.id, {
		...f.jobs.get(standard.id)!,
		planningProviderSnapshot: planningSnapshot(limited.id),
	});
	await f.ticketStore.updateSettings(standard.id, { plannerAgentId: limited.id });
	await f.ticketStore.updateSettings(critical.id, { plannerAgentId: limited.id });
	await f.service.tick(actor);
	expect(f.agents.preemptTicket).not.toHaveBeenCalled();
	expect(await f.store.preemption()).toBeUndefined();
});

test("provider capacity releases only the victim's own reservation for a feasible P0", async () => {
	const f = namedFixture(undefined, undefined, async () => 0);
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 1));
	const victim = f.create("TASK-1");
	victim.priority = "P4";
	victim.status = "in-progress";
	f.jobs.set(victim.id, {
		ticketId: victim.id,
		phase: "implementation",
		state: "running",
		mergeAttempts: 0,
		reservation: f.planner.id,
		implementerId: "thread-victim",
	});
	const critical = f.create("TASK-3");
	critical.priority = "P0";
	await f.ready(critical, await f.addAgent("Worker", undefined, 3), undefined, true);
	f.agents.preemptTicket.mockResolvedValue(false);
	await service.tick(actor);
	// The victim's openai-provider claim is projected as released, making the P0 feasible.
	expect(await f.store.preemption()).toMatchObject({ ticketId: victim.id });
});

test("a stale saved execution identity is re-keyed before settlement resumes", async () => {
	const f = namedFixture();
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 1));
	const agent = await f.addAgent("Worker", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const victim = f.create("TASK-1");
	victim.priority = "P4";
	victim.status = "in-progress";
	victim.executionSettings = { plannerAgentId: agent.id };
	f.jobs.set(victim.id, { ticketId: victim.id, phase: "planning", state: "queued", mergeAttempts: 0 });
	const critical = f.create("TASK-3");
	critical.priority = "P0";
	await f.ready(critical, agent, agent, true);
	f.agents.preemptTicket.mockResolvedValueOnce(false);
	await service.tick(actor);
	const held = await f.store.preemption();
	expect(held).toMatchObject({ ticketId: victim.id });
	// The execution moved to a new thread while the intent held the old identity.
	f.jobs.set(victim.id, { ...f.jobs.get(victim.id)!, plannerId: "thread-stale", implementerId: undefined });
	f.agents.preemptTicket.mockResolvedValue(true);
	await service.tick(actor);
	// The intent was re-keyed to the current identity, then settled on the following tick.
	const rekeyed = await f.store.preemption();
	if (rekeyed) {
		await service.tick(actor);
	}
	expect(await f.store.preemption()).toBeUndefined();
	expect(f.tickets.get(victim.id)?.status).toBe("todo");
});
test("an unresolved merge outcome holds the preemption intent, and natural completion settles once", async () => {
	const f = namedFixture();
	const service = f.makeService(undefined, new BoardConcurrencyService(f.ticketStore, () => 1));
	const agent = await f.addAgent("Worker", [{ providerId: f.implementer.id, model: "local" }], 3);
	await f.providers.update(actor, f.implementer.id, { maxConcurrentAgents: 3 });
	const victim = f.create("TASK-1");
	victim.priority = "P4";
	victim.status = "in-progress";
	victim.executionSettings = { implementerAgentId: agent.id, workflowPreset: "one-shot" };
	f.jobs.set(victim.id, { ticketId: victim.id, phase: "implementation", state: "queued", mergeAttempts: 0 });
	const critical = f.create("TASK-3");
	critical.priority = "P0";
	await f.ready(critical, agent, agent, true);
	f.agents.preemptTicket.mockResolvedValue(false);
	await service.tick(actor);
	expect(await f.store.preemption()).toMatchObject({ ticketId: victim.id });
	expect(f.tickets.get(victim.id)?.status).toBe("in-progress");
	// An unresolved merge check holds the victim despite the confirmed interruption.
	f.jobs.set(victim.id, { ...f.jobs.get(victim.id)!, mergeCheck: { state: "waiting" } });
	f.agents.preemptTicket.mockResolvedValue(true);
	await service.tick(actor);
	expect(await f.store.preemption()).toMatchObject({ ticketId: victim.id });
	expect(f.tickets.get(victim.id)?.status).toBe("in-progress");
	// A confirmed natural completion settles once and releases the victim's claims.
	f.jobs.set(victim.id, { ...f.jobs.get(victim.id)!, mergeCheck: undefined });
	await service.tick(actor);
	expect(await f.store.preemption()).toBeUndefined();
	expect(f.tickets.get(victim.id)?.status).toBe("todo");
	expect(f.jobs.get(victim.id)).toMatchObject({ state: "queued", reservation: undefined });
	// Later ticks neither interrupt nor duplicate the settlement of the settled victim.
	const calls = f.agents.preemptTicket.mock.calls.length;
	await service.tick(actor);
	expect(f.agents.preemptTicket.mock.calls.length).toBe(calls);
	expect(await f.store.preemption()).toBeUndefined();
});

/** One controllable clock shared by the fake store read and the service's schedule decisions. */
const quotaClock = () => {
	let time = Date.parse("2026-12-24T00:00:00.000Z");
	return { time: () => time, advance: (ms: number) => (time += ms), now: () => new Date(time) };
};
const QUOTA_CHECK_MS = 15 * 60_000;
const exhaustedWindows = (): CodexQuotaWindowSample[] => [
	{ usedPercent: 100, minutes: 300, resetsAt: "2026-12-24T01:00:00.000Z" },
	{ usedPercent: 100, minutes: 10080, resetsAt: "2026-12-28T00:00:00.000Z" },
];
const headroomWindows = (): CodexQuotaWindowSample[] => [
	{ usedPercent: 10, minutes: 300, resetsAt: "2026-12-24T01:00:00.000Z" },
	{ usedPercent: 5, minutes: 10080 },
];

test("a Codex quota interruption persists a Pending wait and resumes exactly once on confirmed headroom", async () => {
	const clock = quotaClock();
	const readQuotaWindows = vi.fn(async () => exhaustedWindows());
	const f = namedFixture(undefined, undefined, undefined, readQuotaWindows, clock.now);
	const agent = await f.addAgent("OpenAI implementer");
	const ticket = f.create("TASK-1");
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const job = f.jobs.get(ticket.id)!;
	expect(job).toMatchObject({ state: "running", phase: "implementation" });
	expect(job.implementationProviderSnapshot?.configuration.kind).toBe("openai");
	const threadId = job.implementerId!;
	const firstPrompt = f.agents.dispatch.mock.calls[0]?.[2];
	// Ordinary ticks never read the account while no wait exists.
	expect(readQuotaWindows).not.toHaveBeenCalled();
	// A confirmed usage-limit interruption of the OpenAI-pinned turn becomes a durable quota wait.
	f.views.get(threadId)!.thread.status = "interrupted";
	f.views.get(threadId)!.turnFailure = "usage-limit";
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "quota-wait",
		quotaWait: {
			windows: [
				{ window: "five-hour", resetsAt: "2026-12-24T01:00:00.000Z" },
				{ window: "weekly", resetsAt: "2026-12-28T00:00:00.000Z" },
			],
			nextCheckAt: clock.time() + QUOTA_CHECK_MS,
			threadId,
		},
		workspaceId: job.workspaceId,
	});
	expect(f.tickets.get(ticket.id)?.status).toBe("in-progress");
	expect(readQuotaWindows).toHaveBeenCalledTimes(1);
	// The wait is due only at the 15-minute boundary; earlier ticks make no quota request.
	await f.service.tick(actor);
	expect(readQuotaWindows).toHaveBeenCalledTimes(1);
	// Continued exhaustion keeps the wait pending with one shared read per due cycle.
	clock.advance(QUOTA_CHECK_MS);
	await f.service.tick(actor);
	expect(readQuotaWindows).toHaveBeenCalledTimes(2);
	expect(f.jobs.get(ticket.id)?.state).toBe("quota-wait");
	clock.advance(QUOTA_CHECK_MS);
	await f.service.tick(actor);
	expect(readQuotaWindows).toHaveBeenCalledTimes(3);
	expect(f.jobs.get(ticket.id)?.state).toBe("quota-wait");
	// Fresh headroom returns the interrupted operation to the queue exactly once, on the same thread.
	readQuotaWindows.mockResolvedValue(headroomWindows());
	const dispatches = f.agents.dispatch.mock.calls.length;
	clock.advance(QUOTA_CHECK_MS);
	await f.service.tick(actor);
	expect(readQuotaWindows).toHaveBeenCalledTimes(4);
	expect(f.agents.dispatch.mock.calls.length).toBe(dispatches + 1);
	const resumed = f.jobs.get(ticket.id)!;
	expect(resumed).toMatchObject({ state: "running", workspaceId: job.workspaceId });
	expect(resumed.subtaskIndex).toBe(job.subtaskIndex);
	expect(resumed.quotaWait).toBeUndefined();
	expect(resumed.implementerId).toBe(threadId);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[1]).toBe(threadId);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[2]).toBe(firstPrompt);
	// Later ticks neither redispatch the resumed work nor read the account again.
	clock.advance(QUOTA_CHECK_MS);
	await f.service.tick(actor);
	expect(f.agents.dispatch.mock.calls.length).toBe(dispatches + 1);
	expect(readQuotaWindows).toHaveBeenCalledTimes(4);
});

test("generic interruptions, non-OpenAI pins, archived waits, and stale turns stay out of quota recovery", async () => {
	const clock = quotaClock();
	const readQuotaWindows = vi.fn(async () => exhaustedWindows());
	const f = namedFixture(undefined, undefined, undefined, readQuotaWindows, clock.now);
	// A generic throttling failure of an OpenAI-pinned turn still fails without entering quota recovery.
	const generic = f.create("TASK-1");
	const openaiAgent = await f.addAgent("OpenAI implementer");
	// Two OpenAI-pinned tickets share one agent and provider, so both limits must allow them.
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 2 });
	await f.taskAgents.save(
		actor,
		{ name: openaiAgent.name, models: openaiAgent.models, maxConcurrentTickets: 2 },
		openaiAgent.id,
	);
	await f.service.settings(actor, generic, { skipPlanning: true, implementerAgentId: openaiAgent.id });
	await f.service.move(actor, generic, { status: "todo" });
	await f.service.tick(actor);
	const genericThread = f.jobs.get(generic.id)!.implementerId!;
	f.views.get(genericThread)!.thread.status = "interrupted";
	await f.service.tick(actor);
	expect(f.jobs.get(generic.id)?.state).toBe("failed");
	expect(f.jobs.get(generic.id)?.quotaWait).toBeUndefined();
	// A usage-limit failure on an Ollama-pinned phase is an ordinary provider failure.
	const local = f.create("TASK-2");
	const localAgent = await f.addAgent("Local implementer", [{ providerId: f.implementer.id, model: "local" }]);
	await f.service.settings(actor, local, { skipPlanning: true, implementerAgentId: localAgent.id });
	await f.service.move(actor, local, { status: "todo" });
	await f.service.tick(actor);
	const localThread = f.jobs.get(local.id)!.implementerId!;
	f.views.get(localThread)!.thread.status = "interrupted";
	f.views.get(localThread)!.turnFailure = "usage-limit";
	await f.service.tick(actor);
	expect(f.jobs.get(local.id)?.state).toBe("failed");
	expect(readQuotaWindows).not.toHaveBeenCalled();
	// A usage-limit failure recorded for a different turn is stale evidence, not this interruption.
	f.jobs.set(local.id, { ...f.jobs.get(local.id)!, state: "running", turnId: "turn-stale" });
	await f.service.tick(actor);
	expect(f.jobs.get(local.id)?.state).toBe("uncertain");
	expect(readQuotaWindows).not.toHaveBeenCalled();
	// An archived ticket's wait is no longer eligible, so the scheduler makes no quota request.
	const archivedTicket = f.create("TASK-3");
	await f.service.settings(actor, archivedTicket, { skipPlanning: true, implementerAgentId: openaiAgent.id });
	await f.service.move(actor, archivedTicket, { status: "todo" });
	await f.service.tick(actor);
	const archivedThread = f.jobs.get(archivedTicket.id)!.implementerId!;
	f.views.get(archivedThread)!.thread.status = "interrupted";
	f.views.get(archivedThread)!.turnFailure = "usage-limit";
	await f.service.tick(actor);
	expect(f.jobs.get(archivedTicket.id)?.state).toBe("quota-wait");
	expect(readQuotaWindows).toHaveBeenCalledTimes(1);
	await f.ticketStore.archive(archivedTicket.id, "2026-12-24T00:00:00.000Z");
	clock.advance(QUOTA_CHECK_MS);
	await f.service.tick(actor);
	expect(readQuotaWindows).toHaveBeenCalledTimes(1);
});

test("multiple quota waits share one account read per due cycle and fail closed on missing data", async () => {
	const clock = quotaClock();
	const readQuotaWindows = vi.fn<() => Promise<CodexQuotaWindowSample[] | undefined>>(async () => undefined);
	const f = namedFixture(undefined, undefined, undefined, readQuotaWindows, clock.now);
	const agent = await f.addAgent("OpenAI implementer");
	const threads: string[] = [];
	// Two waiting tickets share one OpenAI agent, so both the agent and provider limits must allow them.
	await f.providers.update(actor, f.planner.id, { maxConcurrentAgents: 2 });
	await f.taskAgents.save(actor, { name: agent.name, models: agent.models, maxConcurrentTickets: 2 }, agent.id);
	for (const id of ["TASK-1", "TASK-2"]) {
		const ticket = f.create(id);
		await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
		await f.service.move(actor, ticket, { status: "todo" });
	}
	await f.service.tick(actor);
	for (const id of ["TASK-1", "TASK-2"]) {
		const threadId = f.jobs.get(id)!.implementerId!;
		threads.push(threadId);
		f.views.get(threadId)!.thread.status = "interrupted";
		f.views.get(threadId)!.turnFailure = "usage-limit";
	}
	await f.service.tick(actor);
	expect(threads).toHaveLength(2);
	for (const id of ["TASK-1", "TASK-2"]) expect(f.jobs.get(id)?.state).toBe("quota-wait");
	// A missing read leaves both waits pending; the first read came from recording the wait, and
	// each due cycle thereafter shares exactly one account read.
	for (const cycle of [1, 2, 3]) {
		clock.advance(QUOTA_CHECK_MS);
		await f.service.tick(actor);
		expect(readQuotaWindows).toHaveBeenCalledTimes(cycle + 1);
		for (const id of ["TASK-1", "TASK-2"]) {
			expect(f.jobs.get(id)?.state).toBe("quota-wait");
			expect(f.jobs.get(id)?.quotaWait?.nextCheckAt).toBe(clock.time() + QUOTA_CHECK_MS);
		}
	}
	// A failing reader is inconclusive evidence and keeps both waits pending as well.
	readQuotaWindows.mockRejectedValue(new Error("rate limits unavailable"));
	clock.advance(QUOTA_CHECK_MS);
	await f.service.tick(actor);
	for (const id of ["TASK-1", "TASK-2"]) expect(f.jobs.get(id)?.state).toBe("quota-wait");
	// Confirmed headroom resumes each interrupted operation exactly once in the same tick.
	readQuotaWindows.mockResolvedValue(headroomWindows());
	const dispatches = f.agents.dispatch.mock.calls.length;
	clock.advance(QUOTA_CHECK_MS);
	await f.service.tick(actor);
	expect(readQuotaWindows).toHaveBeenCalledTimes(6);
	expect(f.agents.dispatch.mock.calls.length).toBe(dispatches + 2);
	for (const id of ["TASK-1", "TASK-2"]) expect(f.jobs.get(id)?.quotaWait).toBeUndefined();
});

test("a restarted service keeps persisted quota waits and startup recovery classifies the interruption", async () => {
	const clock = quotaClock();
	const readQuotaWindows = vi.fn(async () => exhaustedWindows());
	const f = namedFixture(undefined, undefined, undefined, readQuotaWindows, clock.now);
	const agent = await f.addAgent("OpenAI implementer");
	const ticket = f.create("TASK-1");
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	const threadId = f.jobs.get(ticket.id)!.implementerId!;
	const workspaceId = f.jobs.get(ticket.id)!.workspaceId;
	// A restart while the turn runs leaves an interrupted view that startup recovery must classify.
	f.views.get(threadId)!.thread.status = "interrupted";
	f.views.get(threadId)!.turnFailure = "usage-limit";
	await f.makeService().recover(actor);
	expect(f.jobs.get(ticket.id)).toMatchObject({
		state: "quota-wait",
		workspaceId,
		quotaWait: { threadId },
	});
	expect(readQuotaWindows).toHaveBeenCalledTimes(1);
	// The fresh service polls the persisted wait on schedule and resumes it on confirmed headroom.
	readQuotaWindows.mockResolvedValue(headroomWindows());
	clock.advance(QUOTA_CHECK_MS);
	const dispatches = f.agents.dispatch.mock.calls.length;
	await f.makeService().tick(actor);
	expect(f.jobs.get(ticket.id)?.quotaWait).toBeUndefined();
	expect(f.agents.dispatch.mock.calls.length).toBe(dispatches + 1);
	expect(f.agents.dispatch.mock.calls.at(-1)?.[1]).toBe(threadId);
});

test("stopped dispatch retains control of when quota-resumed work starts", async () => {
	const clock = quotaClock();
	let mode: "running" | "stopped" = "stopped";
	const readQuotaWindows = vi.fn(async () => exhaustedWindows());
	const f = namedFixture(() => mode, undefined, undefined, readQuotaWindows, clock.now);
	const agent = await f.addAgent("OpenAI implementer");
	const ticket = f.create("TASK-1");
	await f.service.settings(actor, ticket, { skipPlanning: true, implementerAgentId: agent.id });
	await f.service.move(actor, ticket, { status: "todo" });
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("queued");
	expect(f.agents.dispatch).not.toHaveBeenCalled();
	const threadId = f.views.size ? [...f.views.keys()][0] : undefined;
	expect(threadId).toBeUndefined();
	// With dispatch stopped the work stays queued; the interrupted view cannot be simulated yet.
	mode = "running";
	await f.service.tick(actor);
	const running = f.jobs.get(ticket.id)!;
	expect(running.state).toBe("running");
	f.views.get(running.implementerId!)!.thread.status = "interrupted";
	f.views.get(running.implementerId!)!.turnFailure = "usage-limit";
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("quota-wait");
	// Confirmed headroom queues the resumed work but stopped dispatch holds the dispatch.
	mode = "stopped";
	readQuotaWindows.mockResolvedValue(headroomWindows());
	clock.advance(QUOTA_CHECK_MS);
	await f.service.tick(actor);
	expect(f.jobs.get(ticket.id)?.state).toBe("queued");
	expect(f.agents.dispatch).toHaveBeenCalledTimes(1);
	// Resuming dispatch releases exactly one queued operation.
	mode = "running";
	await f.service.tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
	expect(f.jobs.get(ticket.id)?.state).toBe("running");
	await f.service.tick(actor);
	expect(f.agents.dispatch).toHaveBeenCalledTimes(2);
});

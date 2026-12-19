import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import type { TicketHistoryEvent } from "@forge/contracts/tickets";
import { afterEach, expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { TicketHistoryService } from "./ticket-history-service.ts";
import { TicketHistoryStore, type WorkflowHistoryIntent } from "./ticket-history-store.ts";
import { TicketStore } from "./ticket-store.ts";
import { TicketWorkflowStore } from "./ticket-workflow-store.ts";
import type { TicketWorkflowRecord } from "./types.ts";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of cleanup.splice(0).reverse()) await close();
});
const at = "2026-11-13T12:00:00.000Z";
async function setup() {
	const directory = await mkdtemp(join(tmpdir(), "forge-history-"));
	cleanup.push(() => rm(directory, { recursive: true, force: true }));
	const db = new SqliteDatabase(join(directory, "db.sqlite"));
	cleanup.push(() => db.close());
	await db.initialize();
	const projectId = "123e4567-e89b-42d3-a456-426614174000";
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt: at });
	const tickets = new TicketStore(db, () => new Date(at));
	await tickets.initialize();
	const workflow = new TicketWorkflowStore(db, () => new Date(at));
	await workflow.initialize();
	const history = new TicketHistoryStore(db, () => new Date(at));
	const ticket = await tickets.insert({ title: "History", description: "private scope", projectId }, at);
	return { directory, db, tickets, workflow, history, ticket };
}

test("ordered visits are atomic, survive archive/restart, and ignore reordering", async () => {
	const { directory, db, tickets, workflow, history, ticket } = await setup();
	await expect(
		tickets.insert({ title: "Rejected", description: "", projectId: "123e4567-e89b-42d3-a456-426614174099" }, at),
	).rejects.toThrow();
	expect(await db.all("SELECT type FROM ticket_history WHERE ticketId=?", [ticket.id])).toEqual([
		{ type: "status" },
		{ type: "ticket-created" },
	]);
	const job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	await workflow.save(job, { status: "todo" });
	const before = await history.read(ticket.id);
	await workflow.save(job, { status: "todo" });
	expect(await history.read(ticket.id)).toEqual(before);
	await tickets.move(ticket.id, { status: "backlog" });
	await tickets.move(ticket.id, { status: "todo" });
	await tickets.move(ticket.id, { status: "in-progress" });
	await db.run(
		"CREATE TRIGGER reject_done BEFORE UPDATE OF status ON tickets WHEN NEW.status='done' BEGIN SELECT RAISE(ABORT,'blocked'); END",
	);
	const snapshot = await history.read(ticket.id);
	await expect(workflow.save({ ...job, state: "idle" }, { status: "done" })).rejects.toThrow();
	expect(await history.read(ticket.id)).toEqual(snapshot);
	expect((await workflow.get(ticket.id))?.state).toBe("queued");
	await tickets.move(ticket.id, { status: "backlog" });
	await tickets.archive(ticket.id, at);
	await db.close();
	const reopened = new SqliteDatabase(join(directory, "db.sqlite"));
	cleanup.push(() => reopened.close());
	await reopened.initialize();
	await new TicketStore(reopened).initialize();
	const result = await new TicketHistoryStore(reopened).read(ticket.id);
	expect(result.events.filter((event) => event.type === "status").map((event) => event.status)).toEqual([
		"backlog",
		"todo",
		"backlog",
		"todo",
		"in-progress",
		"backlog",
	]);
	expect(result.events.at(-2)?.type).toBe("canceled");
	expect(result.bootstrapped).toBe(false);
});

test("upgrades legacy ticket history before the first workflow write after restart", async () => {
	const { directory, db, ticket } = await setup();
	await db.run("ALTER TABLE ticket_history DROP COLUMN subtaskNumber");
	await db.run("ALTER TABLE ticket_history DROP COLUMN handoffNumber");
	await db.close();
	const reopened = new SqliteDatabase(join(directory, "db.sqlite"));
	cleanup.push(() => reopened.close());
	await reopened.initialize();
	const tickets = new TicketStore(reopened);
	await tickets.initialize();
	await tickets.initialize();
	const workflow = new TicketWorkflowStore(reopened, () => new Date(at));
	await workflow.initialize();
	await workflow.save(
		{ ticketId: ticket.id, phase: "implementation", state: "dispatching", mergeAttempts: 0 },
		{ status: "in-progress" },
		{ implementationAttempt: "starting", subtaskNumber: 2 },
	);
	const { events } = await new TicketHistoryStore(reopened).read(ticket.id);
	expect(events[0]).toMatchObject({ type: "status", status: "backlog", at });
	expect(events[0]).not.toHaveProperty("subtaskNumber");
	expect(events).toContainEqual(expect.objectContaining({ type: "implementing-subtask", subtaskNumber: 2 }));
	// Legacy and unnumbered handoff rows omit the field entirely for the API response.
	await workflow.save(
		{ ticketId: ticket.id, phase: "implementation", state: "queued", handoffAttempts: 1, mergeAttempts: 0 },
		undefined,
		{ handedOff: true },
	);
	await workflow.save(
		{ ticketId: ticket.id, phase: "implementation", state: "queued", handoffAttempts: 2, mergeAttempts: 0 },
		undefined,
		{ handedOff: true, handoffNumber: 2 },
	);
	const upgraded = await new TicketHistoryStore(reopened).read(ticket.id);
	expect(upgraded.events.filter((event) => event.type === "handed-off").map((event) => event.handoffNumber)).toEqual([
		undefined,
		2,
	]);
});

test("additive bootstrap uses recording time and is idempotent without inventing past transitions", async () => {
	const { db, tickets, history, ticket } = await setup();
	// Model the pre-history schema with an existing archived ticket.
	await db.run("DELETE FROM ticket_history WHERE ticketId=?", [ticket.id]);
	await tickets.move(ticket.id, { status: "done" });
	await db.run("DELETE FROM ticket_history WHERE ticketId=?", [ticket.id]);
	await tickets.archive(ticket.id, at);
	await tickets.initialize();
	await tickets.initialize();
	const result = await history.read(ticket.id);
	expect(result).toMatchObject({
		recordedFrom: at,
		bootstrapped: true,
		events: [{ status: "done", at, type: "status" }],
	});
	expect(result.events).toHaveLength(1);
});

test("workflow milestones preserve revisions, failures, retries, merge attempts and cleanup without private contents", async () => {
	const { workflow, history, ticket } = await setup();
	let job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	const save = async (change: Partial<TicketWorkflowRecord>) => {
		job = { ...job, ...change };
		await workflow.save(job);
		await workflow.save(job);
	};
	await workflow.save(job, { status: "in-progress" });
	await save({ state: "dispatching" });
	await save({ state: "idle", plan: { revision: 1, text: "SECRET PLAN" } });
	await save({ state: "queued", message: "SECRET FEEDBACK" });
	await save({ state: "dispatching" });
	await save({ state: "idle", plan: { revision: 2, text: "SECRET PLAN" } });
	await save({ approvedRevision: 2, phase: "implementation", state: "queued" });
	await save({ state: "setup-failed" });
	await save({ state: "queued" });
	await save({ state: "dispatching" });
	await save({ state: "running", turnId: "private-turn" });
	await save({ state: "merge-queued", resultSha: "a".repeat(40) });
	await save({ phase: "rebase", state: "queued", mergeAttempts: 1 });
	await save({ state: "dispatching" });
	await save({ state: "failed" });
	await save({ state: "queued" });
	await save({ state: "dispatching" });
	await save({ state: "merge-queued", resultSha: "b".repeat(40) });
	await workflow.save({ ...job, state: "idle" }, { status: "done" });
	await workflow.save({ ...job, state: "idle" }, { status: "done" });
	await save({ workspaceCleaned: true, state: "idle" });
	const result = await history.read(ticket.id);
	expect(result.events.filter((event) => event.type === "failure")).toHaveLength(2);
	expect(result.events.filter((event) => event.type === "retry")).toHaveLength(2);
	expect(result.events.filter((event) => event.type === "merged")).toHaveLength(1);
	// The revision attempt's own work row is settled checked; validation adds no revision marker.
	expect(result.events.filter((event) => event.type === "revising-plan").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"completed",
	]);
	expect(result.events.filter((event) => event.type === "plan-created")).toHaveLength(1);
	expect(result.events.filter((event) => event.type === "plan-adjusted")).toHaveLength(0);
	expect(result.events).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ type: "merged" }),
			expect.objectContaining({ type: "cleanup", outcome: "completed" }),
		]),
	);
	expect(JSON.stringify(result)).not.toMatch(/SECRET|private-turn|resultSha|workspaceId/u);
});

test("a plan revision approved in the same save records approval without awaiting approval", async () => {
	const { workflow, history, ticket } = await setup();
	let job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	const save = async (change: Partial<TicketWorkflowRecord>, intent?: WorkflowHistoryIntent) => {
		job = { ...job, ...change };
		await workflow.save(job, undefined, intent);
	};
	await workflow.save(job, { status: "in-progress" });
	await save({ state: "dispatching" }, { planningAttempt: "planning" });
	await save({ state: "idle", plan: { revision: 1, text: "Plan" } });
	// Owner feedback opens a revision attempt whose saved revision settles its own work row.
	await save({ state: "queued", message: "Feedback" });
	await save({ state: "dispatching" }, { planningAttempt: "revising-plan" });
	await save(
		{ phase: "implementation", state: "queued", plan: { revision: 2, text: "Plan" }, approvedRevision: 2 },
		{ planApproved: true },
	);
	const events = (await history.read(ticket.id)).events;
	expect(events.filter((event) => event.type === "plan-created")).toHaveLength(1);
	expect(events.filter((event) => event.type === "plan-approved")).toHaveLength(1);
	// Only the unapproved first revision requests approval; the approved revision adds none.
	expect(events.filter((event) => event.type === "awaiting-approval")).toHaveLength(1);
	expect(events.filter((event) => event.type === "plan-adjusted")).toHaveLength(0);
	expect(events.filter((event) => event.type === "revising-plan").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"completed",
	]);
	// A retained approval copied during scheduling creates no new acceptance event.
	await save({ phase: "implementation", state: "queued", approvedRevision: undefined });
	await save({ phase: "implementation", state: "queued", approvedRevision: 2 });
	expect((await history.read(ticket.id)).events.filter((event) => event.type === "plan-approved")).toHaveLength(1);
});
test("invalid revision output fails the attempt and a retry starts a fresh one", async () => {
	const { workflow, history, ticket } = await setup();
	let job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	const save = async (change: Partial<TicketWorkflowRecord>, intent?: WorkflowHistoryIntent) => {
		job = { ...job, ...change };
		await workflow.save(job, undefined, intent);
	};
	await workflow.save(job, { status: "in-progress" });
	await save({ state: "dispatching" }, { planningAttempt: "planning" });
	await save({ state: "idle", plan: { revision: 1, text: "Plan" } });
	// Owner feedback opens a revision attempt that fails on invalid plan output.
	await save({ state: "queued", message: "Feedback" });
	await save({ state: "dispatching" }, { planningAttempt: "revising-plan" });
	await save({ state: "failed" });
	// The retry opens a fresh attempt whose saved revision checks its own row.
	await save({ state: "queued" });
	await save({ state: "dispatching" }, { planningAttempt: "revising-plan" });
	await save({ state: "idle", plan: { revision: 2, text: "Plan" } });
	const events = (await history.read(ticket.id)).events;
	expect(events.filter((event) => event.type === "revising-plan").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"failed",
		"queued",
		"completed",
	]);
	expect(events.filter((event) => event.type === "retry")).toHaveLength(1);
	expect(events.filter((event) => event.type === "plan-created")).toHaveLength(1);
});
test("two feedback rounds record two distinct revision attempts", async () => {
	const { workflow, history, ticket } = await setup();
	let job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	const save = async (change: Partial<TicketWorkflowRecord>, intent?: WorkflowHistoryIntent) => {
		job = { ...job, ...change };
		await workflow.save(job, undefined, intent);
	};
	await workflow.save(job, { status: "in-progress" });
	await save({ state: "dispatching" }, { planningAttempt: "planning" });
	await save({ state: "idle", plan: { revision: 1, text: "Plan" } });
	for (const revision of [2, 3]) {
		await save({ state: "queued", message: "Feedback" });
		await save({ state: "dispatching" }, { planningAttempt: "revising-plan" });
		await save({ state: "idle", plan: { revision, text: "Plan" } });
	}
	const outcomes = (await history.read(ticket.id)).events
		.filter((event) => event.type === "revising-plan")
		.map(({ outcome }) => outcome);
	expect(outcomes).toEqual(["queued", "completed", "queued", "completed"]);
	expect((await history.read(ticket.id)).events.filter((event) => event.type === "plan-created")).toHaveLength(1);
});
test("returning to Backlog cancels the open revision attempt", async () => {
	const { workflow, history, ticket } = await setup();
	let job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	const save = async (change: Partial<TicketWorkflowRecord>, intent?: WorkflowHistoryIntent) => {
		job = { ...job, ...change };
		await workflow.save(job, undefined, intent);
	};
	await workflow.save(job, { status: "in-progress" });
	await save({ state: "idle", plan: { revision: 1, text: "Plan" } });
	await save({ state: "queued", message: "Feedback" });
	await save({ state: "dispatching" }, { planningAttempt: "revising-plan" });
	expect(
		(await history.read(ticket.id)).events.filter((event) => event.type === "revising-plan").at(-1)?.outcome,
	).toBe("working");
	await workflow.save({ ...job, state: "idle" }, { status: "backlog" });
	const outcomes = (await history.read(ticket.id)).events
		.filter((event) => event.type === "revising-plan")
		.map(({ outcome }) => outcome);
	expect(outcomes).toEqual(["queued", "canceled"]);
});
test("waiting and resuming keep one planning row while stale observations are rejected", async () => {
	const { workflow, history, ticket } = await setup();
	const plannerId = "123e4567-e89b-42d3-a456-426614174000";
	let job: TicketWorkflowRecord = {
		ticketId: ticket.id,
		phase: "planning",
		state: "queued",
		mergeAttempts: 0,
		plannerId,
	};
	const save = async (change: Partial<TicketWorkflowRecord>, intent?: WorkflowHistoryIntent) => {
		job = { ...job, ...change };
		await workflow.save(job, undefined, intent);
	};
	await workflow.save(job, { status: "in-progress" });
	await save({ state: "idle", plan: { revision: 1, text: "Plan" } });
	await save({ state: "queued", message: "Feedback" });
	await save({ state: "dispatching", turnId: "turn-1" }, { planningAttempt: "revising-plan" });
	const agent = {
		id: plannerId,
		workspaceId: plannerId,
		projectId: plannerId,
		title: "Planner",
		createdAt: at,
		managed: true,
		turnId: "turn-1",
		requests: [],
	};
	await history.observe({ ...agent, status: "waiting" });
	await history.observe({ ...agent, status: "waiting" });
	await save({ state: "running", turnId: "turn-1" });
	await history.observe({ ...agent, status: "running" });
	// A duplicate or stale observation of an earlier turn cannot settle the successor row.
	await history.observe({ ...agent, status: "waiting" });
	await history.observe({ ...agent, status: "failed", turnId: "older-turn" });
	const events = (await history.read(ticket.id)).events;
	expect(events.filter((event) => event.type === "revising-plan").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"working",
	]);
	expect(events.filter((event) => event.type === "action-required")).toHaveLength(2);
	expect(events.filter((event) => event.type === "resumed")).toHaveLength(1);
	expect(events.filter((event) => event.type === "failure")).toHaveLength(0);
	// Saving the revision checks the same row that opened the attempt.
	await save({ state: "idle", plan: { revision: 2, text: "Plan" } });
	const settled = (await history.read(ticket.id)).events.filter((event) => event.type === "revising-plan");
	expect(settled.map(({ outcome }) => outcome)).toEqual(["queued", "completed"]);
});
test("agent synchronization records waiting/resume independently, suppresses repeats and rejects abandoned turns", async () => {
	const { workflow, history, ticket, tickets } = await setup();
	const id = "123e4567-e89b-42d3-a456-426614174000";
	const job: TicketWorkflowRecord = {
		ticketId: ticket.id,
		phase: "planning",
		state: "running",
		mergeAttempts: 0,
		plannerId: id,
		turnId: "turn-1",
		workspaceId: id,
	};
	await workflow.save(job, { status: "in-progress" });
	const agent = {
		id,
		workspaceId: id,
		projectId: id,
		title: "Agent",
		createdAt: at,
		managed: true,
		turnId: "turn-1",
		status: "waiting" as const,
		requests: [],
	};
	await history.observe(agent);
	await history.observe(agent);
	await history.observe({ ...agent, status: "running" });
	await history.observe({ ...agent, status: "waiting" });
	expect((await history.read(ticket.id)).events.filter((event) => event.type === "action-required")).toHaveLength(2);
	await tickets.move(ticket.id, { status: "backlog" });
	await workflow.save({ ...job, state: "resetting", resetStage: "cleanup" });
	const before = await history.read(ticket.id);
	await history.observe({ ...agent, status: "failed" });
	await history.observe({ ...agent, status: "running", turnId: "older-turn" });
	expect(await history.read(ticket.id)).toEqual(before);
	expect(before.events.at(-1)).toMatchObject({ type: "cleanup", status: "in-progress" });
});

test("cursor pages are bounded and deterministic even when timestamps tie", async () => {
	const { tickets, history, ticket } = await setup();
	for (let i = 0; i < 105; i++) await tickets.move(ticket.id, { status: i % 2 ? "backlog" : "todo" });
	const service = new TicketHistoryService(history, { get: async () => undefined });
	const first = await service.read(ticket.id, 0);
	const second = await service.read(ticket.id, first.nextCursor!);
	expect(first.events).toHaveLength(100);
	expect(second.events).toHaveLength(59);
	expect(second.nextCursor).toBeUndefined();
	expect(second.events[0]!.id).toBeGreaterThan(first.nextCursor!);
	expect(new Set([...first.events, ...second.events].map((event) => event.id)).size).toBe(159);
});

test("admission precedes dispatch and waiting activity without duplicating milestones", async () => {
	const { workflow, history, ticket } = await setup();
	const id = "123e4567-e89b-42d3-a456-426614174000";
	const job: TicketWorkflowRecord = {
		ticketId: ticket.id,
		phase: "planning",
		state: "dispatching",
		mergeAttempts: 0,
		plannerId: id,
		workspaceId: id,
	};
	await workflow.save({ ...job, state: "queued" }, { status: "todo" });
	await workflow.save({ ...job, state: "queued" }, { status: "in-progress" });
	await workflow.save(job);
	await history.observe({
		id,
		projectId: id,
		workspaceId: id,
		title: "Planner",
		createdAt: at,
		managed: true,
		turnId: "turn",
		status: "waiting",
		requests: [],
	});
	const running = { ...job, state: "running" as const, turnId: "turn" };
	await workflow.save(running);
	const snapshot = await history.read(ticket.id);
	await workflow.save(running);
	expect(await history.read(ticket.id)).toEqual(snapshot);
	expect(snapshot.events.slice(-2)).toMatchObject([
		{ type: "planning", outcome: "working", status: "in-progress" },
		{ type: "action-required", outcome: "action-required", status: "in-progress" },
	]);
});

test("merge and setup retries retain distinct failures even when the last turn identity is unchanged", async () => {
	const { workflow, history, ticket } = await setup();
	const job: TicketWorkflowRecord = {
		ticketId: ticket.id,
		phase: "rebase",
		state: "merge-queued",
		mergeAttempts: 3,
		implementerId: "123e4567-e89b-42d3-a456-426614174000",
		turnId: "completed-turn",
	};
	await workflow.save(job, { status: "in-progress" });
	await workflow.save({ ...job, state: "failed" });
	await workflow.save(job);
	await workflow.save({ ...job, state: "failed" });
	await workflow.save({ ...job, state: "queued" });
	await workflow.save({ ...job, state: "setup-failed" });
	const events = (await history.read(ticket.id)).events;
	expect(events.filter((event) => event.type === "failure")).toHaveLength(3);
	expect(events.filter((event) => event.type === "retry")).toHaveLength(2);
});

test("cancellation associates existing execution cleanup before moving its known status visit", async () => {
	for (const status of ["todo", "in-progress"] as const) {
		const { tickets, ticket, workflow, history } = await setup();
		await tickets.move(ticket.id, { status });
		const job: TicketWorkflowRecord = {
			ticketId: ticket.id,
			phase: "planning",
			state: "resetting",
			mergeAttempts: 0,
			resetStage: "stopping",
			abandonment: { workspaceId: "123e4567-e89b-42d3-a456-426614174000" },
		};
		await workflow.save(job, { status: "backlog" });
		await workflow.save({ ...job, resetStage: "cleanup" });
		expect((await history.read(ticket.id)).events.at(-1)).toMatchObject({
			type: "cleanup",
			outcome: "working",
			status,
		});
	}
});

test("new fact types parse additively in append order even when timestamps tie", async () => {
	const { db, history, ticket } = await setup();
	expect((await history.read(ticket.id)).events).toEqual([
		expect.objectContaining({ type: "status", outcome: "completed" }),
		expect.objectContaining({ type: "ticket-created", outcome: "completed" }),
	]);
	const types = [
		"workflow-selected",
		"agent-assigned",
		"title-updated",
		"description-updated",
		"model-provider-assigned",
	] as const;
	for (const type of types)
		await db.run(
			"INSERT INTO ticket_history(ticketId,at,status,type,outcome,subtaskNumber) VALUES(?,?,'backlog',?,'completed',NULL)",
			[ticket.id, at, type],
		);
	const rows = (await history.read(ticket.id)).events;
	// Append order is authoritative regardless of the equal timestamps.
	expect(rows.map(({ type, id }) => [type, id])).toEqual([
		["status", 1],
		["ticket-created", 2],
		...types.map((type, index) => [type, index + 3]),
	]);
	expect(rows.every(({ subtaskNumber }) => subtaskNumber === undefined)).toBe(true);
});

test("settlements settle tracked work rows by exact target and survive restart", async () => {
	const { directory, db, history, ticket } = await setup();
	const insert = async (type: string, outcome: string, subtaskNumber?: number) => {
		await db.run(
			"INSERT INTO ticket_history(ticketId,at,status,type,outcome,subtaskNumber) VALUES(?,?, 'in-progress',?,?,?)",
			[ticket.id, at, type, outcome, subtaskNumber ?? null],
		);
	};
	await insert("worktree-created", "working");
	await insert("worktree-cleaned-up", "working");
	await insert("implementing-subtask", "working", 1);
	const recorded = (await history.read(ticket.id)).events;
	const [worktree, cleaned, subtask] = recorded.slice(-3);
	expect([worktree?.outcome, cleaned?.outcome, subtask?.outcome]).toEqual(["working", "working", "working"]);
	expect(subtask?.subtaskNumber).toBe(1);
	await history.settle(worktree!.id, "completed");
	// An explicit target settles the referenced row instead of the start row itself.
	await history.settle(worktree!.id, "failed", cleaned!.id);
	await history.settle(subtask!.id, "failed");
	await expect(history.settle(worktree!.id, "unknown" as TicketHistoryEvent["outcome"])).rejects.toThrow();
	const settled = (await history.read(ticket.id)).events;
	expect(settled).toHaveLength(recorded.length);
	expect(settled.map(({ type, outcome }) => [type, outcome])).toEqual([
		["status", "completed"],
		["ticket-created", "completed"],
		["worktree-created", "completed"],
		["worktree-cleaned-up", "failed"],
		["implementing-subtask", "failed"],
	]);
	await db.close();
	const reopened = new SqliteDatabase(join(directory, "db.sqlite"));
	cleanup.push(() => reopened.close());
	await reopened.initialize();
	const restarted = await new TicketHistoryStore(reopened).read(ticket.id);
	expect(restarted.events.map(({ type, outcome }) => [type, outcome])).toEqual(
		settled.map(({ type, outcome }) => [type, outcome]),
	);
});

test("committed provider assignments are recorded once, on the visit that owns them", async () => {
	const { workflow, history, ticket } = await setup();
	const job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 };
	const providerId = "123e4567-e89b-42d3-a456-426614174009";
	const replacementId = "123e4567-e89b-42d3-a456-426614174010";
	await workflow.save(job, { status: "todo" });
	// The initial committed assignment lands on the Ready visit, before the In progress move.
	await workflow.save({ ...job, reservation: providerId }, { status: "in-progress" });
	let events = (await history.read(ticket.id)).events;
	expect(events.filter((event) => event.type === "model-provider-assigned")).toHaveLength(1);
	const assigned = events.find((event) => event.type === "model-provider-assigned")!;
	expect(assigned).toMatchObject({ status: "todo", outcome: "completed" });
	expect(events.at(events.indexOf(assigned) + 1)).toMatchObject({ type: "status", status: "in-progress" });
	// Repeated saves of the same assignment append nothing.
	await workflow.save({ ...job, reservation: providerId });
	await workflow.save({ ...job, reservation: providerId }, { status: "in-progress" });
	expect((await history.read(ticket.id)).events).toHaveLength(events.length);
	// A later replacement is recorded on the visit that owns it.
	await workflow.save({ ...job, reservation: replacementId });
	events = (await history.read(ticket.id)).events;
	expect(events.filter((event) => event.type === "model-provider-assigned")).toHaveLength(2);
	expect(events.at(-1)).toMatchObject({ type: "model-provider-assigned", status: "in-progress" });
});

test("a reused worktree records creation once across recovery saves", async () => {
	const { tickets, workflow, history, ticket } = await setup();
	const job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "running", mergeAttempts: 0 };
	const workspaceId = "123e4567-e89b-42d3-a456-426614174011";
	await workflow.save({ ...job, workspaceId }, { status: "in-progress" });
	await workflow.save({ ...job, workspaceId });
	expect((await history.read(ticket.id)).events.filter((event) => event.type === "worktree-created")).toHaveLength(1);
	// Returning to Backlog opens a new visit; a fresh workspace records its own creation.
	await tickets.move(ticket.id, { status: "backlog" });
	const nextWorkspaceId = "123e4567-e89b-42d3-a456-426614174012";
	await workflow.save({ ...job, workspaceId: nextWorkspaceId }, { status: "in-progress" });
	const created = (await history.read(ticket.id)).events.filter((event) => event.type === "worktree-created");
	expect(created).toHaveLength(2);
	expect(created[0]!.visitId).not.toBe(created[1]!.visitId);
});

test("late cleanup appends last and belongs to the workspace's original visit", async () => {
	const { tickets, workflow, history, ticket } = await setup();
	const job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "running", mergeAttempts: 0 };
	const workspaceId = "123e4567-e89b-42d3-a456-426614174013";
	await workflow.save({ ...job, workspaceId }, { status: "in-progress" });
	const created = (await history.read(ticket.id)).events.find((event) => event.type === "worktree-created")!;
	// The ticket returns to Backlog before cleanup finishes; cleanup stays with the execution visit.
	await tickets.move(ticket.id, { status: "backlog" });
	await workflow.save({ ...job, workspaceId, workspaceCleaned: true });
	const events = (await history.read(ticket.id)).events;
	const cleaned = events.filter((event) => event.type === "worktree-cleaned-up");
	expect(cleaned).toHaveLength(1);
	expect(cleaned[0]!.visitId).toBe(created.visitId);
	expect(cleaned[0]!.id).toBe(events.at(-1)!.id);
});

test("cleanup failure records a failure and successful cleanup records the row", async () => {
	const { workflow, history, ticket } = await setup();
	const job: TicketWorkflowRecord = { ticketId: ticket.id, phase: "planning", state: "running", mergeAttempts: 0 };
	const workspaceId = "123e4567-e89b-42d3-a456-426614174014";
	await workflow.save({ ...job, workspaceId }, { status: "in-progress" });
	await workflow.save({ ...job, workspaceId, cleanupFailed: true });
	const failed = (await history.read(ticket.id)).events;
	expect(failed.filter((event) => event.type === "failure")).toHaveLength(1);
	expect(failed.at(-1)).toMatchObject({ type: "failure", outcome: "failed" });
	await workflow.save({ ...job, workspaceId, cleanupFailed: undefined, workspaceCleaned: true });
	const events = (await history.read(ticket.id)).events;
	expect(events.filter((event) => event.type === "failure")).toHaveLength(1);
	expect(events.filter((event) => event.type === "worktree-cleaned-up")).toHaveLength(1);
	expect(events.at(-1)).toMatchObject({ type: "worktree-cleaned-up", outcome: "completed" });
});

test("a repeated Done transition records exactly one merged row under the Done visit", async () => {
	const { workflow, history, ticket } = await setup();
	const job: TicketWorkflowRecord = {
		ticketId: ticket.id,
		phase: "planning",
		state: "idle",
		mergeAttempts: 0,
		resultSha: "a".repeat(40),
	};
	await workflow.save(job, { status: "in-progress" });
	await workflow.save(job, { status: "done" });
	await workflow.save(job, { status: "done" });
	const events = (await history.read(ticket.id)).events;
	expect(events.filter((event) => event.type === "merged")).toHaveLength(1);
	const merged = events.find((event) => event.type === "merged")!;
	expect(merged).toMatchObject({ outcome: "completed", status: "done" });
	expect(merged.visitId).toBe(events.find((event) => event.type === "status" && event.status === "done")!.visitId);
});

const implementationFixture = async () => {
	const context = await setup();
	let job: TicketWorkflowRecord = {
		ticketId: context.ticket.id,
		phase: "implementation",
		state: "queued",
		mergeAttempts: 0,
	};
	const save = async (change: Partial<TicketWorkflowRecord>, intent?: WorkflowHistoryIntent) => {
		job = { ...job, ...change };
		await context.workflow.save(job, undefined, intent);
	};
	const events = async () => (await context.history.read(context.ticket.id)).events;
	const admit = async () => {
		await context.workflow.save(job, { status: "in-progress" });
	};
	const moveToBacklog = async () => {
		await context.workflow.save(job, { status: "backlog" });
	};
	return { ...context, save, events, admit, moveToBacklog };
};

test("a one-shot attempt records one work row settled by its verified candidate", async () => {
	const { save, events, admit } = await implementationFixture();
	await admit();
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	await save({ state: "running", turnId: "turn-1" });
	await save({ state: "merge-queued", resultSha: "a".repeat(40) });
	const recorded = await events();
	expect(recorded.filter((event) => event.type === "implementing").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"completed",
	]);
	expect(
		recorded.filter((event) => ["planning", "revising-plan", "plan-created", "plan-approved"].includes(event.type)),
	).toHaveLength(0);
	expect(recorded.filter((event) => event.type === "implemented")).toHaveLength(1);
});

test("consecutive subtask attempts record numbered rows settled by each advance", async () => {
	const { save, events, admit } = await implementationFixture();
	await admit();
	await save({ state: "dispatching" }, { implementationAttempt: "starting", subtaskNumber: 1 });
	await save({ state: "running", turnId: "turn-1" });
	// The completed subtask advances the index, settling its attempt without opening a retry.
	await save({ state: "queued", subtaskIndex: 1, implementerId: undefined });
	await save({ state: "dispatching" }, { implementationAttempt: "starting", subtaskNumber: 2 });
	await save({ state: "running", turnId: "turn-2" });
	const recorded = await events();
	const subtasks = recorded.filter((event) => event.type === "implementing-subtask");
	expect(subtasks.map(({ subtaskNumber, outcome }) => [subtaskNumber, outcome])).toEqual([
		[1, "completed"],
		[2, "working"],
	]);
	// Only queue markers remain as plain implementation rows; no attempt is left orphaned spinning.
	expect(recorded.filter((event) => event.type === "implementing").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"queued",
	]);
	expect(recorded.filter((event) => event.type === "retry")).toHaveLength(0);
});

test("a handoff settles the attempt, marks the handoff, then the successor spins", async () => {
	const { save, events, admit } = await implementationFixture();
	await admit();
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	await save({ state: "running", turnId: "turn-1" });
	await save(
		{ state: "queued", handoffAttempts: 1, implementerId: undefined },
		{ handedOff: true, handoffNumber: 1 },
	);
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	const recorded = await events();
	const handed = recorded.filter((event) => event.type === "handed-off");
	expect(handed).toHaveLength(1);
	expect(handed[0]).toMatchObject({ outcome: "completed", handoffNumber: 1 });
	expect(recorded.filter((event) => event.type === "implementing").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"completed",
		"queued",
		"working",
	]);
	// The checked handoff falls between the settled attempt and its successor's spinner.
	const handedOffIndex = recorded.findIndex((event) => event.type === "handed-off");
	expect(
		recorded
			.slice(0, handedOffIndex)
			.filter((event) => event.outcome === "completed" && event.type === "implementing"),
	).toHaveLength(1);
	expect(
		recorded
			.slice(handedOffIndex + 1)
			.filter((event) => event.outcome === "working" && event.type === "implementing"),
	).toHaveLength(1);
});

test("numbered handoffs round trip through storage while reassignments stay unnumbered", async () => {
	const { directory, db, ticket, save, events, admit } = await implementationFixture();
	await admit();
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	await save({ state: "running", turnId: "turn-1" });
	await save(
		{ state: "queued", handoffAttempts: 1, implementerId: undefined },
		{ handedOff: true, handoffNumber: 1 },
	);
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	await save(
		{ state: "queued", handoffAttempts: 2, implementerId: undefined },
		{ handedOff: true, handoffNumber: 2 },
	);
	await save({ state: "queued", implementerId: undefined }, { handedOff: true });
	expect((await events()).filter((event) => event.type === "handed-off").map((event) => event.handoffNumber)).toEqual(
		[1, 2, undefined],
	);
	await db.close();
	const reopened = new SqliteDatabase(join(directory, "db.sqlite"));
	cleanup.push(() => reopened.close());
	await reopened.initialize();
	const tickets = new TicketStore(reopened);
	await tickets.initialize();
	const workflow = new TicketWorkflowStore(reopened, () => new Date(at));
	await workflow.initialize();
	const restored = await new TicketHistoryStore(reopened).read(ticket.id);
	expect(restored.events.filter((event) => event.type === "handed-off").map((event) => event.handoffNumber)).toEqual([
		1,
		2,
		undefined,
	]);
});

test("an exhausted handoff loop settles the attempt failed without a handoff row", async () => {
	const { save, events, admit } = await implementationFixture();
	await admit();
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	await save({ state: "running", turnId: "turn-1" });
	await save({ state: "failed", completionFailure: "handoff-loop" });
	const recorded = await events();
	expect(recorded.filter((event) => event.type === "handed-off")).toHaveLength(0);
	expect(recorded.filter((event) => event.type === "implementing").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"failed",
	]);
	expect(recorded.filter((event) => event.type === "failure")).toHaveLength(1);
});

test("a merge conflict opens a rebasing row settled by the new candidate", async () => {
	const { save, events, admit } = await implementationFixture();
	await save({ state: "merge-queued", resultSha: "b".repeat(40) }, undefined);
	await admit();
	await save({ phase: "rebase", state: "queued", mergeAttempts: 1 });
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	await save({ state: "running", turnId: "turn-1" });
	await save({ phase: "implementation", state: "merge-queued", resultSha: "c".repeat(40) });
	const recorded = await events();
	expect(recorded.filter((event) => event.type === "rebasing").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"completed",
	]);
	expect(recorded.filter((event) => event.type === "implementing")).toHaveLength(0);
});

test("a capacity deferral and a Backlog move both cancel the open work row", async () => {
	const { save, events, admit, moveToBacklog } = await implementationFixture();
	await admit();
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	// A capacity deferral requeues the job without retry facts; the spinning row is canceled.
	await save({ state: "queued" });
	expect((await events()).filter((event) => event.type === "implementing").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"canceled",
		"queued",
	]);
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	await save({ state: "running" });
	// Returning to Backlog stops the unfinished step of the previous visit, like the projection.
	await moveToBacklog();
	expect((await events()).filter((event) => event.type === "implementing").map(({ outcome }) => outcome)).toEqual([
		"queued",
		"canceled",
		"queued",
		"canceled",
	]);
});

test("repeated dispatch saves open one work row without duplicating it", async () => {
	const { save, events, admit } = await implementationFixture();
	await admit();
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	await save({ state: "dispatching" }, { implementationAttempt: "starting" });
	const recorded = await events();
	expect(recorded.filter((event) => event.type === "implementing" && event.outcome === "working")).toHaveLength(1);
	expect(recorded.filter((event) => event.type === "implementing")).toHaveLength(2);
});

test("a retired Implementer's stale notifications cannot settle its successor, and settlements survive restart", async () => {
	const { save, events, admit, history, ticket, directory, db } = await implementationFixture();
	const retiredId = "123e4567-e89b-42d3-a456-4266141740a1";
	const successorId = "123e4567-e89b-42d3-a456-4266141740a2";
	const observe = (id: string, turnId: string, status: "waiting" | "running" | "failed") =>
		history.observe({
			id,
			workspaceId: id,
			projectId: id,
			title: id,
			createdAt: at,
			managed: true,
			turnId,
			requests: [],
			status,
		});
	await admit();
	await save(
		{ state: "dispatching", implementerId: retiredId, turnId: "turn-1" },
		{ implementationAttempt: "starting" },
	);
	await observe(retiredId, "turn-1", "running");
	await save(
		{ state: "queued", implementerId: undefined, turnId: undefined, previousTurnId: "turn-1" },
		{ handedOff: true },
	);
	await save(
		{ state: "dispatching", implementerId: successorId, turnId: "turn-2" },
		{ implementationAttempt: "starting" },
	);
	await observe(retiredId, "turn-1", "failed");
	await observe(retiredId, "turn-1", "waiting");
	expect((await events()).filter((event) => ["failure", "action-required"].includes(event.type))).toEqual([]);
	await observe(successorId, "turn-2", "waiting");
	const recorded = (await events()).filter((event) => ["resumed", "action-required"].includes(event.type));
	// Only the successor's own notification lands; the retired thread's notifications are stale.
	expect(recorded.map(({ type }) => type)).toEqual(["action-required"]);
	const before = await history.read(ticket.id);
	await db.close();
	const reopened = new SqliteDatabase(join(directory, "db.sqlite"));
	cleanup.push(() => reopened.close());
	await reopened.initialize();
	// Settlements are durable facts: a restart still shows the settled attempt and no reopened spinner.
	const restarted = new TicketHistoryStore(reopened, () => new Date(at));
	expect(await restarted.read(ticket.id)).toEqual(before);
});

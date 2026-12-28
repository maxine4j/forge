import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { AgentQueueStore } from "./agent-queue-store.ts";
import { TicketStore } from "./ticket-store.ts";
import { TicketWorkflowStore } from "./ticket-workflow-store.ts";
import { ticketWorkflowSummary, type TicketWorkflowRecord } from "./types.ts";

test("startup selects In progress threads and outstanding settlement without reading inactive tickets", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const projects = new ProjectStore(db);
		const tickets = new TicketStore(db);
		const workflows = new TicketWorkflowStore(db);
		await projects.initialize();
		await tickets.initialize();
		await workflows.initialize();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const createdAt = "2026-12-28T00:00:00.000Z";
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
		const active = { plannerId: randomUUID(), implementerId: randomUUID(), reviewerId: randomUUID() };
		for (const status of ["in-progress", "todo", "backlog", "done"] as const) {
			const ticket = await tickets.insert({ projectId, title: status, description: "" }, createdAt);
			await workflows.save(
				{
					ticketId: ticket.id,
					phase: "implementation",
					state: "idle",
					mergeAttempts: 0,
					...(status === "in-progress" ? active : { implementerId: randomUUID() }),
				},
				{ status },
			);
		}
		const resetting = await tickets.insert(
			{ projectId, title: "Returning to Backlog", description: "" },
			createdAt,
		);
		const resetReviewer = randomUUID();
		await workflows.save(
			{
				ticketId: resetting.id,
				phase: "implementation",
				state: "resetting",
				mergeAttempts: 0,
				abandonment: { reviewerId: resetReviewer },
			},
			{ status: "backlog" },
		);
		const cleanup = await tickets.insert({ projectId, title: "Merged", description: "" }, createdAt);
		const cleanupImplementer = randomUUID();
		await workflows.save(
			{
				ticketId: cleanup.id,
				phase: "implementation",
				state: "idle",
				mergeAttempts: 0,
				manualCleanupThreads: [cleanupImplementer],
			},
			{ status: "done" },
		);
		expect(await workflows.agentRecoveryThreads()).toEqual({
			ticketThreadIds: new Set([...Object.values(active), resetReviewer, cleanupImplementer]),
			stopping: new Set([resetReviewer, cleanupImplementer]),
		});
	} finally {
		await db.close();
	}
});

test("queue duration survives dispatch deferral and preserves the final provider and retry cause", async () => {
	const database = new SqliteDatabase(":memory:");
	await database.initialize();
	try {
		let now = Date.parse("2026-12-18T00:00:00Z");
		const started = now;
		const tickets = new TicketStore(database);
		const projects = new ProjectStore(database);
		await projects.initialize();
		await tickets.initialize();
		const workflows = new TicketWorkflowStore(database, () => new Date(now));
		await workflows.initialize();
		const queue = new AgentQueueStore(database);
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const providerId = "123e4567-e89b-42d3-a456-426614174001";
		const createdAt = new Date(now).toISOString();
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
		const ticket = await tickets.insert({ projectId, title: "Work", description: "" }, createdAt);
		const job = { ticketId: ticket.id, phase: "implementation" as const, mergeAttempts: 0 };
		await workflows.save({ ...job, state: "queued" }, { status: "todo" });
		now += 3000;
		expect((await queue.read(started, now)).queued).toEqual([
			{ providerId: null, providerKind: null, phase: "implementation", oldestMs: 3000, count: 1 },
		]);
		const pinned = {
			...job,
			reservation: providerId,
			implementationProviderSnapshot: {
				providerId,
				configuration: { kind: "openai" as const },
			},
		};
		await workflows.save({ ...pinned, state: "dispatching" }, { status: "in-progress" });
		now += 1000;
		await workflows.save({ ...pinned, state: "queued" });
		now += 2000;
		await workflows.save({ ...pinned, state: "running" });
		await workflows.save({ ...pinned, state: "failed" });
		await workflows.save({ ...pinned, state: "queued" });
		now += 2000;
		await workflows.save({ ...pinned, state: "running" });
		const scope = { providerId, providerKind: "openai", phase: "implementation" };
		expect(await queue.read(started, now)).toEqual({
			queued: [],
			samples: [
				{ ...scope, waitMs: 6000, retryCause: null },
				{ ...scope, waitMs: 2000, retryCause: "manual-retry" },
			],
		});
	} finally {
		await database.close();
	}
});

test("workflow intent and board movement are atomic, durable, and scheduled in board order", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-workflow-store-"));
	let db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const createdAt = "2026-11-03T00:00:00.000Z";
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
		let tickets = new TicketStore(db);
		await tickets.initialize();
		let jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const one = await tickets.insert({ projectId, title: "One", description: "" }, createdAt);
		const two = await tickets.insert({ projectId, title: "Two", description: "" }, createdAt);
		const job = {
			ticketId: one.id,
			phase: "planning" as const,
			state: "queued" as const,
			mergeAttempts: 0,
		};
		await jobs.save(job, { status: "todo" });
		await jobs.save({ ...job, ticketId: two.id }, { status: "todo", beforeId: one.id });
		expect((await jobs.list()).map((record) => record.ticketId)).toEqual([two.id, one.id]);
		await db.run(
			"CREATE TRIGGER reject_done BEFORE UPDATE OF status ON tickets WHEN NEW.status='done' BEGIN SELECT RAISE(ABORT,'blocked'); END",
		);
		await expect(jobs.save({ ...job, state: "idle" }, { status: "done" })).rejects.toThrow("ticket-unavailable");
		expect(await jobs.get(one.id)).toEqual(job);
		expect((await tickets.get(one.id))?.status).toBe("todo");
		await db.close();
		db = new SqliteDatabase(join(root, "db.sqlite"));
		await db.initialize();
		jobs = new TicketWorkflowStore(db);
		tickets = new TicketStore(db);
		expect(await jobs.get(one.id)).toEqual(job);
		expect((await tickets.get(one.id))?.status).toBe("todo");
		await jobs.save({ ...job, state: "idle" });
		const structured = {
			goals: "Goal",
			scope: "Scope",
			decisions: "Decision",
			acceptanceCriteria: "Criteria",
			tests: "Tests",
			subtasks: [
				{
					number: 1,
					title: "Work",
					files: "a.ts",
					dependencies: "None",
					expectedChanges: "Change",
					exclusions: "None",
					completionCriteria: "Done",
				},
			],
		};
		const savedPlan = { revision: 1, text: "Original", structured };
		await jobs.save({ ...job, plan: savedPlan });
		expect((await jobs.get(one.id))?.plan).toEqual(savedPlan);
		expect(ticketWorkflowSummary((await jobs.get(one.id))!).plan).toEqual(savedPlan);
		await jobs.save({ ...job, plan: { revision: 1, text: "Legacy" } });
		expect((await jobs.get(one.id))?.plan).toEqual({ revision: 1, text: "Legacy" });
		await jobs.save({ ...job, state: "idle" });
		expect((await jobs.list()).map((record) => record.ticketId)).toEqual([two.id]);

		await jobs.save(job, { status: "in-progress" });
		await jobs.save({ ...job, ticketId: two.id }, { status: "in-progress", beforeId: one.id });
		await jobs.initialize();
		expect((await jobs.boardSummary()).map((record) => record.ticketId)).toEqual([two.id, one.id]);
		const otherProjectId = "123e4567-e89b-42d3-a456-426614174001";
		await new ProjectStore(db).insert({ id: otherProjectId, name: "Other", status: "ready", createdAt });
		const other = await tickets.insert({ projectId: otherProjectId, title: "Other", description: "" }, createdAt);
		await jobs.save({ ...job, ticketId: other.id }, { status: "todo" });
		expect((await jobs.boardSummary()).map((record) => record.ticketId)).toEqual([two.id, other.id, one.id]);
		await tickets.archive(one.id, createdAt);
		expect((await jobs.boardSummary()).map((record) => record.ticketId)).toEqual([two.id, other.id]);
		const providerId = "123e4567-e89b-42d3-a456-426614174009";
		await jobs.save({ ...job, ticketId: two.id, reservation: providerId, state: "running" });
		await jobs.save({ ...job, ticketId: other.id, reservation: providerId });
		await jobs.save({ ...job, ticketId: one.id, reservation: providerId });
		const rows = await jobs.metricsRows();
		expect(await jobs.reservationBlocker(providerId)).toEqual({ id: two.id, key: two.id });
		expect(await jobs.reservationBlocker(otherProjectId)).toBeUndefined();
		expect(rows.filter((row) => row.job?.reservation === providerId)).toHaveLength(
			await jobs.countReservations(providerId),
		);
		expect(rows.filter((row) => row.job?.state === "running")).toHaveLength(1);
		await db.run("DROP TRIGGER reject_done");
		const done = {
			...(await jobs.get(two.id))!,
			state: "idle" as const,
			workspaceId: "123e4567-e89b-42d3-a456-426614174001",
			resultSha: "a".repeat(40),
		};
		await jobs.save(done, { status: "done" });
		await tickets.archive(two.id, createdAt);
		expect(await jobs.pendingCleanup()).toEqual([done]);
		await jobs.save({ ...done, workspaceCleaned: true });
		expect(await jobs.pendingCleanup()).toEqual([]);

		const legacySnapshot = { configuration: { kind: "ollama", endpoint: "http://original/v1", model: "original" } };
		await db.run("UPDATE ticket_workflows SET record=? WHERE ticketId=?", [
			JSON.stringify({ ...job, providerSnapshot: legacySnapshot }),
			one.id,
		]);
		await db.close();
		db = new SqliteDatabase(join(root, "db.sqlite"));
		await db.initialize();
		jobs = new TicketWorkflowStore(db);
		const normalized = (await jobs.get(one.id))!;
		expect(normalized.planningProviderSnapshot).toEqual(legacySnapshot);
		expect(normalized.implementationProviderSnapshot).toEqual(legacySnapshot);
		expect(normalized).not.toHaveProperty("providerSnapshot");
		await jobs.save(normalized);
		expect(await jobs.get(one.id)).toEqual(normalized);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("each committed Done transition atomically queues one nested Docker reset that survives restarts", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-docker-reset-"));
	let db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const createdAt = "2026-12-01T00:00:00.000Z";
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		const woken: string[] = [];
		let jobs = new TicketWorkflowStore(db, undefined, undefined, (ticketId) => woken.push(ticketId));
		await jobs.initialize();
		expect(await jobs.pendingDockerResets()).toEqual([]);
		const one = await tickets.insert({ projectId, title: "One", description: "" }, createdAt);
		const two = await tickets.insert({ projectId, title: "Two", description: "" }, createdAt);
		const record = { ticketId: one.id, phase: "planning" as const, state: "idle" as const, mergeAttempts: 0 };
		await jobs.save(record, { status: "in-progress" });
		expect(await jobs.pendingDockerResets()).toEqual([]);
		expect(woken).toEqual([]);
		await jobs.save(record, { status: "done" });
		expect(await jobs.pendingDockerResets()).toEqual([one.id]);
		expect(woken).toEqual([one.id]);
		expect(await jobs.pendingDockerResets(1)).toEqual([one.id]);
		// Done is terminal: repeated saves of an already-Done ticket enqueue nothing more.
		await jobs.save({ ...record, state: "idle" }, { status: "done" });
		expect(await jobs.pendingDockerResets()).toEqual([one.id]);
		await jobs.save({ ...record, ticketId: two.id }, { status: "done" });
		expect(await jobs.pendingDockerResets()).toEqual([one.id, two.id]);
		// A rolled-back move discards its queued reset in the same transaction.
		await db.run(
			"CREATE TRIGGER reject_done BEFORE UPDATE OF status ON tickets WHEN NEW.status='done' BEGIN SELECT RAISE(ABORT,'blocked'); END",
		);
		const three = await tickets.insert({ projectId, title: "Three", description: "" }, createdAt);
		await expect(jobs.save({ ...record, ticketId: three.id }, { status: "done" })).rejects.toThrow(
			"ticket-unavailable",
		);
		expect(await jobs.pendingDockerResets()).toEqual([one.id, two.id]);
		await db.run("DROP TRIGGER reject_done");
		await jobs.completeDockerReset(one.id);
		expect(await jobs.pendingDockerResets()).toEqual([two.id]);
		await jobs.save({ ...record, ticketId: three.id }, { status: "done" });
		expect(await jobs.pendingDockerResets()).toEqual([two.id, three.id]);
		// Pending requests survive a Forge restart and drain in insertion order.
		await db.close();
		db = new SqliteDatabase(join(root, "db.sqlite"));
		await db.initialize();
		jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		expect(await jobs.pendingDockerResets()).toEqual([two.id, three.id]);
		await jobs.completeDockerReset(two.id);
		await jobs.completeDockerReset(three.id);
		expect(await jobs.pendingDockerResets()).toEqual([]);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("board summary orders queued candidates by board position then key across projects with ties", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-board-summary-order-"));
	let db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const firstProjectId = "123e4567-e89b-42d3-a456-426614174000";
		const secondProjectId = "123e4567-e89b-42d3-a456-426614174001";
		const createdAt = "2026-12-01T00:00:00.000Z";
		await projects.insert({ id: firstProjectId, name: "First", status: "ready", createdAt });
		await projects.insert({ id: secondProjectId, name: "Second", status: "ready", createdAt });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		let jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const first = await tickets.insert({ projectId: firstProjectId, title: "First", description: "" }, createdAt);
		const second = await tickets.insert(
			{ projectId: secondProjectId, title: "Second", description: "" },
			createdAt,
		);
		const third = await tickets.insert({ projectId: firstProjectId, title: "Third", description: "" }, createdAt);
		const record = (ticketId: string) => ({
			ticketId,
			phase: "planning" as const,
			state: "queued" as const,
			mergeAttempts: 0,
		});
		await jobs.save(record(first.id), { status: "todo" });
		await jobs.save(record(second.id), { status: "todo" });
		await jobs.save(record(third.id), { status: "todo" });
		const ordered = async () => {
			const summary = (await jobs.boardSummary()).map((job) => job.ticketId);
			const scheduled = (await jobs.list()).map((job) => job.ticketId);
			expect(summary).toEqual([first.id, second.id, third.id]);
			expect(scheduled).toEqual(summary);
		};
		await ordered();
		// Equal positions fall back to the deterministic numeric ticket key, regardless of project.
		await db.run("UPDATE tickets SET position=7 WHERE status='todo'");
		await ordered();
		await db.close();
		db = new SqliteDatabase(join(root, "db.sqlite"));
		await db.initialize();
		jobs = new TicketWorkflowStore(db);
		await ordered();
		// A board move reorders both the summary and the scheduler without changing the tie rule.
		await jobs.save(record(first.id), { status: "todo" });
		expect((await jobs.boardSummary()).map((job) => job.ticketId)).toEqual([second.id, third.id, first.id]);
		expect((await jobs.list()).map((job) => job.ticketId)).toEqual([second.id, third.id, first.id]);
		// Queued records retain their structured plans and subtask index for the board projection.
		const structured = {
			goals: "Goal",
			scope: "Scope",
			decisions: "Decision",
			acceptanceCriteria: "Criteria",
			tests: "Tests",
			subtasks: [
				{
					number: 1,
					title: "First subtask",
					files: "a.ts",
					dependencies: "None",
					expectedChanges: "Change",
					exclusions: "None",
					completionCriteria: "Done",
				},
				{
					number: 2,
					title: "Second subtask",
					files: "b.ts",
					dependencies: "None",
					expectedChanges: "Change",
					exclusions: "None",
					completionCriteria: "Done",
				},
			],
		};
		await jobs.save({
			...record(first.id),
			phase: "implementation",
			state: "running",
			subtaskIndex: 1,
			plan: { revision: 2, text: "Plan", structured },
		});
		const [running] = (await jobs.boardSummary()).filter((job) => job.ticketId === first.id);
		expect(running?.plan?.structured?.subtasks.map((subtask) => subtask.title)).toEqual([
			"First subtask",
			"Second subtask",
		]);
		expect(running?.subtaskIndex).toBe(1);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("ready list orders dispatchable work by priority, then position, then key across projects", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ready-list-"));
	let db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const firstProjectId = "123e4567-e89b-42d3-a456-426614174000";
		const secondProjectId = "123e4567-e89b-42d3-a456-426614174001";
		const createdAt = "2026-12-01T00:00:00.000Z";
		await projects.insert({ id: firstProjectId, name: "First", status: "ready", createdAt });
		await projects.insert({ id: secondProjectId, name: "Second", status: "ready", createdAt });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		let jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const record = (ticketId: string) => ({
			ticketId,
			phase: "planning" as const,
			state: "queued" as const,
			mergeAttempts: 0,
		});
		const low = await tickets.insert(
			{ projectId: firstProjectId, title: "Low", description: "", priority: "P3" },
			createdAt,
		);
		const critical = await tickets.insert(
			{ projectId: secondProjectId, title: "Critical", description: "", priority: "P0" },
			createdAt,
		);
		const major = await tickets.insert(
			{ projectId: firstProjectId, title: "Major", description: "", priority: "P1" },
			createdAt,
		);
		const lateStandard = await tickets.insert(
			{ projectId: secondProjectId, title: "Late standard", description: "", priority: "P3" },
			createdAt,
		);
		const minor = await tickets.insert(
			{ projectId: firstProjectId, title: "Minor", description: "", priority: "P4" },
			createdAt,
		);
		await jobs.save(record(low.id), { status: "todo" });
		await jobs.save(record(critical.id), { status: "todo" });
		await jobs.save(record(major.id), { status: "todo" });
		await jobs.save(record(lateStandard.id), { status: "todo" });
		await jobs.save(record(minor.id), { status: "todo" });
		const ordered = async () => (await jobs.readyList()).map((job) => job.ticketId);
		expect(await ordered()).toEqual([critical.id, major.id, low.id, lateStandard.id, minor.id]);
		// A priority edit re-ranks the queue without moving any ticket on the board.
		await tickets.updatePriority(lateStandard.id, "P0");
		expect(await ordered()).toEqual([critical.id, lateStandard.id, major.id, low.id, minor.id]);
		// Equal priorities follow the stored board position, which beats the numeric ticket key.
		await db.run("UPDATE tickets SET position=0 WHERE id=?", [lateStandard.id]);
		expect(await ordered()).toEqual([lateStandard.id, critical.id, major.id, low.id, minor.id]);
		// Archived, done, backlog, and non-dispatchable states stay out of the ready scan.
		await tickets.archive(critical.id, createdAt);
		const done = await tickets.insert({ projectId: firstProjectId, title: "Done", description: "" }, createdAt);
		await jobs.save(record(done.id), { status: "done" });
		const backlog = await tickets.insert(
			{ projectId: firstProjectId, title: "Backlog", description: "" },
			createdAt,
		);
		await jobs.save(record(backlog.id));
		await jobs.save({ ...record(minor.id), state: "idle" });
		await jobs.save({ ...record(major.id), state: "failed" });
		expect(await ordered()).toEqual([lateStandard.id, low.id]);
		// The ranking is query-time state, so it survives a Forge restart unchanged.
		await db.close();
		db = new SqliteDatabase(join(root, "db.sqlite"));
		await db.initialize();
		jobs = new TicketWorkflowStore(db);
		expect(await ordered()).toEqual([lateStandard.id, low.id]);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("reservation counts share predicates and project the release of one ticket", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-reservation-counts-"));
	let db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const firstProjectId = "123e4567-e89b-42d3-a456-426614174000";
		const secondProjectId = "123e4567-e89b-42d3-a456-426614174001";
		const createdAt = "2026-12-01T00:00:00.000Z";
		await projects.insert({ id: firstProjectId, name: "First", status: "ready", createdAt });
		await projects.insert({ id: secondProjectId, name: "Second", status: "ready", createdAt });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		const jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const providerId = "123e4567-e89b-42d3-a456-426614174009";
		const agentId = "123e4567-e89b-42d3-a456-426614174010";
		const record = (ticketId: string) => ({
			ticketId,
			phase: "planning" as const,
			state: "queued" as const,
			mergeAttempts: 0,
			reservation: providerId,
			planningProviderSnapshot: {
				providerId,
				providerName: "Local",
				configuration: { kind: "ollama" as const, endpoint: "http://local/v1", model: "local-model" },
				agentId,
				model: "local-model",
			},
		});
		const first = await tickets.insert({ projectId: firstProjectId, title: "First", description: "" }, createdAt);
		const second = await tickets.insert({ projectId: firstProjectId, title: "Second", description: "" }, createdAt);
		const other = await tickets.insert({ projectId: secondProjectId, title: "Other", description: "" }, createdAt);
		await jobs.save(record(first.id));
		await jobs.save(record(second.id));
		await jobs.save(record(other.id));
		expect(await jobs.countReservations(providerId)).toBe(3);
		expect(await jobs.countReservations(providerId, first.id)).toBe(2);
		expect(await jobs.countAgentReservations(agentId)).toBe(3);
		expect(await jobs.countAgentReservations(agentId, other.id)).toBe(2);
		// Archiving a ticket releases its claims from the base counts, and exclusion still applies to the remainder.
		await tickets.archive(first.id, createdAt);
		expect(await jobs.countReservations(providerId)).toBe(2);
		expect(await jobs.countReservations(providerId, second.id)).toBe(1);
		expect(await jobs.countAgentReservations(agentId)).toBe(2);
		expect(await jobs.countAgentReservations(agentId, other.id)).toBe(1);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("preemption candidates rank by priority, position, and key with exclusions, and settle atomically", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-preemption-store-"));
	let db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const firstProjectId = "123e4567-e89b-42d3-a456-426614174000";
		const secondProjectId = "123e4567-e89b-42d3-a456-426614174001";
		const createdAt = "2026-12-01T00:00:00.000Z";
		await projects.insert({ id: firstProjectId, name: "First", status: "ready", createdAt });
		await projects.insert({ id: secondProjectId, name: "Second", status: "ready", createdAt });
		let tickets = new TicketStore(db);
		await tickets.initialize();
		let jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const record = (ticketId: string, overrides: Record<string, unknown> = {}) => ({
			ticketId,
			phase: "planning" as const,
			state: "queued" as const,
			mergeAttempts: 0,
			...overrides,
		});
		const make = async (
			title: string,
			priority: "P0" | "P1" | "P2" | "P3" | "P4",
			projectId = firstProjectId,
			overrides: Record<string, unknown> = {},
		) => {
			const ticket = await tickets.insert({ projectId, title, description: "", priority }, createdAt);
			await jobs.save(record(ticket.id, overrides), { status: "in-progress" });
			return ticket;
		};
		const low = await make("Low", "P4");
		const lowTwin = await make("Low twin", "P4", secondProjectId);
		const standard = await make("Standard", "P3");
		await make("Critical", "P0");
		const archived = await make("Archived", "P4");
		await tickets.archive(archived.id, createdAt);
		await make("Resetting", "P2", firstProjectId, { state: "resetting" });
		await make("Merging", "P1", firstProjectId, { manualMergeSha: "a".repeat(40) });
		await make("Cleanup", "P1", firstProjectId, { manualCleanupThreads: ["123e4567-e89b-42d3-a456-426614174099"] });
		await make("Checking", "P1", firstProjectId, {
			mergeCheck: { state: "waiting", runId: "123e4567-e89b-42d3-a456-426614174098" },
		});
		await make("Running check", "P1", secondProjectId, {
			mergeCheck: { state: "running", runId: "123e4567-e89b-42d3-a456-426614174097" },
		});
		const blockedCheck = await make("Blocked check", "P1");
		const waiting = await tickets.insert(
			{ projectId: firstProjectId, title: "Waiting", description: "", priority: "P4" },
			createdAt,
		);
		await jobs.save(record(waiting.id));
		const ordered = async () => (await jobs.preemptible()).map((job) => job.ticketId);
		// P0, archived, resetting, merging, cleaning, waiting/running merge-check, and Ready
		// tickets stay out; later positions lead, and the higher numeric key breaks ties.
		expect(await ordered()).toEqual([lowTwin.id, low.id, standard.id, blockedCheck.id]);
		// A later position displaces an earlier one, and equal positions follow the numeric key.
		await db.run("UPDATE tickets SET position=5 WHERE id=?", [low.id]);
		expect(await ordered()).toEqual([low.id, lowTwin.id, standard.id, blockedCheck.id]);
		await db.run("UPDATE tickets SET position=5 WHERE id=?", [lowTwin.id]);
		expect(await ordered()).toEqual([lowTwin.id, low.id, standard.id, blockedCheck.id]);
		// The single intent upserts by ticket and survives a Forge restart.
		await jobs.setPreemption({
			ticketId: low.id,
			threadId: "123e4567-e89b-42d3-a456-426614174096",
			turnId: "turn-1",
		});
		await jobs.setPreemption({ ticketId: lowTwin.id });
		expect(await jobs.preemption()).toEqual({ ticketId: lowTwin.id });
		await db.close();
		db = new SqliteDatabase(join(root, "db.sqlite"));
		await db.initialize();
		jobs = new TicketWorkflowStore(db);
		tickets = new TicketStore(db);
		expect(await jobs.preemption()).toEqual({ ticketId: lowTwin.id });
		await jobs.setPreemption(null);
		expect(await jobs.preemption()).toBeUndefined();
		await db.close();
		db = new SqliteDatabase(join(root, "db.sqlite"));
		await db.initialize();
		jobs = new TicketWorkflowStore(db);
		tickets = new TicketStore(db);
		expect(await jobs.preemption()).toBeUndefined();
		// The settlement save clears the intent, requeues the victim, and commits together.
		await jobs.setPreemption({ ticketId: low.id, threadId: "123e4567-e89b-42d3-a456-426614174096" });
		await db.run(
			"CREATE TRIGGER reject_todo BEFORE UPDATE OF status ON tickets WHEN NEW.status='todo' BEGIN SELECT RAISE(ABORT,'blocked'); END",
		);
		await expect(
			jobs.save(record(low.id), { status: "todo", beforeId: lowTwin.id }, undefined, null),
		).rejects.toThrow("ticket-unavailable");
		expect(await jobs.preemption()).toEqual({
			ticketId: low.id,
			threadId: "123e4567-e89b-42d3-a456-426614174096",
		});
		expect((await tickets.get(low.id))?.status).toBe("in-progress");
		await db.run("DROP TRIGGER reject_todo");
		await jobs.save(record(low.id), { status: "todo" }, undefined, null);
		expect(await jobs.preemption()).toBeUndefined();
		expect((await tickets.get(low.id))?.status).toBe("todo");
		expect((await jobs.preemptible()).map((job) => job.ticketId)).toEqual([
			lowTwin.id,
			standard.id,
			blockedCheck.id,
		]);
		// The requeued victim becomes the first Ready ticket by position, then key, never archived.
		await jobs.save(record(waiting.id), { status: "todo" });
		expect(await tickets.firstReady()).toBe(low.id);
		await db.run("UPDATE tickets SET position=-5 WHERE id=?", [waiting.id]);
		expect(await tickets.firstReady()).toBe(waiting.id);
		await tickets.archive(waiting.id, createdAt);
		expect(await tickets.firstReady()).toBe(low.id);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("targeted scheduler reads select in-place work and pending resets, excluding archived and Ready rows", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-targeted-scheduler-reads-"));
	let db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const firstProjectId = "123e4567-e89b-42d3-a456-426614174000";
		const secondProjectId = "123e4567-e89b-42d3-a456-426614174001";
		const createdAt = "2026-12-01T00:00:00.000Z";
		await projects.insert({ id: firstProjectId, name: "First", status: "ready", createdAt });
		await projects.insert({ id: secondProjectId, name: "Second", status: "ready", createdAt });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		let jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const checkPolicy = {
			projectId: firstProjectId,
			commit: "b".repeat(40),
			workflowPath: ".github/workflows/ci.yml",
			repository: null,
			revision: "main",
		};
		const add = async (
			title: string,
			options: {
				state: TicketWorkflowRecord["state"];
				status?: "todo" | "in-progress" | "done";
				overrides?: Record<string, unknown>;
				projectId?: string;
			},
		) => {
			const ticket = await tickets.insert(
				{ projectId: options.projectId ?? firstProjectId, title, description: "" },
				createdAt,
			);
			await jobs.save(
				{
					ticketId: ticket.id,
					phase: "planning",
					state: options.state,
					mergeAttempts: 0,
					...options.overrides,
				},
				options.status ? { status: options.status } : undefined,
			);
			return ticket;
		};
		const queuedInPlace = await add("Queued", { state: "queued", status: "in-progress" });
		const runningInPlace = await add("Running", { state: "running", status: "in-progress" });
		const mergingInPlace = await add("Merge queued", { state: "merge-queued", status: "in-progress" });
		const retryable = await add("Retryable merge", {
			state: "failed",
			status: "in-progress",
			overrides: { mergeCheck: { state: "blocked" }, mergeRetryEligible: true, checkPolicy },
		});
		const unretryable = await add("Unretryable failure", { state: "failed", status: "in-progress" });
		const idleInPlace = await add("Idle", { state: "idle", status: "in-progress" });
		const resettingInPlace = await add("Resetting", { state: "resetting", status: "in-progress" });
		const archivedInPlace = await add("Archived", { state: "running", status: "in-progress" });
		await tickets.archive(archivedInPlace.id, createdAt);
		const ready = await add("Ready", { state: "queued", status: "todo" });
		const backlog = await add("Backlog", { state: "queued" });
		const manualBacklog = await add("Manual backlog", {
			state: "queued",
			overrides: { manualMergeSha: "c".repeat(40) },
			projectId: secondProjectId,
		});
		const manualDone = await add("Manual done", {
			state: "failed",
			status: "done",
			overrides: { manualMergeSha: "d".repeat(40) },
		});
		const resettingReady = await add("Resetting ready", {
			state: "resetting",
			status: "todo",
			projectId: secondProjectId,
		});
		const resettingBacklog = await add("Resetting backlog", {
			state: "resetting",
			projectId: secondProjectId,
		});
		const resettingArchived = await add("Resetting archived", {
			state: "resetting",
			status: "in-progress",
			projectId: secondProjectId,
		});
		await tickets.archive(resettingArchived.id, createdAt);
		const position = async (id: string, value: number) => {
			await db.run("UPDATE tickets SET position=? WHERE id=?", [value, id]);
		};
		await position(queuedInPlace.id, 10);
		await position(retryable.id, 20);
		await position(runningInPlace.id, 30);
		await position(mergingInPlace.id, 40);
		await position(manualBacklog.id, 50);
		await position(manualDone.id, 60);
		await position(resettingBacklog.id, 1);
		await position(resettingReady.id, 2);
		await position(resettingInPlace.id, 3);
		const ordered = async () => (await jobs.listExistingActive()).map((job) => job.ticketId);
		// Running leads, merge-queued follows, then board position order across projects. Ready, Backlog,
		// Done, idle, unretryable, resetting and archived rows stay out of the in-place pass.
		expect(await ordered()).not.toContain(unretryable.id);
		expect(await ordered()).not.toContain(idleInPlace.id);
		expect(await ordered()).toEqual([
			runningInPlace.id,
			mergingInPlace.id,
			queuedInPlace.id,
			retryable.id,
			manualBacklog.id,
			manualDone.id,
		]);
		// Position still ranks the remaining group, so a later move reorders the pass.
		await position(manualBacklog.id, 4);
		await position(manualDone.id, 5);
		expect(await ordered()).toEqual([
			runningInPlace.id,
			mergingInPlace.id,
			manualBacklog.id,
			manualDone.id,
			queuedInPlace.id,
			retryable.id,
		]);
		// The reset read is non-archived only and follows the same board position order.
		expect((await jobs.listResetting()).map((job) => job.ticketId)).toEqual([
			resettingBacklog.id,
			resettingReady.id,
			resettingInPlace.id,
		]);
		// The broader recovery read stays a superset of both targeted reads.
		const broad = (await jobs.list()).map((job) => job.ticketId);
		expect(broad).toEqual(
			expect.arrayContaining([
				queuedInPlace.id,
				runningInPlace.id,
				mergingInPlace.id,
				retryable.id,
				manualBacklog.id,
				manualDone.id,
				ready.id,
				resettingBacklog.id,
				resettingReady.id,
				resettingInPlace.id,
			]),
		);
		expect(broad).not.toContain(archivedInPlace.id);
		expect(broad).not.toContain(resettingArchived.id);
		expect(broad).not.toContain(backlog.id);
		// Both targeted reads are query-time state and survive a Forge restart.
		await db.close();
		db = new SqliteDatabase(join(root, "db.sqlite"));
		await db.initialize();
		jobs = new TicketWorkflowStore(db);
		expect(await ordered()).toEqual([
			runningInPlace.id,
			mergingInPlace.id,
			manualBacklog.id,
			manualDone.id,
			queuedInPlace.id,
			retryable.id,
		]);
		expect((await jobs.listResetting()).map((job) => job.ticketId)).toEqual([
			resettingBacklog.id,
			resettingReady.id,
			resettingInPlace.id,
		]);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("ready and P0 reads span the 500-row page boundary in priority order across projects", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-ready-pagination-"));
	let db = new SqliteDatabase(join(root, "db.sqlite"));
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const firstProjectId = "123e4567-e89b-42d3-a456-426614174000";
		const secondProjectId = "123e4567-e89b-42d3-a456-426614174001";
		const createdAt = "2026-12-01T00:00:00.000Z";
		await projects.insert({ id: firstProjectId, name: "First", status: "ready", createdAt });
		await projects.insert({ id: secondProjectId, name: "Second", status: "ready", createdAt });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		const jobs = new TicketWorkflowStore(db);
		await jobs.initialize();
		const critical = new Set(["TASK-11", "TASK-401", "TASK-402"]);
		const created: string[] = [];
		for (let index = 0; index < 501; index++) {
			const ticket = await tickets.insert(
				{
					projectId: index % 2 ? secondProjectId : firstProjectId,
					title: `Ready ${index}`,
					description: "",
				},
				createdAt,
			);
			created.push(ticket.id);
			await jobs.save(
				{ ticketId: ticket.id, phase: "planning", state: "queued", mergeAttempts: 0 },
				{ status: "todo" },
			);
		}
		for (const id of critical) await db.run("UPDATE tickets SET priority='P0' WHERE id=?", [id]);
		const ordered = await jobs.readyList();
		// Both pages are read and normalized: 501 Ready jobs cross the boundary with no gaps or repeats.
		expect(ordered).toHaveLength(501);
		expect(new Set(ordered.map((job) => job.ticketId)).size).toBe(501);
		// Priority leads across projects, then position and numeric key within each priority.
		expect(ordered.map((job) => job.ticketId)).toEqual([
			"TASK-11",
			"TASK-401",
			"TASK-402",
			...created.filter((id) => !critical.has(id)),
		]);
		// The P0 read reads only the current P0 queue, in the same board order.
		expect((await jobs.readyList(true)).map((job) => job.ticketId)).toEqual(["TASK-11", "TASK-401", "TASK-402"]);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("quota waits read only due, non-archived In progress rows in board order", async () => {
	const database = new SqliteDatabase(":memory:");
	await database.initialize();
	try {
		let now = Date.parse("2026-12-24T00:00:00.000Z");
		const CHECK_MS = 15 * 60_000;
		const tickets = new TicketStore(database);
		const projects = new ProjectStore(database);
		await projects.initialize();
		await tickets.initialize();
		const jobs = new TicketWorkflowStore(database, () => new Date(now));
		await jobs.initialize();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const createdAt = new Date(now).toISOString();
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt });
		const wait = (nextCheckAt: number) => ({
			windows: [{ window: "five-hour" as const, resetsAt: "2026-12-24T01:00:00.000Z" }],
			nextCheckAt,
		});
		const add = async (
			title: string,
			status: "todo" | "in-progress" | "done" | undefined,
			overrides: Record<string, unknown>,
		) => {
			const ticket = await tickets.insert({ projectId, title, description: "" }, createdAt);
			await jobs.save(
				{ ticketId: ticket.id, phase: "planning", state: "quota-wait", mergeAttempts: 0, ...overrides },
				status ? { status } : undefined,
			);
			return ticket;
		};
		const first = await add("First", "in-progress", { quotaWait: wait(now) });
		const later = await add("Later", "in-progress", { quotaWait: wait(now + CHECK_MS) });
		const earlier = await add("Earlier", "in-progress", { quotaWait: wait(now - CHECK_MS) });
		const archived = await add("Archived", "in-progress", { quotaWait: wait(now) });
		await tickets.archive(archived.id, createdAt);
		const ready = await add("Ready", "todo", { quotaWait: wait(now) });
		const done = await add("Done", "done", { quotaWait: wait(now) });
		const queuedTicket = await tickets.insert({ projectId, title: "Queued", description: "" }, createdAt);
		await jobs.save(
			{ ticketId: queuedTicket.id, phase: "planning", state: "queued", mergeAttempts: 0 },
			{ status: "in-progress" },
		);
		// Only due, non-archived In progress waits are read, in board position order.
		expect((await jobs.quotaWaits()).map((job) => job.ticketId)).toEqual([first.id, earlier.id]);
		expect((await jobs.quotaWaits())[0]?.quotaWait?.windows).toEqual([
			{ window: "five-hour", resetsAt: "2026-12-24T01:00:00.000Z" },
		]);
		// The wait becomes due at its reported next check time, not before.
		now += CHECK_MS;
		expect((await jobs.quotaWaits()).map((job) => job.ticketId)).toEqual([first.id, later.id, earlier.id]);
		// Readiness does not depend on the Ready or Done queues.
		expect(await jobs.quotaWaits()).not.toEqual(
			expect.arrayContaining([(await jobs.get(ready.id))!, (await jobs.get(done.id))!].filter(Boolean)),
		);
	} finally {
		await database.close();
	}
});

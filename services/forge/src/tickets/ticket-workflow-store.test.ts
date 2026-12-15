import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { TicketStore } from "./ticket-store.ts";
import { TicketWorkflowStore } from "./ticket-workflow-store.ts";
import { ticketWorkflowSummary } from "./types.ts";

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

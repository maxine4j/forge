import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { ProjectStore } from "../projects/project-store.ts";
import { TicketStore } from "../tickets/ticket-store.ts";
import { TicketWorkflowStore } from "../tickets/ticket-workflow-store.ts";
import { CostStore } from "./cost-store.ts";
import { QuotaStore } from "./quota-store.ts";

test("repairs historical jitter in place without consuming the old cycle twice", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new QuotaStore(db);
		await store.initialize();
		const observation = (minute: number, reset: string, usedPercent: number) => ({
			bucketId: "codex",
			bucket: "Codex",
			minutes: 10080 as const,
			observedAt: `2026-11-12T00:0${minute}:00.000Z`,
			resetsAt: reset,
			usedPercent,
		});
		const before = observation(0, "2026-11-15T00:00:00.000Z", 80);
		const jitter = observation(1, "2026-11-15T00:00:01.000Z", 81);
		const reset = observation(2, "2026-11-22T00:00:00.000Z", 2);
		for (const [index, item] of [before, jitter, reset].entries()) {
			const previous = [before, jitter].at(index - 1);
			const allocation = index
				? [
						{
							start: previous!.observedAt,
							end: item.observedAt,
							bucketId: item.bucketId,
							resetsAt: item.resetsAt,
							consumption: item.usedPercent,
							unallocated: item.usedPercent,
							allocations: [],
						},
					]
				: [];
			await db.run("INSERT INTO quota_samples VALUES (?,?,?)", [
				item.observedAt,
				JSON.stringify({ observedAt: item.observedAt, observations: [item], weekly: item, turns: [] }),
				JSON.stringify(allocation),
			]);
		}
		await store.repairResetJitter();
		const repaired = await store.intervals();
		expect(repaired).toMatchObject([
			{ consumption: 1, unallocated: 1 },
			{ consumption: 2, unallocated: 2 },
		]);
		await store.repairResetJitter();
		expect(await store.intervals()).toEqual(repaired);
	} finally {
		await db.close();
	}
});

test("replays an unallocated interval from fully contained usage and leaves overlapping usage unknown", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const costs = new CostStore(db);
		const store = new QuotaStore(db, costs);
		const stamp = (minute: string) => `2026-11-12T00:${minute}:00.000Z`;
		await costs.initialize(stamp("00"));
		await store.initialize();
		for (const [minute, usedPercent] of [
			["00", 70],
			["05", 72],
			["10", 73],
		] as const) {
			const observedAt = stamp(minute);
			await store.capture(
				[
					{
						bucketId: "codex",
						bucket: "Codex",
						observedAt,
						usedPercent,
						minutes: 10080,
						resetsAt: "2026-11-15T00:00:00.000Z",
					},
				],
				observedAt,
			);
		}
		const turn = {
			projectId: "repo",
			threadId: "thread",
			turnId: "eligible",
			phase: "chat" as const,
			startedAt: stamp("01"),
			completedAt: stamp("04"),
			outcome: "completed" as const,
			input: 10,
			cached: 0,
			output: 5,
			billing: {
				localCurrency: "AUD",
				monthlyPlanLocal: 30,
				usdToLocal: 1.5,
				rates: { input: 2, cached: 0.1, output: 10 },
			},
		};
		await costs.save(turn);
		await costs.save({ ...turn, turnId: "overlapping", startedAt: stamp("08"), completedAt: stamp("11") });
		await store.repairResetJitter();
		expect(await store.intervals()).toMatchObject([
			{ consumption: 2, unallocated: 0, allocations: [{ turnId: "eligible", percent: 2, backfilled: true }] },
			{ consumption: 1, unallocated: 1, allocations: [] },
		]);
	} finally {
		await db.close();
	}
});

test("quota and first completions survive restart and initialization, including archives", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-quota-"));
	const path = join(root, "db.sqlite");
	let db = new SqliteDatabase(path);
	const date = "2026-11-12T00:00:00.000Z";
	const sample = {
		bucketId: "stable",
		bucket: "Display",
		observedAt: date,
		minutes: 10080 as const,
		usedPercent: 40,
		resetsAt: "2026-11-15T00:00:00.000Z",
	};
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt: date });
		const tickets = new TicketStore(db);
		await tickets.initialize();
		const ticket = await tickets.insert({ repositoryIds: [projectId], title: "One", description: "" }, date);
		const legacy = await tickets.insert({ repositoryIds: [projectId], title: "Legacy", description: "" }, date);
		await tickets.move(legacy.id, { status: "done" });
		const workflows = new TicketWorkflowStore(db, () => new Date(date));
		await workflows.initialize();
		const job = { ticketId: ticket.id, phase: "implementation" as const, state: "idle" as const, mergeAttempts: 0 };
		await db.run(
			"CREATE TRIGGER reject_done BEFORE UPDATE OF status ON tickets WHEN NEW.status='done' BEGIN SELECT RAISE(ABORT,'blocked'); END",
		);
		await expect(workflows.save(job, { status: "done" })).rejects.toThrow();
		expect(await db.all("SELECT * FROM ticket_completions")).toEqual([]);
		await db.run("DROP TRIGGER reject_done");
		await workflows.save(job, { status: "done" });
		await new TicketWorkflowStore(db, () => new Date("2026-11-13T00:00:00.000Z")).save(job, { status: "done" });
		await db.run("UPDATE tickets SET archivedAt=? WHERE id=?", [date, ticket.id]);
		const store = new QuotaStore(db);
		await store.initialize();
		await store.initialize();
		await store.save(sample);
		await store.save(sample);
		await db.close();
		db = new SqliteDatabase(path);
		await db.initialize();
		await new TicketWorkflowStore(db).initialize();
		const reopened = new QuotaStore(db);
		await reopened.initialize();
		expect(await reopened.read(date)).toEqual({ observations: [sample], completions: [date] });
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

test("allocation intervals are durable, idempotent and conserve ambiguous bucket consumption", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-attribution-"));
	const path = join(root, "db.sqlite");
	let db = new SqliteDatabase(path);
	try {
		await db.initialize();
		const costs = new CostStore(db);
		await costs.initialize("2026-11-12T00:00:00.000Z");
		const store = new QuotaStore(db, costs);
		await store.initialize();
		const observation = (minute: number, usedPercent: number, bucketId = "codex") => ({
			bucketId,
			bucket: bucketId,
			minutes: 10080 as const,
			resetsAt: "2026-11-15T00:00:00.000Z",
			usedPercent,
			observedAt: `2026-11-12T00:0${minute}:00.000Z`,
		});
		await store.capture([observation(0, 10)], observation(0, 10).observedAt);
		const turn = {
			projectId: "repo",
			threadId: "thread",
			turnId: "turn",
			phase: "planning" as const,
			ticketId: "TASK-1",
			startedAt: observation(0, 10).observedAt,
			billing: {
				localCurrency: "AUD",
				monthlyPlanLocal: 30,
				usdToLocal: 1.5,
				rates: { input: 2, cached: 0.1, output: 10 },
			},
			input: 1000,
			cached: 0,
			output: 100,
		};
		await costs.save(turn);
		await Promise.all(
			Array.from({ length: 10 }, () => store.capture([observation(5, 10.5)], observation(5, 10.5).observedAt)),
		);
		const intervals = await store.intervals();
		expect(intervals).toHaveLength(1);
		expect(intervals[0]).toMatchObject({
			consumption: 0.5,
			unallocated: 0,
			allocations: [{ percent: 0.5, threadId: "thread", turnId: "turn" }],
		});
		await store.capture([observation(6, 20, "a"), observation(6, 30, "b")], observation(6, 20).observedAt);
		await costs.save({ ...turn, input: 2000 });
		await store.capture([observation(7, 21, "a"), observation(7, 32, "b")], observation(7, 21).observedAt);
		expect(await store.intervals({ from: observation(5, 0).observedAt, to: observation(6, 0).observedAt })).toEqual(
			[],
		);
		expect(await store.intervals({ from: observation(0, 0).observedAt, to: observation(5, 0).observedAt })).toEqual(
			intervals,
		);
		expect((await store.intervals()).slice(1)).toMatchObject([
			{ bucketId: "a", consumption: 1, unallocated: 1, allocations: [] },
			{ bucketId: "b", consumption: 2, unallocated: 2, allocations: [] },
		]);
		await db.close();
		db = new SqliteDatabase(path);
		await db.initialize();
		const reopened = new QuotaStore(db, new CostStore(db));
		await reopened.initialize();
		expect(await reopened.intervals()).toHaveLength(3);
		expect((await reopened.intervals())[0]).toEqual(intervals[0]);
	} finally {
		await db.close();
		await rm(root, { recursive: true, force: true });
	}
});

import { randomUUID } from "node:crypto";

import { vi } from "vitest";

import { AccessService } from "../../src/auth/access-service.ts";
import { BacklogMcpListener } from "../../src/backlog-mcp/listener.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { EpicService } from "../../src/epics/epic-service.ts";
import { EpicStore } from "../../src/epics/epic-store.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { TicketPrompts } from "../../src/tickets/ticket-prompts.ts";
import { TicketService } from "../../src/tickets/ticket-service.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowService } from "../../src/tickets/ticket-workflow-service.ts";
import { TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";

export const owner = { username: "owner" };

export async function backlogFixture(path: string) {
	const db = new SqliteDatabase(path);
	const listener = async () => {
		const instance = new BacklogMcpListener({ actor: owner, tickets, epics }, randomUUID);
		await instance.listen();
		return instance;
	};
	const now = () => new Date("2026-11-03T00:00:00.000Z");
	const access = new AccessService({ owner: owner.username, origin: "https://forge.example" });
	const projects = new ProjectStore(db);
	const epicStore = new EpicStore(db);
	const ticketStore = new TicketStore(db, now);
	const jobs = new TicketWorkflowStore(db, now);
	const catalogOptions = vi.fn(async () => ({ models: [], skills: [] }));
	const wake = vi.fn();
	const workflow = new TicketWorkflowService(
		jobs,
		ticketStore,
		{
			listTicketThreads: async () => [],
			stopTicket: vi.fn(),
			preemptTicket: vi.fn(),
			assertRepositoryReady: vi.fn(),
			catalogOptions,
			steer: vi.fn(),
			createTicketThread: vi.fn(),
			dispatch: vi.fn(),
			plan: vi.fn(),
			get: vi.fn(),
			resume: vi.fn(),
		},
		{ isMerged: vi.fn(), reviewBase: vi.fn(), merge: vi.fn(), candidate: vi.fn(), base: vi.fn() },
		{ cleanupMerged: vi.fn() },
		new TicketPrompts(),
		access,
		wake,
	);
	const tickets = new TicketService(ticketStore, projects, access, now, workflow, epicStore);
	const epics = new EpicService(epicStore, tickets, access, now, projects);
	try {
		await db.initialize();
		await projects.initialize();
		await epicStore.initialize();
		await ticketStore.initialize();
		await jobs.initialize();
		return {
			db,
			tickets,
			epics,
			jobs,
			ticketStore,
			workflow,
			listener,
			wake,
			catalogOptions,
			async project(name: string) {
				const id = randomUUID();
				await projects.insert({ id, name, status: "ready", createdAt: now().toISOString() });
				return id;
			},
		};
	} catch (error) {
		await db.close();
		throw error;
	}
}

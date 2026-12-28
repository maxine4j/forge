import type { Epic, Ticket, MoveTicket } from "@forge/contracts/tickets";
import { expect, test, vi } from "vitest";

import { AccessService } from "../auth/access-service.ts";
import type { IProjectStore } from "../projects/project-store.ts";
import { TicketError } from "./errors.ts";
import { TicketService } from "./ticket-service.ts";
import type { ITicketStore } from "./ticket-store.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const actor = { username: "owner" };
const now = new Date("2026-11-03T00:00:00.000Z");
const fixture = () => {
	const tickets = new Map<string, Ticket>();
	let nextNumber = 1;
	const store = {
		updateSettings: vi.fn(),
		insert: vi.fn(async (input, createdAt) => {
			const value: Ticket = {
				...input,
				createdAt,
				id: `TASK-${nextNumber++}`,
				status: "backlog",
			};
			tickets.set(value.id, value);
			return value;
		}),
		get: vi.fn(async (id) => tickets.get(id)),
		list: vi.fn(async (includeArchived = false) =>
			[...tickets.values()].filter((ticket) => includeArchived || !ticket.archivedAt),
		),
		update: vi.fn(async (id, input) => {
			const { priority: _priority, ...rest } = input;
			Object.assign(tickets.get(id)!, rest);
		}),
		updatePriority: vi.fn(async (id: string, priority) => {
			const ticket = tickets.get(id);
			if (!ticket) throw new TicketError("ticket-not-found");
			ticket.priority = priority;
		}),
		archive: vi.fn(async (id: string, archivedAt: string) => {
			tickets.get(id)!.archivedAt ??= archivedAt;
		}),
		updateParent: vi.fn(async (id: string, epicId: string | null) => {
			const ticket = tickets.get(id);
			if (!ticket) throw new Error("ticket-not-found");
			ticket.epicId = epicId;
		}),
		move: vi.fn(async (id: string, input: MoveTicket) => {
			tickets.get(id)!.status = input.status;
		}),
		countInProgress: vi.fn(async () => 0),
		firstReady: vi.fn(async () => undefined),
		listByIds: vi.fn(async (ids: string[]) =>
			ids.flatMap((id) => (tickets.get(id) ? [structuredClone(tickets.get(id)!)] : [])),
		),
		listByEpic: vi.fn(async (epicId: string, includeArchived = false) =>
			[...tickets.values()].filter(
				(ticket) => ticket.epicId === epicId && (includeArchived || !ticket.archivedAt),
			),
		),
		archivedPage: vi.fn(async () => ({ items: [] as Ticket[] })),
	} satisfies ITicketStore;
	const projects = {
		get: vi.fn(async () => ({
			id: projectId,
			name: "Project",
			status: "ready" as const,
			createdAt: now.toISOString(),
		})),
		insert: vi.fn(),
		list: vi.fn(),
		setStatus: vi.fn(),
	} satisfies IProjectStore;
	const summary = new Map<string, Pick<Ticket, "agentStatus" | "needsAttention">>();
	const epicRecords = new Map<string, Epic>();
	const service = new TicketService(
		store,
		projects,
		new AccessService({ owner: "owner", origin: "https://forge.example.com" }),
		() => now,
		{
			chatThreads: vi.fn(),
			agentMetrics: vi.fn(),
			options: vi.fn(),
			clearPlan: vi.fn(),
			capabilities: vi.fn(async () => ({})),
			boardCapabilities: vi.fn(async () => new Map()),
			update: async (_actor, id, input) => store.update(id, input),
			setPriority: async (_actor, id, priority) => store.updatePriority(id, priority),
			settings: vi.fn(),
			validateSettings: vi.fn(),
			archive: async (_actor, ticket, archivedAt) => store.archive(ticket.id, archivedAt),
			assertEpicArchiveable: vi.fn(),
			move: async (_actor, ticket, input) => store.move(ticket.id, input),
			get: vi.fn(),
			boardSummary: vi.fn(async () => summary),
			approve: vi.fn(),
			queueMerge: vi.fn(),
			reassignQuota: vi.fn(),
			commitCheckpoint: vi.fn(),
			mergeIntoMain: vi.fn(),
			message: vi.fn(),
			tick: vi.fn(),
			recover: vi.fn(),
		},
		{
			get: vi.fn(async (id: string) => epicRecords.get(id)),
			archive: vi.fn(),
			listByIds: vi.fn(async () => []),
			childCounts: vi.fn(async () => new Map()),
		},
	);
	return { service, tickets, store, projects, summary, epicRecords };
};

test("global access and scope validation are independent of repository readiness", async () => {
	const { service, projects, store } = fixture();
	const ticket = await service.create(actor, { title: "Owned", description: "", projectId });
	expect(ticket.projectId).toBe(projectId);
	projects.get.mockClear();
	await service.list(actor);
	await service.get(actor, ticket.id);
	expect(projects.get).not.toHaveBeenCalled();
	for (const action of [
		() => service.list({ username: "guest" }),
		() => service.get({ username: "guest" }, ticket.id),
		() => service.create({ username: "guest" }, { title: "Denied", description: "", projectId }),
	])
		await expect(action()).rejects.toThrow("Access denied");
	projects.get.mockResolvedValueOnce(undefined!);
	await expect(service.create(actor, { title: "Unknown", description: "", projectId })).rejects.toThrow(
		"invalid-request",
	);
	await expect(
		service.update(actor, ticket.id, {
			title: "Invalid",
			description: "",
			projectId: "invalid",
		}),
	).rejects.toThrow("invalid-request");
	expect(store.insert).toHaveBeenCalledTimes(1);
	expect(store.update).not.toHaveBeenCalled();
});

test("global moves can use another project as an anchor without changing ticket ownership", async () => {
	const { service, tickets, store } = fixture();
	const ticket = await service.create(actor, { title: "Task", description: "", projectId });
	tickets.set("TASK-2", { ...ticket, id: "TASK-2", projectId: "123e4567-e89b-42d3-a456-426614174001" });
	expect(await service.list(actor)).toHaveLength(2);
	await expect(service.move(actor, ticket.id, { status: "backlog", beforeId: "TASK-2" })).rejects.toThrow(
		"ticket-conflict",
	);
	const move = { status: "backlog", beforeId: "TASK-2", scope: "global" } as const;
	await expect(service.move(actor, ticket.id, move)).resolves.toMatchObject({ projectId });
	expect(store.move).toHaveBeenCalledWith(ticket.id, move);
	tickets.set("TASK-2", { ...tickets.get("TASK-2")!, status: "todo", priority: "P0" });
	await expect(service.move(actor, ticket.id, { ...move, status: "todo" })).rejects.toThrow("ticket-conflict");
});

test("scoped edits conceal foreign tickets and reject archived or non-Backlog tickets", async () => {
	const { service, tickets, store } = fixture();
	const ticket = await service.create(actor, { projectId, title: "Task", description: "" });
	const input = { title: "Changed", description: "" };
	const otherProject = "123e4567-e89b-42d3-a456-426614174001";
	await expect(service.updateInProject(actor, ticket.id, otherProject, input)).rejects.toThrow("ticket-not-found");
	await expect(service.updateInProject(actor, "TASK-2", projectId, input)).rejects.toThrow("ticket-not-found");
	for (const status of ["todo", "in-progress", "done"] as const) {
		tickets.get(ticket.id)!.status = status;
		await expect(service.updateInProject(actor, ticket.id, projectId, input)).rejects.toThrow("ticket-conflict");
	}
	tickets.get(ticket.id)!.status = "backlog";
	await service.archive(actor, ticket.id);
	await expect(service.updateInProject(actor, ticket.id, projectId, input)).rejects.toThrow("ticket-conflict");
	expect(store.update).not.toHaveBeenCalled();
});

test("archived lists require owner access and retain order without workflow indicators", async () => {
	const { service, tickets, summary, store } = fixture();
	const ticket = await service.create(actor, { title: "Task", description: "", projectId });
	const archived = { ...ticket, id: "TASK-2", status: "todo" as const, archivedAt: now.toISOString() };
	tickets.set(archived.id, archived);
	summary.set(archived.id, { agentStatus: "queued", needsAttention: true });
	expect((await service.list(actor)).map((value) => value.id)).toEqual([ticket.id]);
	expect(await service.list(actor, true)).toEqual([ticket, archived]);
	expect(store.list).toHaveBeenLastCalledWith(true);
	await expect(service.list({ username: "guest" }, true)).rejects.toThrow("Access denied");
});

test("create backlog tickets, edit scope and delegate moves to the workflow", async () => {
	const { service } = fixture();
	const value = await service.create(actor, { projectId, title: " Task ", description: "Scope" });
	expect(value).toMatchObject({ id: "TASK-1", title: "Task", status: "backlog" });
	expect(
		await service.update(actor, value.id, { title: "Edited", description: "New scope", projectId }),
	).toMatchObject({
		title: "Edited",
	});
	for (const status of ["todo", "in-progress", "done", "backlog"] as const) {
		expect((await service.move(actor, value.id, { status })).status).toBe(status);
	}
	expect(await service.list(actor)).toHaveLength(1);
});

test("new tickets default to Full access and preserve explicitly selected permissions", async () => {
	const { service } = fixture();
	const input = { projectId, title: "Task", description: "" };
	const defaulted = await service.create(actor, input);
	expect((await service.get(actor, defaulted.id)).executionSettings).toEqual({ permissions: "full-access" });
	const preset = await service.create(actor, { ...input, executionSettings: { workflowPreset: "one-shot" } });
	expect(preset.executionSettings).toEqual({ workflowPreset: "one-shot", permissions: "full-access" });
	const explicit = await service.create(actor, { ...input, executionSettings: { permissions: "ask" } });
	expect(explicit.executionSettings).toEqual({ permissions: "ask" });
});

test("ready tickets without workflows retain their queued status; inactive cards have no icon", async () => {
	const { service, tickets } = fixture();
	const ticket = await service.create(actor, { projectId, title: "Task", description: "" });
	for (const status of ["backlog", "todo", "in-progress", "done"] as const) {
		tickets.set(ticket.id, { ...ticket, status });
		expect((await service.list(actor))[0]?.agentStatus).toBe(status === "todo" ? "queued" : undefined);
	}
});

test("list combines workflow status and attention while excluding inactive columns", async () => {
	const { service, tickets, summary } = fixture();
	const ticket = await service.create(actor, { projectId, title: "Task", description: "" });
	for (const status of ["backlog", "todo", "in-progress", "done"] as const) {
		tickets.set(ticket.id, { ...ticket, status });
		for (const flags of [
			{ agentStatus: "queued" as const },
			{ agentStatus: "working" as const },
			{ needsAttention: true as const },
			{},
		]) {
			summary.set(ticket.id, flags);
			expect((await service.list(actor))[0]).toEqual({
				...ticket,
				status,
				...(status === "todo" || status === "in-progress" ? flags : {}),
			});
		}
	}
});

test("archived tickets can be read but cannot be edited, moved or used as drop targets", async () => {
	const { service, tickets, store } = fixture();
	const ticket = await service.create(actor, { projectId, title: "Task", description: "Scope" });
	const other = { ...ticket, id: "TASK-2" };
	tickets.set(other.id, other);
	await expect(service.archive({ username: "guest" }, ticket.id)).rejects.toThrow("Access denied");
	expect(store.archive).not.toHaveBeenCalled();
	const archived = await service.archive(actor, ticket.id);
	expect(archived).toMatchObject({ ...ticket, archivedAt: now.toISOString() });
	expect(await service.get(actor, ticket.id)).toEqual(archived);
	await expect(service.update(actor, ticket.id, { title: "Changed", description: "", projectId })).rejects.toThrow(
		"ticket-conflict",
	);
	await expect(service.move(actor, ticket.id, { status: "todo" })).rejects.toThrow("ticket-conflict");
	await expect(service.move(actor, other.id, { status: "backlog", beforeId: ticket.id })).rejects.toThrow(
		"ticket-conflict",
	);
	expect(store.update).not.toHaveBeenCalled();
	expect(store.move).not.toHaveBeenCalled();
});

test("reject invalid input, missing tickets and invalid drop targets before mutation", async () => {
	const { service, tickets, store } = fixture();
	await expect(service.create(actor, { projectId, title: " ", description: "" })).rejects.toThrow("invalid-request");
	await expect(service.get(actor, "TASK-999")).rejects.toThrow("ticket-not-found");
	const ticket = await service.create(actor, { projectId, title: "Task", description: "" });
	tickets.set("TASK-2", { ...ticket, id: "TASK-2", status: "todo" });
	await expect(service.move(actor, ticket.id, { status: "backlog", beforeId: "TASK-2" })).rejects.toThrow(
		"ticket-conflict",
	);
	await expect(service.move(actor, ticket.id, { status: "done", beforeId: ticket.id })).rejects.toThrow(
		"ticket-conflict",
	);
	await expect(service.move(actor, ticket.id, { status: "done", beforeId: "TASK-999" })).rejects.toThrow(
		"ticket-conflict",
	);
	expect(store.move).not.toHaveBeenCalled();
});

test("parent changes rewrite only epic membership in every workflow state, including archived tickets", async () => {
	const { service, tickets, store, epicRecords } = fixture();
	epicRecords.set("EPIC-1", {
		id: "EPIC-1",
		projectId,
		title: "Milestone",
		description: "",
		createdAt: now.toISOString(),
	});
	const otherProject = "123e4567-e89b-42d3-a456-426614174001";
	epicRecords.set("EPIC-2", {
		id: "EPIC-2",
		projectId: otherProject,
		title: "Foreign",
		description: "",
		createdAt: now.toISOString(),
	});
	epicRecords.set("EPIC-3", {
		id: "EPIC-3",
		projectId,
		title: "Archived",
		description: "",
		createdAt: now.toISOString(),
		archivedAt: now.toISOString(),
	});
	await expect(service.setParent({ username: "guest" }, "TASK-1", { epicId: "EPIC-1" })).rejects.toThrow(
		"Access denied",
	);
	expect(store.updateParent).not.toHaveBeenCalled();
	await expect(service.setParent(actor, "TASK-999", { epicId: null })).rejects.toThrow("ticket-not-found");
	const ticket = await service.create(actor, { projectId, title: "Task", description: "" });
	for (const input of [{ epicId: "EPIC-0" }, { epicId: null, extra: true }, {}, { epicId: "EPIC-1", title: "x" }])
		await expect(service.setParent(actor, ticket.id, input as never)).rejects.toThrow("invalid-request");
	await expect(service.setParent(actor, "not-an-id", { epicId: "EPIC-1" })).rejects.toThrow("invalid-request");
	for (const epicId of ["EPIC-999", "EPIC-2", "EPIC-3"])
		await expect(service.setParent(actor, ticket.id, { epicId })).rejects.toThrow("invalid-request");
	expect(store.updateParent).not.toHaveBeenCalled();
	await expect(
		service.create(actor, { projectId, title: "Assigned", description: "", epicId: "EPIC-3" }),
	).rejects.toThrow("invalid-request");
	await expect(
		service.update(actor, ticket.id, { title: "Moved", description: "", projectId, epicId: "EPIC-3" }),
	).rejects.toThrow("invalid-request");
	// Membership changes work in Backlog, Ready, In progress, Done and for archived tickets.
	for (const status of ["backlog", "todo", "in-progress", "done"] as const) {
		tickets.get(ticket.id)!.status = status;
		expect(await service.setParent(actor, ticket.id, { epicId: "EPIC-1" })).toMatchObject({
			id: ticket.id,
			epicId: "EPIC-1",
			status,
		});
		expect(await service.setParent(actor, ticket.id, { epicId: null })).toMatchObject({
			id: ticket.id,
			epicId: null,
			status,
		});
	}
	await service.archive(actor, ticket.id);
	expect(await service.setParent(actor, ticket.id, { epicId: "EPIC-1" })).toMatchObject({
		epicId: "EPIC-1",
		archivedAt: now.toISOString(),
	});
	expect(await service.setParent(actor, ticket.id, { epicId: null })).toMatchObject({ epicId: null });
	expect(store.updateParent).toHaveBeenCalledWith(ticket.id, "EPIC-1");
	expect(store.update).not.toHaveBeenCalled();
	expect(store.move).not.toHaveBeenCalled();
});

test("epic archive cascade preflight, serialization and scheduler wake follow one order", async () => {
	const { service, store, epicRecords } = fixture();
	void service;
	const events: string[] = [];
	const assertEpicArchiveable = vi.fn(async () => {
		events.push("preflight");
	});
	const conflict = new TicketError("ticket-conflict");
	const epicsArchive = vi.fn(async () => {
		events.push("commit");
	});
	const wake = vi.fn(() => events.push("wake"));
	const serialized = new TicketService(
		store,
		{
			get: vi.fn(async () => ({
				id: projectId,
				name: "Project",
				status: "ready" as const,
				createdAt: now.toISOString(),
			})),
			insert: vi.fn(),
			list: vi.fn(),
			setStatus: vi.fn(),
		},
		new AccessService({ owner: "owner", origin: "https://forge.example.com" }),
		() => now,
		{ assertEpicArchiveable } as never,
		{
			get: vi.fn(async (id: string) => epicRecords.get(id)),
			archive: epicsArchive,
			listByIds: vi.fn(async () => []),
			childCounts: vi.fn(async () => new Map()),
		},
		wake,
	);
	await expect(serialized.archiveEpic({ username: "guest" }, "EPIC-1", now.toISOString())).rejects.toThrow(
		"Access denied",
	);
	await expect(serialized.archiveEpic(actor, "TASK-1", now.toISOString())).rejects.toThrow("invalid-request");
	expect(assertEpicArchiveable).not.toHaveBeenCalled();
	await serialized.archiveEpic(actor, "EPIC-1", now.toISOString());
	expect(events).toEqual(["preflight", "commit", "wake"]);
	assertEpicArchiveable.mockRejectedValueOnce(conflict);
	await expect(serialized.archiveEpic(actor, "EPIC-1", now.toISOString())).rejects.toMatchObject({
		code: "ticket-conflict",
	});
	expect(events).toEqual(["preflight", "commit", "wake"]);
});

test("create validates dependency references and allows cross-project and archived Done targets", async () => {
	const { service, tickets, store } = fixture();
	const foreignProject = "123e4567-e89b-42d3-a456-426614174001";
	await service.create(actor, { projectId, title: "First", description: "" });
	await service.create(actor, { projectId, title: "Second", description: "" });
	tickets.set("TASK-3", {
		id: "TASK-3",
		projectId: foreignProject,
		title: "Done foreign",
		description: "",
		status: "done" as const,
		priority: "P3",
		createdAt: now.toISOString(),
		archivedAt: now.toISOString(),
	});
	const dependent = await service.create(actor, {
		projectId,
		title: "Dependent",
		description: "",
		dependencyIds: ["TASK-1", "TASK-3"],
	});
	expect(dependent.dependencyIds).toEqual(["TASK-1", "TASK-3"]);
	expect((await service.get(actor, dependent.id)).dependencyIds).toEqual(["TASK-1", "TASK-3"]);
	tickets.set("TASK-4", {
		id: "TASK-4",
		projectId,
		title: "Archived unfinished",
		description: "",
		status: "backlog" as const,
		priority: "P3",
		createdAt: now.toISOString(),
		archivedAt: now.toISOString(),
	});
	for (const dependencyIds of [["TASK-999"], ["TASK-4"], ["TASK-1", "TASK-1"]])
		await expect(
			service.create(actor, { projectId, title: "Bad", description: "", dependencyIds }),
		).rejects.toThrow("invalid-request");
	expect(store.insert).toHaveBeenCalledTimes(3);
	expect(await service.list(actor)).toHaveLength(3);
});

test("update preserves omitted dependencies, clears an explicit empty list, and rejects invalid references", async () => {
	const { service, tickets } = fixture();
	await service.create(actor, { projectId, title: "First", description: "" });
	await service.create(actor, { projectId, title: "Second", description: "" });
	await service.create(actor, { projectId, title: "Third", description: "" });
	// Scoped edits never carry dependency IDs and preserve the saved list.
	await service.updateInProject(actor, "TASK-1", projectId, { title: "First", description: "" });
	let edited = await service.update(actor, "TASK-1", {
		projectId,
		title: "First",
		description: "",
		dependencyIds: ["TASK-2", "TASK-3"],
	});
	expect(edited.dependencyIds).toEqual(["TASK-2", "TASK-3"]);
	edited = await service.update(actor, "TASK-1", { projectId, title: "First", description: "" });
	expect(edited.dependencyIds).toEqual(["TASK-2", "TASK-3"]);
	edited = await service.update(actor, "TASK-1", {
		projectId,
		title: "First",
		description: "",
		dependencyIds: [],
	});
	expect(edited.dependencyIds).toEqual([]);
	for (const dependencyIds of [["TASK-999"], ["TASK-1"]])
		await expect(
			service.update(actor, "TASK-1", { projectId, title: "First", description: "", dependencyIds }),
		).rejects.toThrow("invalid-request");
	expect((await service.get(actor, "TASK-1")).dependencyIds).toEqual([]);
	expect(tickets.get("TASK-2")).toBeDefined();
});

test("update rejects direct and indirect dependency cycles and retains archived unfinished references", async () => {
	const { service, tickets } = fixture();
	await service.create(actor, { projectId, title: "A", description: "" });
	await service.create(actor, { projectId, title: "B", description: "" });
	await service.create(actor, { projectId, title: "C", description: "" });
	// A direct cycle back to the edited ticket is rejected and leaves saved scope untouched.
	await service.update(actor, "TASK-1", { projectId, title: "A", description: "", dependencyIds: ["TASK-2"] });
	await expect(
		service.update(actor, "TASK-2", { projectId, title: "B", description: "", dependencyIds: ["TASK-1"] }),
	).rejects.toThrow("invalid-request");
	expect((await service.get(actor, "TASK-2")).dependencyIds).toBeUndefined();
	// An indirect cycle closing through the edited ticket is rejected the same way.
	await service.update(actor, "TASK-2", { projectId, title: "B", description: "", dependencyIds: ["TASK-3"] });
	await expect(
		service.update(actor, "TASK-3", { projectId, title: "C", description: "", dependencyIds: ["TASK-1"] }),
	).rejects.toThrow("invalid-request");
	// New references to archived unfinished tickets are rejected; retained references survive.
	tickets.get("TASK-3")!.archivedAt = now.toISOString();
	await expect(
		service.update(actor, "TASK-1", { projectId, title: "A", description: "", dependencyIds: ["TASK-3"] }),
	).rejects.toThrow("invalid-request");
	expect((await service.get(actor, "TASK-1")).dependencyIds).toEqual(["TASK-2"]);
	tickets.get("TASK-2")!.archivedAt = now.toISOString();
	expect(
		await service.update(actor, "TASK-1", { projectId, title: "A", description: "", dependencyIds: ["TASK-2"] }),
	).toMatchObject({ dependencyIds: ["TASK-2"] });
	await expect(
		service.update(actor, "TASK-1", {
			projectId,
			title: "A",
			description: "",
			dependencyIds: ["TASK-2", "TASK-3"],
		}),
	).rejects.toThrow("invalid-request");
	expect((await service.get(actor, "TASK-1")).dependencyIds).toEqual(["TASK-2"]);
});

test("concurrent reciprocal dependency edits allow at most one winner", async () => {
	const { service } = fixture();
	const first = await service.create(actor, { projectId, title: "A", description: "" });
	const second = await service.create(actor, { projectId, title: "B", description: "" });
	const results = await Promise.allSettled([
		service.update(actor, first.id, { projectId, title: "A", description: "", dependencyIds: [second.id] }),
		service.update(actor, second.id, { projectId, title: "B", description: "", dependencyIds: [first.id] }),
	]);
	expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
	const rejected = results.find((result) => result.status === "rejected");
	expect(rejected).toBeDefined();
	expect((rejected as PromiseRejectedResult).reason).toMatchObject({ code: "invalid-request" });
	const firstTicket = await service.get(actor, first.id);
	const secondTicket = await service.get(actor, second.id);
	expect([firstTicket.dependencyIds, secondTicket.dependencyIds]).toEqual(expect.arrayContaining([undefined]));
	expect(firstTicket.dependencyIds ? firstTicket.dependencyIds : secondTicket.dependencyIds).toHaveLength(1);
});

test("priority mutation validates input and delegates eligible writes with project scope", async () => {
	const { service, tickets, store } = fixture();
	const ticket = await service.create(actor, { projectId, title: "Task", description: "" });
	expect(ticket.priority).toBe("P3");
	await expect(service.setPriority({ username: "guest" }, ticket.id, "P0")).rejects.toThrow("Access denied");
	for (const priority of ["P5", "p0", "", null, 0, ["P3"]] as const)
		await expect(service.setPriority(actor, ticket.id, priority as never)).rejects.toThrow("invalid-request");
	await expect(service.setPriority(actor, "invalid", "P0")).rejects.toThrow("invalid-request");
	expect(store.updatePriority).not.toHaveBeenCalled();
	await expect(service.setPriority(actor, "TASK-999", "P0")).rejects.toThrow("ticket-not-found");
	expect(store.updatePriority).toHaveBeenCalledTimes(1);
	store.updatePriority.mockClear();
	for (const status of ["backlog", "todo", "in-progress"] as const) {
		tickets.get(ticket.id)!.status = status;
		expect((await service.setPriority(actor, ticket.id, "P0")).priority).toBe("P0");
		expect(tickets.get(ticket.id)).toMatchObject({ priority: "P0", status });
	}
	expect(store.updatePriority).toHaveBeenCalledTimes(3);
	expect(store.updatePriority).toHaveBeenNthCalledWith(1, ticket.id, "P0");
	await service.setPriority(actor, ticket.id, "P1", projectId);
	expect(store.updatePriority).toHaveBeenLastCalledWith(ticket.id, "P1");
});

test("priority mutations preserve status and position through unrelated edits", async () => {
	const { service } = fixture();
	const ticket = await service.create(actor, { projectId, title: "Task", description: "", priority: "P0" });
	expect(ticket.priority).toBe("P0");
	const updated = await service.update(actor, ticket.id, { title: "Renamed", description: "", projectId });
	expect(updated).toMatchObject({ priority: "P0", status: "backlog", title: "Renamed" });
});

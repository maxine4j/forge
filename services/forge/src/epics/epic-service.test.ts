import type { Epic, Ticket } from "@forge/contracts/tickets";
import { expect, test, vi } from "vitest";

import { AccessService } from "../auth/access-service.ts";
import type { ITicketService } from "../tickets/ticket-service.ts";
import { EpicService } from "./epic-service.ts";
import type { IEpicStore } from "./epic-store.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const fixture = () => {
	const epic: Epic = {
		id: "EPIC-1",
		projectId,
		title: "Milestone",
		description: "Scope",
		createdAt: "2026-11-03T00:00:00.000Z",
	};
	const children: Ticket[] = [];
	const countsFor = (): Map<string, import("@forge/contracts/tickets").EpicChildCounts> => {
		const counts = new Map<string, import("@forge/contracts/tickets").EpicChildCounts>();
		for (const ticket of children) {
			if (ticket.archivedAt || !ticket.epicId) continue;
			const current = counts.get(ticket.epicId) ?? { backlog: 0, todo: 0, "in-progress": 0, done: 0 };
			current[ticket.status]++;
			counts.set(ticket.epicId, current);
		}
		return counts;
	};
	const store = {
		list: vi.fn(async (includeArchived = false) => [epic].filter((value) => includeArchived || !value.archivedAt)),
		get: vi.fn(async (id: string) => (id === epic.id ? epic : undefined)),
		insert: vi.fn(async () => epic),
		update: vi.fn(),
		archive: vi.fn(),
		listByIds: vi.fn(async (ids: string[]) => (ids.includes(epic.id) ? [epic] : [])),
		childCounts: vi.fn(async () => countsFor()),
		archivedPage: vi.fn(async () => ({ items: [] as import("@forge/contracts/tickets").Epic[] })),
	} satisfies IEpicStore;
	const tickets = {
		listByEpic: vi.fn(async (_actor, epicId: string, includeArchived = false) =>
			children.filter((ticket) => ticket.epicId === epicId && (includeArchived || !ticket.archivedAt)),
		),
		archiveEpic: vi.fn(),
	} satisfies Pick<ITicketService, "listByEpic" | "archiveEpic">;
	const service = new EpicService(
		store,
		tickets,
		new AccessService({ owner: "owner", origin: "https://forge.example.com" }),
		() => new Date(epic.createdAt),
		{
			get: vi.fn(async () => ({
				id: projectId,
				status: "ready" as const,
				createdAt: epic.createdAt,
				name: "Project",
			})),
			list: vi.fn(),
			insert: vi.fn(),
			setStatus: vi.fn(),
		},
	);
	const child = (id: number, status: Ticket["status"], epicId: string | null = epic.id): Ticket => ({
		id: `TASK-${id}`,
		title: "Child",
		description: "",
		projectId,
		createdAt: epic.createdAt,
		status,
		priority: "P3",
		epicId,
	});
	return { service, children, child, store, tickets, epic };
};
const owner = { username: "owner" };

test("summary counts and detail share non-archived children in ticket order; completion follows membership", async () => {
	const { service, children, child } = fixture();
	expect(await service.get(owner, "EPIC-1")).toMatchObject({ total: 0, done: 0, complete: false });
	children.push(
		child(4, "done"),
		child(2, "todo"),
		child(1, "backlog"),
		child(3, "in-progress"),
		child(5, "done", null),
		{ ...child(6, "backlog"), archivedAt: "2026-11-04T00:00:00.000Z" },
	);
	const detail = await service.get(owner, "EPIC-1");
	expect(detail).toMatchObject({
		total: 4,
		done: 1,
		complete: false,
		counts: { backlog: 1, todo: 1, "in-progress": 1, done: 1 },
	});
	expect(detail.children.map((ticket) => ticket.id)).toEqual(["TASK-4", "TASK-2", "TASK-1", "TASK-3"]);
	const { children: _children, ...summary } = detail;
	expect(await service.list(owner)).toEqual([summary]);
	for (const ticket of children.slice(0, 4)) ticket.status = "done";
	expect(await service.get(owner, "EPIC-1")).toMatchObject({ total: 4, done: 4, complete: true });
	children[5]!.archivedAt = undefined;
	expect(await service.get(owner, "EPIC-1")).toMatchObject({ total: 5, complete: false });
	children[5]!.epicId = "EPIC-2";
	expect(await service.get(owner, "EPIC-1")).toMatchObject({ total: 4, complete: true });
});

test("service validates scope and identity and authorizes every operation before reading or writing", async () => {
	const { service, store, tickets, epic } = fixture();
	const stranger = { username: "guest" };
	for (const operation of [
		() => service.list(stranger),
		() => service.get(stranger, epic.id),
		() => service.create(stranger, { projectId, title: "Denied" }),
		() => service.update(stranger, epic.id, { title: "Denied" }),
	])
		await expect(operation()).rejects.toThrow("Access denied");
	expect(store.list).not.toHaveBeenCalled();
	expect(store.get).not.toHaveBeenCalled();
	expect(store.insert).not.toHaveBeenCalled();
	expect(store.update).not.toHaveBeenCalled();
	expect(tickets.listByEpic).not.toHaveBeenCalled();
	await expect(service.get(owner, "TASK-1")).rejects.toThrow("invalid-request");
	await expect(service.get(owner, "EPIC-999")).rejects.toThrow("epic-not-found");
	await expect(service.create(owner, { projectId, title: " " })).rejects.toThrow("invalid-request");
	await expect(service.update(owner, epic.id, { title: "Valid", description: "x".repeat(4001) })).rejects.toThrow(
		"invalid-request",
	);
	await service.create(owner, { projectId, title: "  Trimmed  " });
	expect(store.insert).toHaveBeenCalledWith({ projectId, title: "Trimmed", description: "" }, epic.createdAt);
});

test("archive authorizes and validates before cascading and returns the archived detail", async () => {
	const { service, store, tickets, epic } = fixture();
	const stranger = { username: "guest" };
	await expect(service.archive(stranger, epic.id)).rejects.toThrow("Access denied");
	expect(store.get).not.toHaveBeenCalled();
	expect(tickets.archiveEpic).not.toHaveBeenCalled();
	await expect(service.archive(owner, "TASK-1")).rejects.toThrow("invalid-request");
	await expect(service.archive(owner, "EPIC-999")).rejects.toThrow("epic-not-found");
	const archivedAt = "2026-11-04T00:00:00.000Z";
	const clock = { value: epic.createdAt };
	const timed = new EpicService(
		store,
		tickets,
		new AccessService({ owner: "owner", origin: "https://forge.example.com" }),
		() => new Date(clock.value),
		{
			get: vi.fn(async () => ({
				id: projectId,
				status: "ready" as const,
				createdAt: epic.createdAt,
				name: "Project",
			})),
			list: vi.fn(),
			insert: vi.fn(),
			setStatus: vi.fn(),
		},
	);
	expect(await timed.archive(owner, epic.id)).toMatchObject({ id: epic.id });
	expect(tickets.archiveEpic).toHaveBeenCalledWith(owner, epic.id, epic.createdAt);
	clock.value = archivedAt;
	expect(await timed.archive(owner, epic.id)).toMatchObject({ id: epic.id });
	expect(tickets.archiveEpic).toHaveBeenCalledWith(owner, epic.id, archivedAt);
});

test("archived epics retain every current child while summary counts follow active children", async () => {
	const { service, children, child, epic } = fixture();
	const archivedAt = "2026-11-04T00:00:00.000Z";
	children.push(child(1, "done"), child(2, "backlog"));
	let detail = await service.get(owner, epic.id);
	expect(detail).toMatchObject({ total: 2, done: 1, complete: false });
	expect(detail.children.map((ticket) => ticket.id)).toEqual(["TASK-1", "TASK-2"]);
	expect(detail).not.toHaveProperty("archivedAt");
	epic.archivedAt = archivedAt;
	detail = await service.get(owner, epic.id);
	expect(detail).toMatchObject({ archivedAt, total: 2, done: 1, complete: false, counts: { backlog: 1 } });
	expect(detail.children.map((ticket) => ticket.id)).toEqual(["TASK-1", "TASK-2"]);
	for (const ticket of detail.children) ticket.archivedAt = archivedAt;
	expect(await service.get(owner, epic.id)).toMatchObject({ total: 0, complete: false });
	expect(await service.list(owner)).toEqual([]);
	expect(await service.list(owner, true)).toMatchObject([{ id: epic.id, archivedAt, total: 0 }]);
});

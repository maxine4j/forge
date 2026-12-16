import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { expect, test, vi } from "vitest";

import { EpicError } from "../epics/errors.ts";
import { TicketError } from "../tickets/errors.ts";
import { backlogServer, type BacklogServices } from "./tools.ts";

test("catalog validates strict inputs and returns compact results and stable private errors", async () => {
	const actor = { username: "owner" };
	const projectId = "123e4567-e89b-42d3-a456-426614174000";
	const title = "Task";
	const description = "";
	const createdAt = "2026-11-03T00:00:00.000Z";
	const saved = {
		id: "TASK-1",
		projectId,
		title,
		description,
		status: "backlog" as const,
		priority: "P3" as const,
		epicId: null,
	};
	const tickets = {
		create: vi.fn<BacklogServices["tickets"]["create"]>(async () => ({
			...saved,
			priority: "P3" as const,
			createdAt,
		})),
		updateInProject: vi.fn<BacklogServices["tickets"]["updateInProject"]>(async () => ({
			...saved,
			priority: "P3" as const,
			createdAt,
		})),
		setPriority: vi.fn<BacklogServices["tickets"]["setPriority"]>(async () => ({
			...saved,
			priority: "P3" as const,
			createdAt,
		})),
	};
	const epics = {
		create: vi.fn<BacklogServices["epics"]["create"]>(),
		updateInProject: vi.fn<BacklogServices["epics"]["updateInProject"]>(),
	};
	const server = backlogServer({ actor, tickets, epics }, projectId);
	const client = new Client({ name: "test", version: "1" });
	const [local, remote] = InMemoryTransport.createLinkedPair();
	try {
		await server.connect(remote);
		await client.connect(local);
		const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
		const list = await client.listTools();
		expect(
			list.tools.map(({ name, inputSchema }) => [
				name,
				inputSchema.required,
				inputSchema["additionalProperties"],
			]),
		).toEqual([
			["create_ticket", ["title"], false],
			["update_ticket", ["title", "description", "ticketId"], false],
			["set_ticket_priority", ["ticketId", "priority"], false],
			["create_epic", ["title"], false],
			["update_epic", ["title", "description", "epicId"], false],
		]);
		for (const fields of [
			{ status: "todo" },
			{ projectId },
			{ executionSettings: {} },
			{ beforeId: "TASK-2" },
			{ priority: "P5" },
			{ priority: "p0" },
		]) {
			expect(await call("create_ticket", { title, ...fields })).toMatchObject({
				isError: true,
				structuredContent: { code: "invalid-request" },
			});
		}
		for (const [name, args] of [
			["update_ticket", { title, description }],
			["update_ticket", { title, ticketId: saved.id }],
			["set_ticket_priority", { title }],
			["set_ticket_priority", { ticketId: saved.id }],
			["set_ticket_priority", { ticketId: saved.id, priority: "P5" }],
			["set_ticket_priority", { ticketId: "TASK-0", priority: "P0" }],
			["set_ticket_priority", { ticketId: saved.id, priority: "P0", projectId }],
			["update_epic", { title, description, epicId: saved.id }],
			["create_ticket", { title, epicId: null }],
			["create_epic", { title: " " }],
		] as const)
			expect(await call(name, args)).toMatchObject({
				isError: true,
				structuredContent: { code: "invalid-request" },
			});
		expect(await call("move_ticket", {})).toMatchObject({
			isError: true,
			structuredContent: { code: "unknown-tool" },
		});
		expect(tickets.create).not.toHaveBeenCalled();
		expect(tickets.updateInProject).not.toHaveBeenCalled();
		expect(tickets.setPriority).not.toHaveBeenCalled();
		expect(epics.create).not.toHaveBeenCalled();
		expect(epics.updateInProject).not.toHaveBeenCalled();
		expect(await call("create_ticket", { title: " Task " })).toEqual({
			content: [{ type: "text", text: JSON.stringify(saved) }],
			structuredContent: saved,
		});
		expect(tickets.create).toHaveBeenCalledWith(actor, { title: "Task", description: "", projectId });
		tickets.create.mockResolvedValueOnce({ ...saved, priority: "P0", createdAt });
		expect(await call("create_ticket", { title, priority: "P0" })).toMatchObject({
			structuredContent: { priority: "P0" },
		});
		expect(tickets.create).toHaveBeenLastCalledWith(actor, {
			title,
			description: "",
			projectId,
			priority: "P0",
		});
		tickets.updateInProject.mockRejectedValueOnce(new TicketError("ticket-not-found"));
		epics.updateInProject.mockRejectedValueOnce(new EpicError("epic-not-found"));
		const missing = await call("update_ticket", { ticketId: saved.id, title, description });
		expect(missing).toMatchObject({ isError: true, structuredContent: { code: "not-found" } });
		expect(await call("update_epic", { epicId: "EPIC-1", title, description })).toEqual(missing);
		tickets.setPriority.mockRejectedValueOnce(new TicketError("ticket-not-found"));
		expect(await call("set_ticket_priority", { ticketId: "TASK-999", priority: "P0" })).toEqual(missing);
		tickets.setPriority.mockRejectedValueOnce(new TicketError("ticket-conflict"));
		expect(await call("set_ticket_priority", { ticketId: saved.id, priority: "P0" })).toMatchObject({
			isError: true,
			structuredContent: {
				code: "ticket-conflict",
				message: "Only active Backlog, Ready, and In progress tickets have an editable priority.",
			},
		});
		tickets.updateInProject.mockRejectedValueOnce(new TicketError("ticket-conflict"));
		expect(await call("update_ticket", { ticketId: saved.id, title, description })).toMatchObject({
			isError: true,
			structuredContent: { code: "ticket-conflict", message: "Only active Backlog tickets can be edited." },
		});
		tickets.setPriority.mockResolvedValueOnce({ ...saved, priority: "P1", createdAt });
		expect(await call("set_ticket_priority", { ticketId: saved.id, priority: "P1" })).toEqual({
			content: [{ type: "text", text: JSON.stringify({ ...saved, priority: "P1" }) }],
			structuredContent: { ...saved, priority: "P1" },
		});
		expect(tickets.setPriority).toHaveBeenLastCalledWith(actor, saved.id, "P1", projectId);
		tickets.create.mockRejectedValueOnce(new Error("private exception"));
		const failure = await call("create_ticket", { title });
		expect(failure).toMatchObject({ isError: true, structuredContent: { code: "unavailable" } });
		expect(JSON.stringify(failure)).not.toContain("private exception");
	} finally {
		await client.close();
		await server.close();
	}
});

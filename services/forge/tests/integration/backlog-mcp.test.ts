import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, vi } from "vitest";

import { backlogFixture, owner } from "../fixtures/backlog.ts";

test("SDK client writes project backlog through SQLite and listener drains before restart", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-backlog-mcp-"));
	const path = join(root, "forge.sqlite");
	let fixture = await backlogFixture(path);
	let listener = await fixture.listener();
	const client = new Client({ name: "test", version: "1" });
	try {
		const projectId = await fixture.project("Project");
		const other = await fixture.project("Other");
		const settings = listener.options(projectId);
		const endpoint = new URL(settings.url);
		expect(endpoint.hostname).toBe("127.0.0.1");
		expect(listener.options(other).http_headers).not.toEqual(settings.http_headers);
		const post = (headers: Record<string, string>, chunks: string[] = ["{}"], url = endpoint) =>
			new Promise<number | undefined>((resolve, reject) => {
				const req = request(url, { method: "POST", headers }, (response) => {
					response.resume();
					resolve(response.statusCode);
				});
				req.on("error", reject);
				for (const chunk of chunks) req.write(chunk);
				req.end();
			});
		expect(await post({})).toBe(401);
		expect(await post({ Authorization: "Bearer incorrect" })).toBe(401);
		expect(await post({ ...settings.http_headers, Host: "untrusted.example" })).toBe(403);
		expect(await post({ ...settings.http_headers, Origin: "https://untrusted.example" })).toBe(403);
		expect(await post({ ...settings.http_headers, "Content-Length": "65537" })).toBe(413);
		expect(await post(settings.http_headers, [" ".repeat(65536), " "])).toBe(413);
		const transport = new StreamableHTTPClientTransport(endpoint, {
			requestInit: { headers: settings.http_headers },
		});
		await client.connect(transport);
		const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
		const epic = { id: "EPIC-1", projectId, title: "Epic", description: "" };
		expect(await call("create_epic", { title: "Epic" })).toMatchObject({ structuredContent: epic });
		const foreignEpic = await fixture.epics.create(owner, { projectId: other, title: "Foreign" });
		const foreignTicket = await fixture.tickets.create(owner, {
			projectId: other,
			title: "Foreign",
			description: "",
		});
		expect(await call("create_ticket", { title: "Invalid", epicId: foreignEpic.id })).toMatchObject({
			isError: true,
			structuredContent: { code: "invalid-request" },
		});
		const ticket = {
			id: "TASK-2",
			projectId,
			title: "Ticket",
			description: "",
			status: "backlog",
			epicId: epic.id,
		};
		expect(await call("create_ticket", { title: ticket.title, epicId: epic.id })).toMatchObject({
			structuredContent: ticket,
		});
		expect(await fixture.jobs.get(ticket.id)).toBeUndefined();
		expect(fixture.wake).not.toHaveBeenCalled();
		const position = await fixture.db.all("SELECT position FROM tickets WHERE id=?", [ticket.id]);
		const ticketEdit = { ticketId: ticket.id, title: "Edited ticket", description: "Changed" };
		expect(await call("update_ticket", ticketEdit)).toMatchObject({
			structuredContent: { ...ticket, title: ticketEdit.title, description: ticketEdit.description },
		});
		expect(await call("update_ticket", { ...ticketEdit, epicId: foreignEpic.id })).toMatchObject({
			isError: true,
			structuredContent: { code: "invalid-request" },
		});
		expect(await call("update_ticket", { ...ticketEdit, epicId: null, description: "" })).toMatchObject({
			structuredContent: { ...ticket, title: ticketEdit.title, epicId: null },
		});
		const replacement = await fixture.epics.create(owner, { projectId, title: "Replacement" });
		expect(await call("update_ticket", { ...ticketEdit, epicId: replacement.id, description: "" })).toMatchObject({
			structuredContent: { ...ticket, title: ticketEdit.title, epicId: replacement.id },
		});
		expect(await fixture.db.all("SELECT position FROM tickets WHERE id=?", [ticket.id])).toEqual(position);
		for (const [tool, key, foreignId, missingId] of [
			["update_ticket", "ticketId", foreignTicket.id, "TASK-999"],
			["update_epic", "epicId", foreignEpic.id, "EPIC-999"],
		] as const) {
			const input = { title: "Denied", description: "" };
			const rejected = await call(tool, { ...input, [key]: foreignId });
			expect(rejected).toMatchObject({ isError: true, structuredContent: { code: "not-found" } });
			expect(await call(tool, { ...input, [key]: missingId })).toEqual(rejected);
		}
		fixture.wake.mockClear();
		expect(await call("set_ticket_priority", { ticketId: ticket.id, priority: "P0" })).toMatchObject({
			structuredContent: { id: ticket.id, projectId, priority: "P0", status: "backlog" },
		});
		expect(await fixture.db.all("SELECT priority FROM tickets WHERE id=?", [ticket.id])).toEqual([
			{ priority: "P0" },
		]);
		expect(fixture.wake).toHaveBeenCalledTimes(1);
		for (const args of [
			{ ticketId: ticket.id, priority: "P5" },
			{ ticketId: ticket.id, priority: "p0" },
			{ ticketId: ticket.id, priority: 0 },
			{ ticketId: ticket.id },
			{ ticketId: ticket.id, priority: "P0", projectId },
			{ ticketId: "TASK-0", priority: "P0" },
		])
			expect(await call("set_ticket_priority", args)).toMatchObject({
				isError: true,
				structuredContent: { code: "invalid-request" },
			});
		fixture.wake.mockClear();
		const deniedPriority = await call("set_ticket_priority", { ticketId: foreignTicket.id, priority: "P0" });
		expect(deniedPriority).toMatchObject({ isError: true, structuredContent: { code: "not-found" } });
		expect(await call("set_ticket_priority", { ticketId: "TASK-999", priority: "P0" })).toEqual(deniedPriority);
		expect(fixture.wake).not.toHaveBeenCalled();
		expect(await call("create_ticket", { title: "Urgent", priority: "P0" })).toMatchObject({
			structuredContent: { projectId, priority: "P0", status: "backlog" },
		});
		const child = await fixture.tickets.create(owner, {
			projectId,
			title: "Child",
			description: "",
			epicId: epic.id,
		});
		await fixture.ticketStore.move(child.id, { status: "done" });
		expect(await call("set_ticket_priority", { ticketId: child.id, priority: "P0" })).toMatchObject({
			isError: true,
			structuredContent: {
				code: "ticket-conflict",
				message: "Only active Backlog, Ready, and In progress tickets have an editable priority.",
			},
		});
		expect(await fixture.epics.get(owner, epic.id)).toMatchObject({ complete: true });
		const updatedEpic = { ...epic, title: "Edited epic", description: "Still complete" };
		expect(
			await call("update_epic", {
				epicId: epic.id,
				title: updatedEpic.title,
				description: updatedEpic.description,
			}),
		).toMatchObject({
			structuredContent: updatedEpic,
		});
		expect(await fixture.epics.get(owner, epic.id)).toMatchObject({ ...updatedEpic, complete: true });
		expect(await fixture.tickets.get(owner, ticket.id)).toMatchObject({
			title: ticketEdit.title,
			description: "",
			status: "backlog",
		});
		const update = fixture.ticketStore.update.bind(fixture.ticketStore);
		const gate = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		vi.spyOn(fixture.ticketStore, "update").mockImplementationOnce(async (...args) => {
			entered.resolve();
			await gate.promise;
			await update(...args);
		});
		const writing = call("update_ticket", { ...ticketEdit, title: "Drained" });
		await entered.promise;
		const closed = vi.fn();
		const closing = listener.close().then(closed);
		await files.stat(path);
		expect(closed).not.toHaveBeenCalled();
		gate.resolve();
		expect(await writing).toMatchObject({ structuredContent: { id: ticket.id, title: "Drained" } });
		await closing;
		await expect(post(settings.http_headers)).rejects.toThrow();
		await fixture.db.close();
		fixture = await backlogFixture(path);
		listener = await fixture.listener();
		const next = listener.options(projectId);
		expect(await post(settings.http_headers, ["{}"], new URL(next.url))).toBe(401);
		expect(await fixture.tickets.get(owner, ticket.id)).toMatchObject({
			title: "Drained",
			status: "backlog",
			priority: "P0",
		});
		expect(await fixture.epics.get(owner, epic.id)).toMatchObject({ ...updatedEpic, complete: true });
	} finally {
		await client.close();
		await listener.close();
		await fixture.db.close();
		await files.rm(root, { recursive: true, force: true });
	}
}, 30000);

test("a queued scoped edit obeys the workflow transition and reset guards", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-backlog-race-"));
	const f = await backlogFixture(join(root, "forge.sqlite"));
	try {
		const projectId = await f.project("Project");
		const input = { projectId, title: "Original", description: "" };
		const ticket = await f.tickets.create(owner, input);
		const gate = Promise.withResolvers<void>();
		const moving = Promise.withResolvers<void>();
		f.catalogOptions.mockImplementationOnce(async () => {
			moving.resolve();
			await gate.promise;
			return { models: [], skills: [] };
		});
		// Use the workflow entry point directly so the edit queues under the workflow lock.
		const transition = f.workflow.move(owner, ticket, { status: "todo" });
		await moving.promise;
		const update = f.workflow.update.bind(f.workflow);
		const editing = Promise.withResolvers<void>();
		vi.spyOn(f.workflow, "update").mockImplementationOnce((...args) => {
			editing.resolve();
			return update(...args);
		});
		const rejected = expect(
			f.tickets.updateInProject(owner, ticket.id, projectId, { title: "Too late", description: "" }),
		).rejects.toThrow("ticket-conflict");
		await editing.promise;
		gate.resolve();
		await transition;
		await rejected;
		expect(await f.tickets.get(owner, ticket.id)).toMatchObject({ title: input.title, status: "todo" });
		await f.tickets.move(owner, ticket.id, { status: "backlog" });
		expect(await f.tickets.update(owner, ticket.id, { ...input, title: "Owner edited" })).toMatchObject({
			title: "Owner edited",
			status: "backlog",
		});
		await f.jobs.save({ ticketId: ticket.id, state: "resetting", phase: "planning", mergeAttempts: 0 });
		await expect(f.tickets.updateInProject(owner, ticket.id, projectId, input)).rejects.toThrow("ticket-conflict");
	} finally {
		await f.db.close();
		await files.rm(root, { recursive: true, force: true });
	}
}, 15000);

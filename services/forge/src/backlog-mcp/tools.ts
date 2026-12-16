import {
	createTicketSchema,
	epicIdSchema,
	ticketIdSchema,
	ticketPrioritySchema,
	type Epic,
	type Ticket,
} from "@forge/contracts/tickets";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { Actor } from "../auth/types.ts";
import type { IEpicService } from "../epics/epic-service.ts";
import { EpicError } from "../epics/errors.ts";
import { TicketError } from "../tickets/errors.ts";
import type { ITicketService } from "../tickets/ticket-service.ts";

export type BacklogServices = {
	actor: Actor;
	tickets: Pick<ITicketService, "create" | "updateInProject" | "setPriority">;
	epics: Pick<IEpicService, "create" | "updateInProject">;
};

function saved({ id, projectId, title, description }: Epic) {
	return { id, projectId, title, description };
}

function savedTicket(ticket: Ticket) {
	return { ...saved(ticket), status: ticket.status, priority: ticket.priority, epicId: ticket.epicId ?? null };
}

function tool<Input extends z.ZodType>(
	description: string,
	schema: Input,
	write: (input: z.output<Input>) => Promise<Record<string, unknown>>,
	conflictMessage = "Only active Backlog tickets can be edited.",
) {
	return {
		description,
		inputSchema: z.toJSONSchema(schema, { io: "input" }),
		async call(input: unknown) {
			const parsed = schema.safeParse(input ?? {});
			if (!parsed.success) return failure("invalid-request", "Invalid backlog tool arguments.");
			try {
				const result = await write(parsed.data);
				return {
					content: [{ type: "text" as const, text: JSON.stringify(result) }],
					structuredContent: result,
				};
			} catch (error) {
				if (error instanceof TicketError || error instanceof EpicError) {
					switch (error.code) {
						case "ticket-not-found":
						case "epic-not-found":
							return failure("not-found", "No item with that key in this project.");
						case "ticket-conflict":
							return failure("ticket-conflict", conflictMessage);
						case "invalid-request":
							return failure("invalid-request", "Invalid backlog fields or epic assignment.");
					}
				}
				return failure("unavailable", "The backlog write could not be confirmed.");
			}
		},
	};
}

function failure(code: string, message: string) {
	return {
		isError: true,
		content: [{ type: "text" as const, text: message }],
		structuredContent: { code, message },
	};
}

export function backlogServer({ actor, tickets, epics }: BacklogServices, projectId: string): Server {
	const { title, description: defaultDescription } = createTicketSchema.shape;
	const description = defaultDescription.unwrap();
	const edit = z.strictObject({ title, description });
	const create = edit.extend({ description: description.optional() });
	const catalog = {
		create_ticket: tool(
			"Create a ticket in the current project's Backlog.",
			create.extend({ epicId: epicIdSchema.optional(), priority: ticketPrioritySchema.optional() }),
			async (input) =>
				savedTicket(await tickets.create(actor, { ...input, projectId, description: input.description ?? "" })),
		),
		update_ticket: tool(
			"Replace a Backlog ticket's title and description by TASK key. Omit epicId to keep membership or use null to clear it.",
			edit.extend({ ticketId: ticketIdSchema, epicId: epicIdSchema.nullable().optional() }),
			async ({ ticketId, ...input }) =>
				savedTicket(await tickets.updateInProject(actor, ticketId, projectId, input)),
		),
		set_ticket_priority: tool(
			"Set a ticket's priority (P0 critical, P1 major, P2 high, P3 standard, P4 low) by TASK key. Only active Backlog, Ready, and In progress tickets are eligible; priority edits preserve status and position.",
			z.strictObject({ ticketId: ticketIdSchema, priority: ticketPrioritySchema }),
			async ({ ticketId, priority }) =>
				savedTicket(await tickets.setPriority(actor, ticketId, priority, projectId)),
			"Only active Backlog, Ready, and In progress tickets have an editable priority.",
		),
		create_epic: tool("Create an epic in the current project.", create, async (input) =>
			saved(await epics.create(actor, { ...input, projectId })),
		),
		update_epic: tool(
			"Replace an epic's title and description by EPIC key.",
			edit.extend({ epicId: epicIdSchema }),
			async ({ epicId, ...input }) => saved(await epics.updateInProject(actor, epicId, projectId, input)),
		),
	};
	const server = new Server({ name: "forge_backlog", version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: Object.entries(catalog).map(([name, { description, inputSchema }]) => ({
			name,
			description,
			inputSchema: { ...inputSchema, type: "object" as const },
		})),
	}));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
		const name = params.name as keyof typeof catalog;
		if (!Object.hasOwn(catalog, name)) return failure("unknown-tool", "Unknown backlog tool.");
		return catalog[name].call(params.arguments);
	});
	return server;
}

import { agentOptionsSchema } from "@forge/contracts/agents";
import { ticketExecutionSettingsSchema } from "@forge/contracts/tickets";
import {
	createTicketSchema,
	updateTicketSchema,
	ticketMessageSchema,
	approveTicketPlanSchema,
	moveTicketSchema,
	updateTicketParentSchema,
	ticketSchema,
	ticketsSchema,
	archivedPageQuerySchema,
	archivedTicketPageSchema,
	ticketWorkflowSchema,
	ticketHistoryQuerySchema,
	ticketHistorySchema,
	ticketCheckpointSchema,
	ticketManualMergeSchema,
	ticketUtilityRequestSchema,
	ticketAgentMetricsSchema,
	ticketDiffSchema,
	ticketPrioritySchema,
	ticketQuotaReassignSchema,
	ticketChatThreadsSchema,
} from "@forge/contracts/tickets";
import { ticketNotificationsSchema } from "@forge/contracts/tickets";
import Router from "@koa/router";
import { z } from "zod";

import type { Actor } from "../auth/types.ts";
import type { IHttpRouter } from "../http/http-application.ts";
import { TicketError } from "./errors.ts";
import type { NotificationService } from "./notification-service.ts";
import type { TicketDiffService } from "./ticket-diff-service.ts";
import type { ITicketHistoryService } from "./ticket-history-service.ts";
import type { ITicketService } from "./ticket-service.ts";
import type { ITicketWorkflowService } from "./ticket-workflow-service.ts";

export class TicketRouter implements IHttpRouter {
	constructor(
		private readonly service: ITicketService,
		private readonly workflow: ITicketWorkflowService,
		private readonly history: ITicketHistoryService,
		private readonly notifications?: NotificationService,
		private readonly diff?: TicketDiffService,
	) {}
	create(): Router<{ actor: Actor }> {
		const router = new Router<{ actor: Actor }>();
		// Static route stays ahead of the parameterized :id route.
		router.get("/api/tickets/archived", async (ctx) => {
			const query = archivedPageQuerySchema.safeParse(ctx.query);
			if (!query.success) throw new TicketError("invalid-request");
			ctx.body = archivedTicketPageSchema.parse(
				await this.service.listArchived(ctx.state.actor, query.data.projectId, query.data.after),
			);
		});
		router.get("/api/tickets/:id/diff", async (ctx) => {
			ctx.set("Cache-Control", "no-store");
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			if (!this.diff) throw new TicketError("ticket-unavailable");
			ctx.body = ticketDiffSchema.parse(await this.diff.read(ctx.state.actor, ticket));
		});
		router.get("/api/tickets/agent-metrics", async (ctx) => {
			ctx.set("Cache-Control", "no-store");
			ctx.body = ticketAgentMetricsSchema.parse(await this.workflow.agentMetrics(ctx.state.actor));
		});
		router.get("/api/tickets/notifications", async (ctx) => {
			if (!this.notifications) throw new TicketError("ticket-unavailable");
			ctx.body = ticketNotificationsSchema.parse(await this.notifications.list(ctx.state.actor));
		});
		router.post("/api/tickets/notifications/:id/archive", async (ctx) => {
			if (!this.notifications) throw new TicketError("ticket-unavailable");
			const id = ctx.params["id"]!;
			await this.notifications.archive(ctx.state.actor, id);
			ctx.status = 204;
		});
		router.get("/api/tickets/:id/history", async (ctx) => {
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			const query = ticketHistoryQuerySchema.safeParse(ctx.query);
			if (!query.success) throw new TicketError("invalid-request");
			ctx.set("Cache-Control", "no-store");
			ctx.body = ticketHistorySchema.parse(await this.history.read(ticket.id, query.data.after));
		});
		router.post("/api/tickets/:id/clear-plan", async (ctx) => {
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			ctx.body = ticketWorkflowSchema.parse(await this.workflow.clearPlan(ctx.state.actor, ticket));
		});
		router.get("/api/tickets/:id/model-options", async (ctx) => {
			await this.service.get(ctx.state.actor, ctx.params["id"]!);
			const phase = ctx.query["phase"];
			if (phase !== undefined && phase !== "planning" && phase !== "implementation")
				throw new TicketError("invalid-request");
			ctx.body = agentOptionsSchema.parse(await this.workflow.options(ctx.state.actor, ctx.params["id"]!, phase));
		});
		router.patch("/api/tickets/:id/settings", async (ctx) => {
			const settings = ticketExecutionSettingsSchema.safeParse(ctx.request.body);
			if (!settings.success) throw new TicketError("invalid-request");
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			await this.workflow.settings(ctx.state.actor, ticket, settings.data);
			ctx.body = ticketSchema.parse(await this.service.get(ctx.state.actor, ticket.id));
		});
		router.get("/api/tickets/:id/workflow", async (ctx) => {
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			ctx.body = ticketWorkflowSchema.parse(await this.workflow.get(ctx.state.actor, ticket.id));
		});
		router.get("/api/tickets/:id/chat-threads", async (ctx) => {
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			ctx.body = ticketChatThreadsSchema.parse(
				await this.workflow.chatThreads(ctx.state.actor, ticket, ctx.query["preview"] === "true"),
			);
		});
		router.post("/api/tickets/:id/messages", async (ctx) => {
			const input = ticketMessageSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			ctx.body = ticketWorkflowSchema.parse(
				await this.workflow.message(
					ctx.state.actor,
					ticket,
					input.data.text,
					input.data.expectedTurnId,
					input.data.revision,
					input.data.expectedThreadId,
				),
			);
		});
		router.post("/api/tickets/:id/approve", async (ctx) => {
			const input = approveTicketPlanSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			ctx.body = ticketWorkflowSchema.parse(
				await this.workflow.approve(ctx.state.actor, ticket, input.data.revision),
			);
		});
		router.post("/api/tickets/:id/merge", async (ctx) => {
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			ctx.body = ticketWorkflowSchema.parse(await this.workflow.queueMerge(ctx.state.actor, ticket));
		});
		router.post("/api/tickets/:id/reassign-quota", async (ctx) => {
			const input = ticketQuotaReassignSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			ctx.body = ticketWorkflowSchema.parse(
				await this.workflow.reassignQuota(ctx.state.actor, ticket.id, input.data),
			);
		});
		router.post("/api/tickets/:id/commit-checkpoint", async (ctx) => {
			if (!ticketUtilityRequestSchema.safeParse(ctx.request.body).success)
				throw new TicketError("invalid-request");
			ctx.body = ticketCheckpointSchema.parse(
				await this.workflow.commitCheckpoint(ctx.state.actor, ctx.params["id"]!),
			);
		});
		router.post("/api/tickets/:id/merge-into-main", async (ctx) => {
			if (!ticketUtilityRequestSchema.safeParse(ctx.request.body).success)
				throw new TicketError("invalid-request");
			ctx.body = ticketManualMergeSchema.parse(
				await this.workflow.mergeIntoMain(ctx.state.actor, ctx.params["id"]!),
			);
		});
		router.post("/api/tickets/:id/reconcile", async (ctx) => {
			const ticket = await this.service.get(ctx.state.actor, ctx.params["id"]!);
			await this.workflow.recover(ctx.state.actor, ticket.id);
			ctx.body = ticketWorkflowSchema.parse(await this.workflow.get(ctx.state.actor, ticket.id));
		});
		router.get("/api/tickets", async (ctx) => {
			const includeArchived = ctx.query["includeArchived"];
			if (includeArchived !== undefined && includeArchived !== "true" && includeArchived !== "false")
				throw new TicketError("invalid-request");
			ctx.body = ticketsSchema.parse(await this.service.list(ctx.state.actor, includeArchived === "true"));
		});
		router.post("/api/tickets", async (ctx) => {
			const input = createTicketSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			ctx.body = ticketSchema.parse(await this.service.create(ctx.state.actor, input.data));
			ctx.status = 201;
		});
		router.get("/api/tickets/:id", async (ctx) => {
			ctx.body = ticketSchema.parse(await this.service.get(ctx.state.actor, ctx.params["id"]!));
		});
		router.patch("/api/tickets/:id", async (ctx) => {
			const input = updateTicketSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			ctx.body = ticketSchema.parse(await this.service.update(ctx.state.actor, ctx.params["id"]!, input.data));
		});
		router.patch("/api/tickets/:id/parent", async (ctx) => {
			const input = updateTicketParentSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			ctx.body = ticketSchema.parse(await this.service.setParent(ctx.state.actor, ctx.params["id"]!, input.data));
		});
		router.patch("/api/tickets/:id/priority", async (ctx) => {
			const input = z.strictObject({ priority: ticketPrioritySchema }).safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			ctx.body = ticketSchema.parse(
				await this.service.setPriority(ctx.state.actor, ctx.params["id"]!, input.data.priority),
			);
		});
		router.post("/api/tickets/:id/archive", async (ctx) => {
			ctx.body = ticketSchema.parse(await this.service.archive(ctx.state.actor, ctx.params["id"]!));
		});
		router.post("/api/tickets/:id/move", async (ctx) => {
			const input = moveTicketSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			ctx.body = ticketSchema.parse(await this.service.move(ctx.state.actor, ctx.params["id"]!, input.data));
		});
		return router;
	}
}

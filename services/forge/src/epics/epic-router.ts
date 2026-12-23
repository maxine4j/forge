import {
	createEpicSchema,
	editEpicSchema,
	epicDetailSchema,
	epicsSchema,
	archivedPageQuerySchema,
	archivedEpicPageSchema,
} from "@forge/contracts/tickets";
import Router from "@koa/router";

import type { Actor } from "../auth/types.ts";
import type { IHttpRouter } from "../http/http-application.ts";
import type { IEpicService } from "./epic-service.ts";
import { EpicError } from "./errors.ts";

export class EpicRouter implements IHttpRouter {
	constructor(private readonly service: IEpicService) {}
	create(): Router<{ actor: Actor }> {
		const router = new Router<{ actor: Actor }>();
		// Static route stays ahead of the parameterized :id route.
		router.get("/api/epics/archived", async (ctx) => {
			const query = archivedPageQuerySchema.safeParse(ctx.query);
			if (!query.success) throw new EpicError("invalid-request");
			ctx.body = archivedEpicPageSchema.parse(
				await this.service.listArchived(ctx.state.actor, query.data.projectId, query.data.after),
			);
		});
		router.get("/api/epics", async (ctx) => {
			const includeArchived = ctx.query["includeArchived"];
			if (includeArchived !== undefined && includeArchived !== "true" && includeArchived !== "false")
				throw new EpicError("invalid-request");
			ctx.body = epicsSchema.parse(await this.service.list(ctx.state.actor, includeArchived === "true"));
		});
		router.get("/api/epics/:id", async (ctx) => {
			ctx.body = epicDetailSchema.parse(await this.service.get(ctx.state.actor, ctx.params["id"]!));
		});
		router.post("/api/epics", async (ctx) => {
			const input = createEpicSchema.safeParse(ctx.request.body);
			if (!input.success) throw new EpicError("invalid-request");
			ctx.body = epicDetailSchema.parse(await this.service.create(ctx.state.actor, input.data));
			ctx.status = 201;
		});
		router.patch("/api/epics/:id", async (ctx) => {
			const input = editEpicSchema.safeParse(ctx.request.body);
			if (!input.success) throw new EpicError("invalid-request");
			ctx.body = epicDetailSchema.parse(
				await this.service.update(ctx.state.actor, ctx.params["id"]!, input.data),
			);
		});
		router.post("/api/epics/:id/archive", async (ctx) => {
			ctx.body = epicDetailSchema.parse(await this.service.archive(ctx.state.actor, ctx.params["id"]!));
		});
		return router;
	}
}

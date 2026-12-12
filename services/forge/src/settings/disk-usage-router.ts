import { dockerOperationSchema } from "@forge/contracts/docker";
import { diskCleanupResultSchema, diskUsageSchema } from "@forge/contracts/settings";
import Router from "@koa/router";
import { z } from "zod";

import type { Actor } from "../auth/types.ts";
import type { IDockerService } from "../docker/docker-service.ts";
import type { IHttpRouter } from "../http/http-application.ts";
import { DiskUsageError, type IDiskUsageService } from "./disk-usage-service.ts";

export class DiskUsageRouter implements IHttpRouter {
	constructor(
		private readonly service: IDiskUsageService,
		private readonly docker: IDockerService,
	) {}
	create(): Router<{ actor: Actor }> {
		const router = new Router<{ actor: Actor }>({ prefix: "/api/settings/disk-usage" });
		router.get("/", async (ctx) => {
			ctx.body = diskUsageSchema.parse({
				...(await this.service.read(ctx.state.actor)),
				dockerResetSupported: this.docker.resetSupported(),
			});
		});
		router.post("/cleanup", async (ctx) => {
			ctx.body = diskCleanupResultSchema.parse(await this.service.cleanup(ctx.state.actor, ctx.request.body));
		});
		router.post("/docker-prune", (ctx) => {
			const input = z.strictObject({ target: z.enum(["prune", "prune-volumes"]) }).safeParse(ctx.request.body);
			if (!input.success) throw new DiskUsageError("invalid-request");
			ctx.body = dockerOperationSchema.parse(this.docker.cleanup(ctx.state.actor, input.data.target));
			ctx.status = 202;
		});
		router.post("/docker-reset", (ctx) => {
			if (!z.strictObject({}).safeParse(ctx.request.body).success) throw new DiskUsageError("invalid-request");
			ctx.body = dockerOperationSchema.parse(this.docker.reset(ctx.state.actor));
			ctx.status = 202;
		});
		return router;
	}
}

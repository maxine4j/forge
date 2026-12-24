import { agentOptionsSchema } from "@forge/contracts/agents";
import { aboutSettingsSchema, type AboutSettings } from "@forge/contracts/settings";
import Router from "@koa/router";

import type { Actor } from "../auth/types.ts";
import type { IHttpRouter } from "../http/http-application.ts";
import type { ISettingsService } from "./settings-service.ts";

export class SettingsRouter implements IHttpRouter {
	constructor(
		private readonly service: ISettingsService,
		private readonly about: () => Promise<AboutSettings>,
	) {}

	create(): Router<{ actor: Actor }> {
		const router = new Router<{ actor: Actor }>();
		router.get("/api/settings", (ctx) => {
			ctx.body = this.service.get(ctx.state.actor);
		});
		router.get("/api/settings/about", async (ctx) => {
			ctx.set("Cache-Control", "no-store");
			ctx.body = aboutSettingsSchema.parse(await this.about());
		});
		router.get("/api/settings/model-options", async (ctx) => {
			ctx.body = agentOptionsSchema.parse(await this.service.modelOptions(ctx.state.actor));
		});
		router.put("/api/settings", async (ctx) => {
			ctx.body = await this.service.save(ctx.state.actor, ctx.request.body);
		});
		return router;
	}
}

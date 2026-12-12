import {
	pushConfigResponseSchema,
	pushStatusInputSchema,
	pushStatusResponseSchema,
	pushSubscriptionInputSchema,
	type PushConfigResponse,
	type PushStatusResponse,
} from "@forge/contracts/push";
import { bodyParser } from "@koa/bodyparser";
import Router from "@koa/router";

import type { Actor } from "../auth/types.ts";
import type { IHttpRouter } from "../http/http-application.ts";
import { TicketError } from "../tickets/errors.ts";
import { PushValidationError, type IPushStore } from "./push-store.ts";

export class PushRouter implements IHttpRouter {
	// The application parser skips DELETE; the removal contract needs its JSON body.
	private readonly deleteBody = bodyParser({ enableTypes: ["json"], jsonLimit: "16kb", parsedMethods: ["DELETE"] });

	constructor(
		private readonly store: IPushStore,
		private readonly origin: string,
	) {}

	create(): Router<{ actor: Actor }> {
		const router = new Router<{ actor: Actor }>();
		router.get("/api/notifications/push/config", async (ctx) => {
			const response: PushConfigResponse = {
				publicKey:
					URL.parse(this.origin)?.protocol === "https:" ? (await this.store.keyPair()).publicKey : null,
			};
			ctx.body = pushConfigResponseSchema.parse(response);
		});
		router.post("/api/notifications/push/status", async (ctx) => {
			const input = pushStatusInputSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			const response: PushStatusResponse = {
				enabled: await this.guard(() => this.store.enabled(ctx.state.actor.username, input.data.endpoint)),
			};
			ctx.body = pushStatusResponseSchema.parse(response);
		});
		router.put("/api/notifications/push/subscription", async (ctx) => {
			const input = pushSubscriptionInputSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			await this.guard(() => this.store.subscribe(ctx.state.actor.username, input.data));
			ctx.status = 204;
		});
		router.delete("/api/notifications/push/subscription", this.deleteBody, async (ctx) => {
			const input = pushStatusInputSchema.safeParse(ctx.request.body);
			if (!input.success) throw new TicketError("invalid-request");
			await this.guard(() => this.store.remove(ctx.state.actor.username, input.data.endpoint));
			ctx.status = 204;
		});
		return router;
	}

	private async guard<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (error) {
			if (error instanceof PushValidationError) throw new TicketError("invalid-request");
			throw error;
		}
	}
}

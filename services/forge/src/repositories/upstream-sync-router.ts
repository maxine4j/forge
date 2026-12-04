import {
	upstreamRecoveryStartSchema,
	upstreamRecoveryStatusSchema,
	upstreamSyncResultSchema,
	upstreamSyncStatusSchema,
} from "@forge/contracts";
import Router from "@koa/router";
import { z } from "zod";

import type { Actor } from "../auth/types.ts";
import type { IHttpRouter } from "../http/http-application.ts";
import { InvalidProjectError } from "../projects/errors.ts";
import type { IUpstreamSyncService } from "./upstream-sync-service.ts";

const syncBody = z.strictObject({ force: z.literal(true).optional() }).optional();
const errors = {
	unconfigured: { status: 404, error: "upstream-sync-unconfigured" },
	unavailable: { status: 503, error: "upstream-sync-unavailable" },
	busy: { status: 409, error: "upstream-sync-busy" },
	conflict: { status: 409, error: "upstream-sync-conflict" },
	changed: { status: 409, error: "upstream-sync-changed" },
	"push-failed": { status: 502, error: "upstream-sync-push-failed" },
};

export class UpstreamSyncRouter implements IHttpRouter {
	constructor(private readonly sync: IUpstreamSyncService) {}
	create(): Router<{ actor: Actor }> {
		const router = new Router<{ actor: Actor }>({ prefix: "/api/projects/:id/repository/upstream-sync" });
		router.get("/", async (ctx) => {
			ctx.body = upstreamSyncStatusSchema.parse(await this.sync.status(ctx.state.actor, ctx.params["id"]!));
		});
		router.get("/recovery", async (ctx) => {
			const status = upstreamRecoveryStatusSchema.parse(
				await this.sync.recoveryStatus(ctx.state.actor, ctx.params["id"]!),
			);
			ctx.body = status ?? "null";
			if (status === null) ctx.type = "application/json";
		});
		router.post("/recovery", async (ctx) => {
			const input = upstreamRecoveryStartSchema.safeParse(ctx.request.body);
			if (!input.success) throw new InvalidProjectError();
			const result = await this.sync.startRecovery(
				ctx.state.actor,
				ctx.params["id"]!,
				input.data.recoveryId,
				input.data.agentId,
			);
			if (typeof result === "string") {
				ctx.status = result === "agent-unavailable" ? 400 : 409;
				ctx.body = { error: `upstream-recovery-${result}` };
			} else {
				ctx.body = upstreamRecoveryStatusSchema.parse(result);
			}
		});
		router.post("/", async (ctx) => {
			const body = syncBody.safeParse(ctx.request.body);
			if (!body.success) throw new InvalidProjectError();
			const result = await this.sync.sync(ctx.state.actor, ctx.params["id"]!, body.data?.force);
			if (result.outcome === "synced") {
				ctx.body = upstreamSyncResultSchema.parse({ head: result.head, branch: result.branch });
				return;
			}
			const { status, error } = errors[result.outcome];
			ctx.status = status;
			ctx.body = {
				...(result.outcome === "conflict" && result.recoveryId && { recoveryId: result.recoveryId }),
				error:
					result.outcome === "push-failed" && result.localUpdated
						? "upstream-sync-push-failed-local-updated"
						: error,
			};
		});
		return router;
	}
}

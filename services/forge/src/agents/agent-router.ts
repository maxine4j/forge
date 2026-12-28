import { PassThrough } from "node:stream";

import type { ISleep } from "@forge/backend-infrastructure/sleep";
import {
	agentReplySchema,
	agentResumeSchema,
	agentViewSchema,
	agentOptionsSchema,
	agentFilesSchema,
	agentFollowUpSchema,
	agentUpdatesSchema,
	createProjectChatSchema,
	projectChatSummariesSchema,
	projectChatCapacitySchema,
	projectChatRecoverySchema,
	agentChatViewPresenceSchema,
	agentPreviewCaptureSchema,
	agentPreviewClickSchema,
} from "@forge/contracts/agents";
import Router from "@koa/router";
import { z } from "zod";

import type { Actor } from "../auth/types.ts";
import { previewStreamContentType, type PreviewFrameStreams } from "../web-preview/frame-stream.ts";
import { type IAgentService, StandaloneCapacityError, StandaloneRecoveryError } from "./agent-service.ts";
import { AgentError } from "./errors.ts";

const previewViewer = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>Web preview</title>
<style>
html, body { margin: 0; width: 100%; height: 100%; background: #111; }
img { display: block; width: 100%; height: 100%; object-fit: contain; }
</style>
<img src="frames" alt="Live web preview" draggable="false">
</html>`;

export class AgentRouter {
	private readonly streams = new Map<PassThrough, () => void>();
	private closed = false;
	constructor(
		private readonly service: IAgentService,
		private readonly sleep: ISleep,
		private readonly previews?: Pick<PreviewFrameStreams, "subscribe" | "capture" | "click">,
	) {}
	create(): Router<{ actor: Actor }> {
		const router = new Router<{ actor: Actor }>();
		router.use(async (ctx, next) => {
			try {
				await next();
			} catch (error) {
				if (!(error instanceof AgentError)) throw error;
				if (error instanceof StandaloneCapacityError) {
					ctx.status = 409;
					ctx.body = projectChatCapacitySchema.parse({
						error: "provider-capacity",
						providerId: error.providerId,
						blockingTicket: error.blockingTicket,
					});
					return;
				}
				if (error instanceof StandaloneRecoveryError) {
					ctx.status = 503;
					ctx.body = projectChatRecoverySchema.parse({ error: error.code, chatId: error.chatId });
					return;
				}
				ctx.status =
					error.code === "invalid-request" || error.code === "unsupported-settings"
						? 400
						: error.code === "agent-not-found"
							? 404
							: error.code === "agent-conflict"
								? 409
								: 503;
				ctx.body = { error: error.code };
			}
		});
		router.get("/api/projects/:projectId/chats", async (ctx) => {
			ctx.body = projectChatSummariesSchema.parse(
				await this.service.list(ctx.state.actor, ctx.params["projectId"]!, ctx.query["archived"] === "true"),
			);
		});
		router.post("/api/projects/:projectId/chats", async (ctx) => {
			const input = createProjectChatSchema.safeParse(ctx.request.body);
			if (!input.success) throw new AgentError("invalid-request");
			ctx.body = agentViewSchema.parse(
				await this.service.create(ctx.state.actor, ctx.params["projectId"]!, input.data),
			);
			ctx.status = 201;
		});
		router.post("/api/projects/:projectId/chats/:id/archive", async (ctx) => {
			if (!z.uuid().safeParse(ctx.params["id"]).success) throw new AgentError("invalid-request");
			await this.service.archive(ctx.state.actor, ctx.params["projectId"]!, ctx.params["id"]!);
			ctx.body = { archived: true };
		});
		router.param("id", (id, _ctx, next) => {
			if (!z.uuid().safeParse(id).success) throw new AgentError("invalid-request");
			return next();
		});
		router.put("/api/agents/:id/view-presence", async (ctx) => {
			const input = agentChatViewPresenceSchema.safeParse(ctx.request.body);
			if (!input.success) throw new AgentError("invalid-request");
			await this.service.viewPresence(ctx.state.actor, ctx.params["id"]!, input.data);
			ctx.status = 204;
		});
		router.post("/api/agents/:id/messages", async (ctx) => {
			const input = agentFollowUpSchema.safeParse(ctx.request.body);
			if (!input.success) throw new AgentError("invalid-request");
			const { text, previewFeedback, ...settings } = input.data;
			ctx.body = agentViewSchema.parse(
				await this.service.send(ctx.state.actor, ctx.params["id"]!, text, settings, previewFeedback),
			);
		});
		router.get("/api/agents/:id", async (ctx) => {
			ctx.body = agentViewSchema.parse(await this.service.get(ctx.state.actor, ctx.params["id"]!));
		});
		router.get("/api/agents/:id/updates", async (ctx) => {
			const cursor = ctx.query["cursor"];
			if (cursor !== undefined && typeof cursor !== "string") throw new AgentError("invalid-request");
			ctx.body = agentUpdatesSchema.parse(await this.service.updates(ctx.state.actor, ctx.params["id"]!, cursor));
		});
		router.param("revision", (value, ctx, next) => {
			const revision = Number(value);
			if (!Number.isSafeInteger(revision) || revision < 1 || String(revision) !== value || ctx.path.endsWith("/"))
				throw new AgentError("agent-not-found");
			return next();
		});
		const previewPath = "/api/agents/:id/preview/:revision";
		router.get(`${previewPath}/view`, async (ctx) => {
			await this.service.assertPreview(ctx.state.actor, ctx.params["id"]!, Number(ctx.params["revision"]));
			if (this.closed) throw new AgentError("agent-unavailable");
			ctx.type = "html";
			ctx.set(
				"Content-Security-Policy",
				"default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'self'; form-action 'none'; sandbox allow-same-origin",
			);
			ctx.body = previewViewer;
		});
		router.get(`${previewPath}/frames`, async (ctx) => {
			const id = ctx.params["id"]!;
			const revision = Number(ctx.params["revision"]);
			await this.service.assertPreview(ctx.state.actor, id, revision);
			if (this.closed) throw new AgentError("agent-unavailable");
			if (ctx.res.destroyed) return;
			if (ctx.method === "HEAD") {
				ctx.status = 200;
			} else {
				const stream = this.previews?.subscribe(id, revision);
				if (!stream) throw new AgentError("agent-not-found");
				// Koa destroys its body stream when the response closes.
				ctx.body = stream;
			}
			ctx.type = previewStreamContentType;
			ctx.set("Cache-Control", "no-store");
			ctx.set("X-Accel-Buffering", "no");
		});
		router.get(`${previewPath}/capture`, async (ctx) => {
			const id = ctx.params["id"]!;
			const revision = Number(ctx.params["revision"]);
			await this.service.assertPreview(ctx.state.actor, id, revision);
			if (this.closed) throw new AgentError("agent-unavailable");
			const capture = await this.previews?.capture(id, revision);
			if (!capture) throw new AgentError("agent-not-found");
			ctx.set("Cache-Control", "no-store");
			ctx.body = agentPreviewCaptureSchema.parse(capture);
		});
		router.post(`${previewPath}/click`, async (ctx) => {
			const id = ctx.params["id"]!;
			const revision = Number(ctx.params["revision"]);
			await this.service.assertPreview(ctx.state.actor, id, revision);
			if (this.closed) throw new AgentError("agent-unavailable");
			const input = agentPreviewClickSchema.safeParse(ctx.request.body);
			if (!input.success) throw new AgentError("invalid-request");
			if (!(await this.previews?.click(id, revision, input.data))) throw new AgentError("agent-conflict");
			ctx.status = 204;
		});
		router.get("/api/agents/:id/options", async (ctx) => {
			ctx.body = agentOptionsSchema.parse(await this.service.options(ctx.state.actor, ctx.params["id"]!));
		});
		router.get("/api/agents/:id/files", async (ctx) => {
			const query = z
				.string()
				.max(500)
				.safeParse(ctx.query["query"] ?? "");
			if (!query.success) throw new AgentError("invalid-request");
			ctx.body = agentFilesSchema.parse(await this.service.files(ctx.state.actor, ctx.params["id"]!, query.data));
		});
		router.post("/api/agents/:id/replies", async (ctx) => {
			const input = agentReplySchema.safeParse(ctx.request.body);
			if (!input.success) throw new AgentError("invalid-request");
			ctx.body = agentViewSchema.parse(await this.service.reply(ctx.state.actor, ctx.params["id"]!, input.data));
		});
		router.post("/api/agents/:id/resume", async (ctx) => {
			const input = agentResumeSchema.safeParse(ctx.request.body ?? {});
			if (!input.success) throw new AgentError("invalid-request");
			ctx.body = agentViewSchema.parse(await this.service.resume(ctx.state.actor, ctx.params["id"]!, input.data));
		});
		router.post("/api/agents/:id/interrupt", async (ctx) => {
			ctx.body = agentViewSchema.parse(await this.service.interrupt(ctx.state.actor, ctx.params["id"]!));
		});
		router.get("/api/agents/:id/events", async (ctx) => {
			if (this.closed) throw new AgentError("agent-unavailable");
			const stream = new PassThrough();
			const lifetime = new AbortController();
			const send = (message: string) => {
				if (stream.writableLength > 65536) stream.destroy();
				else if (!stream.destroyed) stream.write(message);
			};
			const detach = await this.service.subscribe(ctx.state.actor, ctx.params["id"]!, () =>
				send("data: changed\n\n"),
			);
			const cleanup = () => {
				if (!this.streams.delete(stream)) return;
				lifetime.abort();
				detach();
				stream.destroy();
			};
			this.streams.set(stream, cleanup);
			ctx.res.once("close", cleanup);
			stream.once("close", cleanup);
			if (this.closed || ctx.res.destroyed) {
				cleanup();
				return;
			}
			ctx.type = "text/event-stream";
			ctx.set("x-accel-buffering", "no");
			ctx.body = stream;
			send("data: changed\n\n");
			void (async () => {
				try {
					while (!lifetime.signal.aborted) {
						await this.sleep(15000, lifetime.signal);
						send(": heartbeat\n\n");
					}
				} catch {
					cleanup();
				}
			})();
		});
		return router;
	}
	async close(): Promise<void> {
		this.closed = true;
		for (const cleanup of this.streams.values()) cleanup();
	}
}

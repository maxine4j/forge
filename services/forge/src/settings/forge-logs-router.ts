import type { IProcessLogs, ProcessLogLine } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import Router from "@koa/router";

import { AccessDeniedError, type IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import type { IHttpRouter } from "../http/http-application.ts";
import { ForgeLogSanitizer } from "./forge-log-sanitizer.ts";

const maximumPendingBytes = 128 * 1024;

export class ForgeLogsRouter implements IHttpRouter {
	private readonly viewers = new Map<(frame: string) => void, () => void>();
	private unsubscribe: (() => void) | undefined;
	private closed = false;

	constructor(
		private readonly access: IAccessService,
		private readonly origin: string,
		private readonly source: IProcessLogs,
		private readonly sleep: ISleep,
	) {}

	create(): Router<{ actor: Actor }> {
		const router = new Router<{ actor: Actor }>();
		router.get("/api/settings/logs/events", (ctx) => {
			this.access.assertOwner(ctx.state.actor);
			const origin = ctx.headers.origin;
			const site = ctx.get("sec-fetch-site").trim().toLowerCase();
			if ((origin !== undefined && origin !== this.origin) || (site && !["same-origin", "none"].includes(site)))
				throw new AccessDeniedError();
			if (ctx.method !== "GET") {
				ctx.status = 405;
				ctx.set("Allow", "GET");
				return;
			}
			if (this.closed) {
				ctx.status = 503;
				return;
			}

			// Write directly to the response so writableLength includes socket backpressure.
			const response = ctx.res;
			const lifetime = new AbortController();
			const cleanup = () => {
				if (!this.viewers.delete(send)) return;
				lifetime.abort();
				response.off("close", cleanup);
				response.off("error", cleanup);
				if (!this.viewers.size) {
					this.unsubscribe?.();
					this.unsubscribe = undefined;
				}
				response.destroy();
			};
			const send = (frame: string) => {
				const size = Buffer.byteLength(frame);
				// Include the hex chunk length and both CRLF delimiters.
				const pending = response.writableLength + size + size.toString(16).length + 4;
				if (response.destroyed || pending > maximumPendingBytes) {
					cleanup();
					return;
				}
				response.write(frame);
			};

			ctx.status = 200;
			ctx.type = "text/event-stream";
			ctx.set("Cache-Control", "no-store");
			ctx.set("X-Accel-Buffering", "no");
			ctx.respond = false;
			this.viewers.set(send, cleanup);
			response.once("close", cleanup);
			response.once("error", cleanup);
			this.unsubscribe ??= this.subscribe();
			response.flushHeaders();
			send(": connected\n\n");
			void (async () => {
				try {
					while (!lifetime.signal.aborted) {
						await this.sleep(15_000, lifetime.signal);
						if (!lifetime.signal.aborted) send(": heartbeat\n\n");
					}
				} catch {
					cleanup();
				}
			})();
		});
		return router;
	}

	private subscribe(): () => void {
		const sanitizer = new ForgeLogSanitizer();
		return this.source.subscribe((entry: ProcessLogLine) => {
			const frame =
				"event: log\ndata: "
				+ JSON.stringify({ source: entry.source, line: sanitizer.sanitize(entry) })
				+ "\n\n";
			for (const send of this.viewers.keys()) send(frame);
		});
	}

	close(): void {
		this.closed = true;
		for (const cleanup of this.viewers.values()) cleanup();
	}
}

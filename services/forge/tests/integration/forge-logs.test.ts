import { once } from "node:events";
import { createServer, get, type IncomingHttpHeaders, type IncomingMessage, type OutgoingHttpHeaders } from "node:http";

import type { ProcessLogLine } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import Router from "@koa/router";
import { expect, test, vi } from "vitest";

import { AccessService } from "../../src/auth/access-service.ts";
import type { Actor } from "../../src/auth/types.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { Lifecycle } from "../../src/http/lifecycle.ts";
import { ForgeLogsRouter } from "../../src/settings/forge-logs-router.ts";

const origin = "https://forge.test";

async function fixture() {
	const listeners = new Set<(entry: ProcessLogLine) => void>();
	const heartbeats = new Map<AbortSignal, () => void>();
	const sleep: ISleep = (delay, signal) => {
		expect(delay).toBe(15_000);
		if (!signal) throw new Error("Missing heartbeat signal");
		return new Promise<void>((resolve, reject) => {
			const abort = () => {
				heartbeats.delete(signal);
				reject(signal.reason);
			};
			signal.addEventListener("abort", abort, { once: true });
			heartbeats.set(signal, () => {
				signal.removeEventListener("abort", abort);
				heartbeats.delete(signal);
				resolve();
			});
		});
	};
	const access = new AccessService({ owner: "owner", origin });
	const assertOwner = vi.spyOn(access, "assertOwner");
	const logs = new ForgeLogsRouter(
		access,
		origin,
		{
			subscribe(listener) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
		},
		sleep,
	);
	const app = new HttpApplication({ create: () => new Router<{ actor: Actor }>() }, access).create([logs]);
	const server = createServer(app.callback());
	const lifecycle = new Lifecycle();
	lifecycle.register(
		() => new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
	);
	lifecycle.register(async () => logs.close());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing listener");
	const request = (headers: OutgoingHttpHeaders = {}) =>
		new Promise<{ response: IncomingMessage; headers: IncomingHttpHeaders; text: () => string }>(
			(resolve, reject) => {
				get(
					{ host: "127.0.0.1", port: address.port, path: "/api/settings/logs/events", headers, agent: false },
					(response) => {
						let text = "";
						response.setEncoding("utf8");
						response.on("data", (chunk: string) => {
							text += chunk;
						});
						response.on("error", () => {});
						resolve({ response, headers: response.headers, text: () => text });
					},
				).on("error", reject);
			},
		);
	return {
		request,
		owner: () => request({ "x-webauth-user": "owner", origin }),
		listeners,
		heartbeats,
		assertOwner,
		emit: (source: ProcessLogLine["source"], line: string) => {
			for (const listener of listeners) listener({ source, line });
		},
		close: () => lifecycle.shutdown(),
	};
}

test("owner SSE is origin protected, sanitizes concurrent output and releases viewers on disconnect or shutdown", async () => {
	const app = await fixture();
	try {
		for (const headers of [
			{},
			{ "x-webauth-user": "other" },
			{ "x-webauth-user": "owner", origin: "https://other.test" },
			{ "x-webauth-user": "owner", origin: "" },
			{ "x-webauth-user": "owner", "sec-fetch-site": "cross-site" },
			{ "x-webauth-user": "owner", "sec-fetch-site": "same-site" },
		]) {
			const denied = await app.request(headers);
			expect(denied.response.statusCode).toBe(403);
			expect(denied.headers["content-type"]).not.toContain("text/event-stream");
			expect(app.listeners.size).toBe(0);
		}
		app.emit("stdout", "prior");
		app.assertOwner.mockClear();
		const first = await app.owner();
		const second = await app.request({ "x-webauth-user": "owner", "sec-fetch-site": "same-origin" });
		expect(app.assertOwner).toHaveBeenCalledTimes(4);
		expect(first.response.statusCode).toBe(200);
		expect(first.headers).toMatchObject({
			"content-type": expect.stringContaining("text/event-stream"),
			"cache-control": "no-store",
			"x-accel-buffering": "no",
		});
		expect(app.listeners.size).toBe(1);
		expect(app.heartbeats.size).toBe(2);
		app.emit("stdout", "refresh token=synthetic-value");
		app.emit("stderr", "second line");
		for (const beat of [...app.heartbeats.values()]) beat();
		const frames =
			': connected\n\nevent: log\ndata: {"source":"stdout","line":"refresh token=[REDACTED]"}\n\n'
			+ 'event: log\ndata: {"source":"stderr","line":"second line"}\n\n: heartbeat\n\n';
		await vi.waitFor(() => {
			expect(first.text()).toBe(frames);
			expect(second.text()).toBe(frames);
		});
		first.response.destroy();
		await vi.waitFor(() => expect(app.heartbeats.size).toBe(1));
		expect(app.listeners.size).toBe(1);
		second.response.destroy();
		await vi.waitFor(() => expect(app.listeners.size).toBe(0));
		expect(app.heartbeats.size).toBe(0);
		const next = await app.owner();
		await vi.waitFor(() => expect(next.text()).toBe(": connected\n\n"));
		await app.close();
		expect(app.listeners.size).toBe(0);
		expect(app.heartbeats.size).toBe(0);
	} finally {
		await app.close();
	}
});

test("a stalled HTTP client is disconnected at the pending output limit", async () => {
	const app = await fixture();
	try {
		const client = await app.owner();
		client.response.pause();
		for (let index = 0; index < 500 && app.listeners.size; index++) app.emit("stderr", "x".repeat(16 * 1024));
		expect(app.listeners.size).toBe(0);
		expect(app.heartbeats.size).toBe(0);
		client.response.resume();
		await vi.waitFor(() => expect(client.response.destroyed).toBe(true));
	} finally {
		await app.close();
	}
});

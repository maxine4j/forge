import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { sleep } from "@forge/backend-infrastructure/sleep";
import Router from "@koa/router";
import { chromium, type Browser } from "playwright";
import { expect, test, vi } from "vitest";

import { AgentRouter } from "../../src/agents/agent-router.ts";
import type { IAgentService } from "../../src/agents/agent-service.ts";
import { AgentError } from "../../src/agents/errors.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { PreviewFrameStreams } from "../../src/web-preview/frame-stream.ts";
import { PlaywrightPreviewRenderer } from "../../src/web-preview/playwright-renderer.ts";
import { WebPreviewState } from "../../src/web-preview/preview-state.ts";

test("Chromium launched without its OS sandbox streams changing JPEG pixels and releases the last viewer's context", async () => {
	const update = Promise.withResolvers<void>();
	const server = createServer((request, response) => {
		if (request.url === "/missing") {
			response.writeHead(404).end();
			return;
		}
		if (request.url === "/update") {
			void update.promise.then(() => response.writeHead(204).end());
			return;
		}
		response.writeHead(200, { "content-type": "text/html" }).end(
			`<!doctype html><body style="background: red"><script>
			fetch("/update").then(() => { document.body.style.background = "blue"; });
			</script>`,
		);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
	let browser: Browser | undefined;
	const launch = vi.fn(async (options: Parameters<typeof chromium.launch>[0]) => {
		browser = await chromium.launch(options);
		return browser;
	});
	const chatId = "123e4567-e89b-42d3-a456-426614174000";
	const state = new WebPreviewState();
	const renderer = new PlaywrightPreviewRenderer(launch);
	const frames = new PreviewFrameStreams(state, renderer, () => {});
	const service = {
		assertPreview: async (_actor, id, revision) => {
			if (id !== chatId || state.view(id)?.revision !== revision) throw new AgentError("agent-not-found");
		},
	} satisfies Pick<IAgentService, "assertPreview">;
	const router = new AgentRouter(service as IAgentService, sleep, frames);
	const http = createServer(
		new HttpApplication({ create: () => new Router() }, new AccessService({ owner: "owner", origin: url }))
			.create([router])
			.callback(),
	);
	http.listen(0, "127.0.0.1");
	await once(http, "listening");
	try {
		const firstRevision = state.request(chatId, url);
		expect(launch).not.toHaveBeenCalled();
		const response = await fetch(
			`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/agents/${chatId}/preview/${firstRevision}/frames`,
			{ headers: { "x-webauth-user": "owner" } },
		);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("multipart/x-mixed-replace");
		const reader = response.body!.getReader();
		let pending = Buffer.alloc(0);
		const readFrame = async () => {
			while (true) {
				const headerEnd = pending.indexOf("\r\n\r\n");
				if (headerEnd >= 0) {
					const header = pending.subarray(0, headerEnd).toString();
					const length = Number(/Content-Length: (\d+)/.exec(header)?.[1]);
					const end = headerEnd + 4 + length + 2;
					if (pending.length >= end) {
						const frame = pending.subarray(0, end);
						pending = pending.subarray(end);
						return frame;
					}
				}
				const chunk = await reader.read();
				if (chunk.done) throw new Error("Preview stream ended before a complete frame");
				pending = Buffer.concat([pending, chunk.value]);
			}
		};
		const first = await readFrame();
		if (!browser) throw new Error("Browser closed before the first frame");
		expect(launch).toHaveBeenCalledWith(
			expect.objectContaining({
				chromiumSandbox: false,
				args: expect.arrayContaining(["--no-sandbox"]),
			}),
		);
		expect(browser.contexts()).toHaveLength(1);

		const decoder = await browser.newContext();
		const page = await decoder.newPage();
		const decode = async (frame: Buffer) => {
			const headerEnd = frame.indexOf("\r\n\r\n");
			const jpeg = frame.subarray(headerEnd + 4, -2);
			expect(frame.subarray(0, headerEnd).toString()).toContain(`Content-Length: ${jpeg.length}`);
			return page.evaluate(async (base64) => {
				const image = new Image();
				image.src = `data:image/jpeg;base64,${base64}`;
				await image.decode();
				const canvas = document.createElement("canvas");
				canvas.width = 1;
				canvas.height = 1;
				const context = canvas.getContext("2d");
				if (!context) throw new Error("Canvas is unavailable");
				context.drawImage(image, 0, 0, 1, 1);
				return {
					width: image.naturalWidth,
					height: image.naturalHeight,
					pixel: Array.from(context.getImageData(0, 0, 1, 1).data),
				};
			}, jpeg.toString("base64"));
		};
		const red = await decode(first);
		expect(red).toMatchObject({ width: 1280, height: 720 });
		expect(red.pixel[0]).toBeGreaterThan(240);
		expect(red.pixel[2]).toBeLessThan(10);
		update.resolve();
		let blue = false;
		for (let i = 0; i < 8 && !blue; i++) {
			const { pixel } = await decode(await readFrame());
			blue = (pixel[2] ?? 0) > 240 && (pixel[0] ?? 255) < 10;
		}
		expect(blue).toBe(true);
		await decoder.close();
		await reader.cancel();
		await vi.waitFor(() => expect(browser?.contexts()).toHaveLength(0));
		expect(browser.isConnected()).toBe(true);

		const failed = frames.subscribe(chatId, state.request(chatId, `${url}/missing`));
		if (!failed) throw new Error("Missing replacement stream");
		await once(failed, "close");
		expect(state.view(chatId)?.status).toBe("failed");
		await vi.waitFor(() => expect(browser?.contexts()).toHaveLength(0));
		expect(launch).toHaveBeenCalledTimes(1);

		await browser.close();
		const recovered = frames.subscribe(chatId, state.request(chatId, url));
		if (!recovered) throw new Error("Missing recovery stream");
		await once(recovered, "data");
		expect(launch).toHaveBeenCalledTimes(2);
		expect(state.view(chatId)?.status).toBe("streaming");
	} finally {
		update.resolve();
		await frames.close();
		http.closeAllConnections();
		await new Promise<void>((resolve) => http.close(() => resolve()));
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}, 25_000);

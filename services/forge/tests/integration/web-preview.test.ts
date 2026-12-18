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
		if (request.url === "/geometry") {
			response.writeHead(200, { "content-type": "text/html" }).end(
				`<!doctype html><body style="margin:0">
					<div id="target" style="position:absolute;left:64px;top:64px;width:200px;height:100px;background:lime"></div>
					<iframe srcdoc="&lt;body style=&quot;margin:0;background:teal&quot;&gt;&lt;/body&gt;"
						style="position:absolute;left:400px;top:200px;width:300px;height:200px;border:0"></iframe>
					</body>`,
			);
			return;
		}
		if (request.url === "/mutate") {
			response.writeHead(200, { "content-type": "text/html" }).end(
				`<!doctype html><body style="margin:0"><script>
				setInterval(() => {
					const div = document.createElement("div");
					div.style.cssText = "height:3px;background:#333";
					document.body.append(div);
				}, 1);
				</script></body>`,
			);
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
	const send = vi.fn(async (..._args: unknown[]) => ({
		thread: {
			id: chatId,
			projectId: "00000000-0000-4000-8000-000000000001",
			workspaceId: "00000000-0000-4000-8000-000000000002",
			title: "Standalone chat",
			createdAt: "2026-12-12T00:00:00.000Z",
			status: "idle" as const,
		},
		items: [],
		requests: [],
		truncated: false,
	}));
	const service = {
		assertPreview: async (_actor, id, revision) => {
			if (id !== chatId || state.view(id)?.revision !== revision) throw new AgentError("agent-not-found");
		},
		send,
	} satisfies Pick<IAgentService, "assertPreview" | "send">;
	const router = new AgentRouter(service as unknown as IAgentService, sleep, frames);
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

		// Revision-scoped capture: authorization, stale revisions and a decodable
		// 1280×720 viewport JPEG with a no-store JSON body.
		const captureOf = (revision: number, user: string | null = "owner") =>
			fetch(
				`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/agents/${chatId}/preview/${revision}/capture`,
				{
					headers: user === null ? {} : { "x-webauth-user": user },
				},
			);
		expect((await captureOf(3, "other")).status).toBe(403);
		expect((await captureOf(3, null)).status).toBe(403);
		expect((await captureOf(2)).status).toBe(404);
		expect((await captureOf(0)).status).toBe(404);
		const live = await captureOf(state.view(chatId)!.revision);
		expect(live.status).toBe(200);
		expect(live.headers.get("cache-control")).toBe("no-store");
		expect(live.headers.get("content-type")).toContain("application/json");
		const snapshot = (await live.json()) as {
			image: string;
			width: number;
			height: number;
			elements: { x: number; y: number; width: number; height: number }[];
		};
		expect(snapshot).toMatchObject({ width: 1280, height: 720 });
		expect(snapshot.elements.length).toBeLessThanOrEqual(1000);

		// Stable geometry: the visible top-level target box is reported in image
		// pixels, and the embedded frame contributes no element box.
		const geometryRevision = state.request(chatId, `${url}/geometry`);
		frames.replace(chatId);
		await vi.waitFor(() => expect(state.view(chatId)?.status).toBe("streaming"));
		const geometry = (await (await captureOf(geometryRevision)).json()) as {
			image: string;
			width: number;
			height: number;
			elements: { x: number; y: number; width: number; height: number }[];
		};
		expect(geometry).toMatchObject({ width: 1280, height: 720 });
		expect(geometry.elements).toContainEqual({ x: 64, y: 64, width: 200, height: 100 });
		expect(geometry.elements).not.toContainEqual({ x: 400, y: 200, width: 300, height: 200 });
		const probe = await browser.newContext();
		const decodePage = await probe.newPage();
		const decoded = await decodePage.evaluate(async (base64) => {
			const image = new Image();
			image.src = `data:image/jpeg;base64,${base64}`;
			await image.decode();
			return { width: image.naturalWidth, height: image.naturalHeight };
		}, geometry.image);
		expect(decoded).toEqual({ width: 1280, height: 720 });
		await probe.close();

		// Geometry that changes between samples reports no element boxes, while the
		// viewport JPEG stays usable for rectangle-only annotation.
		const mutatingRevision = state.request(chatId, `${url}/mutate`);
		frames.replace(chatId);
		await vi.waitFor(() => expect(state.view(chatId)?.status).toBe("streaming"));
		const mutating = (await (await captureOf(mutatingRevision)).json()) as {
			image: string;
			width: number;
			height: number;
			elements: unknown[];
		};
		expect(mutating).toMatchObject({ width: 1280, height: 720 });
		expect(mutating.elements).toHaveLength(0);
		expect(mutating.image.length).toBeGreaterThan(0);

		// Standalone follow-ups carry the marked JPEG and numbered notes to the
		// chat service in one validated request; invalid feedback fails early.
		const postMessage = (body: unknown) =>
			fetch(`http://127.0.0.1:${(http.address() as AddressInfo).port}/api/agents/${chatId}/messages`, {
				method: "POST",
				headers: { "content-type": "application/json", "x-webauth-user": "owner", origin: url },
				body: JSON.stringify(body),
			});
		const feedback = {
			image: geometry.image,
			width: geometry.width,
			height: geometry.height,
			revision: geometryRevision,
			regions: [{ x: 64, y: 64, width: 200, height: 100, note: "Change this" }],
		};
		const feedbackBatch = [
			feedback,
			{
				...feedback,
				image: mutating.image,
				revision: mutatingRevision,
				regions: [{ x: 12, y: 12, width: 100, height: 40, note: "Align the title" }],
			},
		];
		expect((await postMessage({ text: "", previewFeedback: feedbackBatch })).status).toBe(200);
		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0]![4]).toEqual(feedbackBatch);
		expect((await postMessage({ text: "Fix it", previewFeedback: { ...feedback, regions: [] } })).status).toBe(400);
		expect(
			(
				await postMessage({
					text: "Fix it",
					previewFeedback: { ...feedback, regions: [{ x: 1200, y: 0, width: 400, height: 10, note: "n" }] },
				})
			).status,
		).toBe(400);
		expect((await postMessage({ text: "Fix it", previewFeedback: { ...feedback, height: 719 } })).status).toBe(400);
		expect((await postMessage({ text: "Fix it" })).status).toBe(200);
		expect(send).toHaveBeenCalledTimes(2);
		expect(send.mock.calls[1]![4]).toBeUndefined();
	} finally {
		update.resolve();
		await frames.close();
		http.closeAllConnections();
		await new Promise<void>((resolve) => http.close(() => resolve()));
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}, 25_000);

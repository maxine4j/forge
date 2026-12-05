import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { chromium, type Browser } from "playwright";
import { expect, test, vi } from "vitest";

import { PreviewFrameStreams } from "../../src/web-preview/frame-stream.ts";
import { PlaywrightPreviewRenderer } from "../../src/web-preview/playwright-renderer.ts";
import { WebPreviewState } from "../../src/web-preview/preview-state.ts";

test("sandboxed Chromium streams changing JPEG pixels and releases the last viewer's context", async () => {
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
	const state = new WebPreviewState();
	const renderer = new PlaywrightPreviewRenderer(launch);
	const frames = new PreviewFrameStreams(state, renderer, () => {});
	try {
		const firstRevision = state.request("chat", url);
		expect(launch).not.toHaveBeenCalled();
		const stream = frames.subscribe("chat", firstRevision);
		if (!stream) throw new Error("Missing preview stream");
		const iterator = stream[Symbol.asyncIterator]();
		const first = await iterator.next();
		if (first.done || !browser) throw new Error("Browser closed before the first frame");
		expect(launch).toHaveBeenCalledWith(expect.objectContaining({ chromiumSandbox: true }));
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
		const red = await decode(first.value);
		expect(red).toMatchObject({ width: 1280, height: 720 });
		expect(red.pixel[0]).toBeGreaterThan(240);
		expect(red.pixel[2]).toBeLessThan(10);
		update.resolve();
		let blue = false;
		for (let i = 0; i < 8 && !blue; i++) {
			const next = await iterator.next();
			if (next.done) throw new Error("Preview stream ended before the update");
			const { pixel } = await decode(next.value);
			blue = (pixel[2] ?? 0) > 240 && (pixel[0] ?? 255) < 10;
		}
		expect(blue).toBe(true);
		await decoder.close();
		await iterator.return?.();
		await vi.waitFor(() => expect(browser?.contexts()).toHaveLength(0));
		expect(browser.isConnected()).toBe(true);

		const failed = frames.subscribe("chat", state.request("chat", `${url}/missing`));
		if (!failed) throw new Error("Missing replacement stream");
		await once(failed, "close");
		expect(state.view("chat")?.status).toBe("failed");
		await vi.waitFor(() => expect(browser?.contexts()).toHaveLength(0));
		expect(launch).toHaveBeenCalledTimes(1);

		await browser.close();
		const recovered = frames.subscribe("chat", state.request("chat", url));
		if (!recovered) throw new Error("Missing recovery stream");
		await once(recovered, "data");
		expect(launch).toHaveBeenCalledTimes(2);
		expect(state.view("chat")?.status).toBe("streaming");
	} finally {
		update.resolve();
		await frames.close();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}, 25_000);

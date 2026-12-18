import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import * as files from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { agentViewSchema } from "@forge/contracts/agents";
import Router from "@koa/router";
import { chromium, type Browser } from "playwright";
import { expect, test, vi } from "vitest";

import { AccountProcess } from "../../src/accounts/account-process.ts";
import { CodexConnection } from "../../src/accounts/codex-connection.ts";
import { AgentExecutionTracker } from "../../src/agents/agent-execution-tracker.ts";
import { AgentRouter } from "../../src/agents/agent-router.ts";
import { AgentService } from "../../src/agents/agent-service.ts";
import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import { CodexAgentClient } from "../../src/codex/codex-agent-client.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { PreviewFrameStreams } from "../../src/web-preview/frame-stream.ts";
import { PlaywrightPreviewRenderer } from "../../src/web-preview/playwright-renderer.ts";
import { WebPreviewState } from "../../src/web-preview/preview-state.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

test("Chromium streams changing preview frames and captured annotations reach the chat runtime", async () => {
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
	const chatId = randomUUID();
	const state = new WebPreviewState();
	const renderer = new PlaywrightPreviewRenderer(launch);
	const frames = new PreviewFrameStreams(state, renderer, () => {});
	const root = await files.mkdtemp(join(tmpdir(), "forge-preview-integration-"));
	const path = join(root, "worktrees", "preview");
	await files.mkdir(path, { recursive: true });
	const executable = join(root, "agent-peer");
	await files.writeFile(
		executable,
		`#!${process.execPath}\n${await files.readFile(fileURLToPath(new URL("../fixtures/agent-peer.mjs", import.meta.url)))}`,
		{ mode: 0o700 },
	);
	const connection = new CodexConnection(
		new AccountProcess(
			{
				dataDirectory: root,
				path: process.env["PATH"] ?? "",
				codexExecutable: executable,
				githubExecutable: "gh",
			},
			sleep,
		),
		sleep,
	);
	const request = vi.spyOn(connection, "request");
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	const store = new AgentThreadStore(db);
	const workspaceId = randomUUID();
	const workspace = {
		id: workspaceId,
		projectId: randomUUID(),
		name: "Preview",
		branch: `forge/workspace/${workspaceId}`,
		baseSha: "a".repeat(40),
		head: "a".repeat(40),
		status: "ready" as const,
		createdAt: "2026-12-12T00:00:00.000Z",
	};
	const access = new AccessService({ owner: "owner", origin: url });
	const owner = { username: "owner" };
	const service = new AgentService(
		store,
		new CodexAgentClient(connection, files.realpath, randomUUID),
		{ resolve: async () => ({ path, workspace }), create: vi.fn(), get: vi.fn(), retry: vi.fn(), tree: vi.fn() },
		{ list: vi.fn(), get: vi.fn(), create: vi.fn(), retry: vi.fn(), recover: vi.fn() },
		access,
		randomUUID,
		() => new Date(),
		new AgentExecutionTracker(),
		undefined,
		undefined,
		undefined,
		false,
		undefined,
		undefined,
		undefined,
		state,
	);
	const router = new AgentRouter(service, sleep, frames);
	const http = createServer(new HttpApplication({ create: () => new Router() }, access).create([router]).callback());
	try {
		await db.initialize();
		const projects = new ProjectStore(db);
		await projects.initialize();
		await projects.insert({
			id: workspace.projectId,
			name: "Preview",
			status: "ready",
			createdAt: workspace.createdAt,
		});
		const workspaces = new WorkspaceStore(db);
		await workspaces.initialize();
		await workspaces.insert(workspace);
		await store.initialize();
		await store.insert({
			id: chatId,
			projectId: workspace.projectId,
			workspaceId: workspace.id,
			providerId: randomUUID(),
			title: "Standalone chat",
			createdAt: workspace.createdAt,
			status: "idle",
			requests: [],
		});
		await service.send(owner, chatId, "Open the preview");
		await service.interrupt(owner, chatId);
		http.listen(0, "127.0.0.1");
		await once(http, "listening");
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

		// Follow-ups deliver the captured JPEGs and notes through Codex RPC.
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
			regions: [
				{ x: 64, y: 64, width: 200, height: 100, note: "Change this" },
				{ x: 400, y: 200, width: 300, height: 200, note: "Check the embedded panel" },
			],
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
		const textInput = (text: string) => ({ type: "text", text, text_elements: [] });
		const imageInput = (image: string) => ({ type: "image", url: `data:image/jpeg;base64,${image}` });
		const turnStarts = () => request.mock.calls.filter(([method]) => method === "turn/start");
		const sendAndInterrupt = async (body: unknown, input: unknown[]) => {
			const previous = turnStarts().length;
			const response = await postMessage(body);
			const result: unknown = await response.json();
			expect(response.status, JSON.stringify(result)).toBe(200);
			expect(agentViewSchema.parse(result).thread.status).toBe("running");
			expect(turnStarts()).toHaveLength(previous + 1);
			expect(turnStarts().at(-1)?.[1]).toMatchObject({ input });
			await service.interrupt(owner, chatId);
		};
		await sendAndInterrupt({ text: "", previewFeedback: feedbackBatch }, [
			textInput("Web preview screenshot:\nRed marker 1: Change this\nRed marker 2: Check the embedded panel"),
			imageInput(geometry.image),
			textInput("Web preview screenshot:\nRed outline: Align the title"),
			imageInput(mutating.image),
		]);
		await sendAndInterrupt({ text: "Fix it", previewFeedback: feedback }, [
			textInput("Fix it"),
			textInput("Web preview screenshot:\nRed marker 1: Change this\nRed marker 2: Check the embedded panel"),
			imageInput(geometry.image),
		]);
		const previous = turnStarts().length;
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
		expect(turnStarts()).toHaveLength(previous);
		await sendAndInterrupt({ text: "Fix it" }, [textInput("Fix it")]);
	} finally {
		update.resolve();
		await frames.close();
		await service.shutdown();
		await connection.close();
		await db.close();
		await files.rm(root, { recursive: true, force: true });
		http.closeAllConnections();
		await new Promise<void>((resolve) => http.close(() => resolve()));
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
}, 40_000);

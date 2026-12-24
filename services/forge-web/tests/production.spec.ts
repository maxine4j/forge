import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { agentViewSchema, projectChatSummariesSchema } from "@forge/contracts/agents";
import { chromium, expect, test, type Page } from "@playwright/test";
import { build } from "vite";

import { AgentRouter } from "../../forge/src/agents/agent-router.ts";
import type { IAgentService } from "../../forge/src/agents/agent-service.ts";
import { AgentError } from "../../forge/src/agents/errors.ts";
import { AccessService } from "../../forge/src/auth/access-service.ts";
import type { AccessConfiguration } from "../../forge/src/auth/types.ts";
import { HttpApplication } from "../../forge/src/http/http-application.ts";
import { StaticAssets } from "../../forge/src/http/static-assets.ts";
import { ProjectRouter } from "../../forge/src/projects/project-router.ts";
import { PreviewFrameStreams } from "../../forge/src/web-preview/frame-stream.ts";
import { PlaywrightPreviewRenderer } from "../../forge/src/web-preview/playwright-renderer.ts";
import { WebPreviewState } from "../../forge/src/web-preview/preview-state.ts";
import { MockApi } from "../dev/mock-api.ts";

const directory = resolve("../../artifacts/forge-production-build");
const projects = new ProjectRouter({
	list: async () => [],
	create: async () => {
		throw new Error("Unused");
	},
	get: async () => {
		throw new Error("Unused");
	},
	retry: async () => {
		throw new Error("Unused");
	},
	recover: async () => {},
});

test.beforeAll(async () => {
	test.setTimeout(90_000);
	await build({ build: { outDir: directory, emptyOutDir: true } });
});

test("integrated production bundle styles editor/terminal on desktop/mobile and blocks inline scripts", async ({
	page,
}) => {
	const app = new HttpApplication(
		projects,
		new AccessService({ owner: "owner", origin: "https://forge.example.com" }),
	).create([], new StaticAssets(directory, files));
	const server = createServer(app.callback());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No port");
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const id = "123e4567-e89b-42d3-a456-426614174001";
		const terminalId = "123e4567-e89b-42d3-a456-426614174002";
		const head = "a".repeat(40);
		const createdAt = "2026-11-02T00:00:00.000Z";
		const workspace = {
			id,
			projectId,
			name: "Manual",
			branch: `forge/workspace/${id}`,
			head,
			baseSha: head,
			status: "ready",
			createdAt,
		};
		const session = { id: terminalId, workspaceId: id, status: "running", cols: 80, rows: 24, createdAt };
		const empty = { files: [], patch: "", truncated: false };
		await page.route(
			(url) => url.pathname.startsWith("/api/"),
			(route) => {
				const path = new URL(route.request().url()).pathname;
				if (path === "/api/projects")
					return route.fulfill({
						json: [{ id: projectId, name: "Production project", status: "ready", createdAt }],
					});
				if (path.endsWith("/accounts"))
					return route.fulfill({
						json: {
							codex: { connection: "available", login: { state: "idle" } },
							github: { connection: "available", login: { state: "idle" } },
						},
					});
				if (path.endsWith("/branches")) return route.fulfill({ json: [{ name: "main", sha: head }] });
				if (path.endsWith("/workspaces")) return route.fulfill({ json: [workspace] });
				if (path.endsWith("/pull-requests")) return route.fulfill({ json: [] });
				if (path.endsWith("/epics")) return route.fulfill({ json: [] });
				if (path.endsWith("/tickets"))
					return route.fulfill({
						json: [
							{
								id: "TASK-1",
								projectId,
								title: "Production ticket",
								description: "Scope",
								status: "backlog",
								createdAt,
							},
						],
					});
				if (path.endsWith("/tree"))
					return route.fulfill({
						json: {
							path: "",
							head,
							entries: [{ path: "file.ts", name: "file.ts", kind: "file" }],
							truncated: false,
						},
					});
				if (path.endsWith("/file"))
					return route.fulfill({
						json: { path: "file.ts", content: "export const highlighted = 42;" },
					});
				if (path.endsWith("/diff"))
					return route.fulfill({
						json: {
							comparison: "merge-base(main, workspace)..workspace",
							baseSha: head,
							head,
							branch: empty,
							staged: empty,
							unstaged: empty,
							untracked: empty,
						},
					});
				if (path.endsWith("/terminal"))
					return route.fulfill({ json: route.request().method() === "POST" ? session : {} });
				return route.fulfill({ status: 404, json: {} });
			},
		);
		const sizes: { cols: number; rows: number }[] = [];
		await page.routeWebSocket(`**/api/terminals/${terminalId}/socket?after=*`, (socket) => {
			socket.onMessage((message) => {
				const input = JSON.parse(String(message));
				if (input.type === "resize") sizes.push(input);
			});
			socket.send(JSON.stringify({ type: "output", sequence: 1, data: "Production terminal output\r\n" }));
			socket.send(JSON.stringify({ type: "status", session }));
		});
		await page.setExtraHTTPHeaders({ "x-webauth-user": "owner" });
		await page.addInitScript(() => {
			Object.assign(window, { cspViolations: [], inlineScriptRan: false });
			document.addEventListener("securitypolicyviolation", (event) => {
				(window as unknown as { cspViolations: string[] }).cspViolations.push(event.effectiveDirective);
			});
		});
		const response = await page.goto(
			`http://127.0.0.1:${address.port}/projects/${projectId}/code?branch=main&file=file.ts`,
		);
		expect(response?.headers()["cache-control"]).toBe("no-store");
		expect(response?.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
		await expect(page.locator('meta[name="viewport"]')).toHaveAttribute(
			"content",
			"width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content",
		);
		const icon = await page.locator('link[rel="icon"]').getAttribute("href");
		const favicon = await page.request.get(new URL(icon!, page.url()).href, {
			headers: { "x-webauth-user": "owner" },
		});
		expect(favicon.status()).toBe(200);
		expect(favicon.headers()["content-type"]).toContain("image/svg+xml");
		const manifestLink = page.locator('link[rel="manifest"]');
		await expect(manifestLink).toHaveAttribute("href", "/manifest.webmanifest");
		await expect(manifestLink).toHaveAttribute("crossorigin", "use-credentials");
		const manifestUrl = new URL("/manifest.webmanifest", page.url()).href;
		const manifestResponse = await page.request.get(manifestUrl, { headers: { "x-webauth-user": "owner" } });
		expect(manifestResponse.status()).toBe(200);
		expect(manifestResponse.headers()["content-type"]).toContain("application/manifest+json");
		const manifest = await manifestResponse.json();
		expect(manifest).toMatchObject({
			name: "Forge",
			short_name: "Forge",
			id: "/",
			start_url: "/projects",
			scope: "/",
			display: "standalone",
			theme_color: "#010409",
			background_color: "#0d1117",
			icons: [
				{ src: "/assets/icon-192.png", sizes: "192x192", type: "image/png" },
				{ src: "/assets/icon-512.png", sizes: "512x512", type: "image/png" },
				{ src: "/assets/icon_maskable_512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
			],
		});
		await expect(page.locator('link[rel="apple-touch-icon"]')).toHaveAttribute(
			"href",
			"/assets/apple_touch_icon.png",
		);
		for (const [path, size] of [
			["/assets/icon-192.png", 192],
			["/assets/icon-512.png", 512],
			["/assets/icon_maskable_512.png", 512],
			["/assets/apple_touch_icon.png", 180],
			["/assets/notification-badge.png", 96],
		] as const) {
			const url = new URL(path, page.url()).href;
			const asset = await page.request.get(url, { headers: { "x-webauth-user": "owner" } });
			expect(asset.status()).toBe(200);
			expect(asset.headers()["content-type"]).toContain("image/png");
			const dimensions = await page.evaluate(async (src) => {
				const image = new Image();
				image.src = src;
				await image.decode();
				return [image.naturalWidth, image.naturalHeight];
			}, url);
			expect(dimensions).toEqual([size, size]);
		}
		for (const path of [
			"/manifest.webmanifest",
			"/assets/icon-192.png",
			"/assets/icon-512.png",
			"/assets/icon_maskable_512.png",
			"/assets/apple_touch_icon.png",
			"/sw.js",
		]) {
			const url = new URL(path, page.url()).href;
			const authorized = await page.request.get(url, { headers: { "x-webauth-user": "owner" } });
			expect(authorized.headers()["cache-control"]).toBe("no-store");
			expect(authorized.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
			const unauthorized = await page.request.get(url, { headers: { "x-webauth-user": "other" } });
			expect(unauthorized.status()).toBe(403);
		}
		await expect(page.getByRole("link", { name: "Forge home" }).locator("img")).toHaveAttribute("src", icon!);
		await expect(page.getByRole("textbox", { name: "File editor" })).toBeVisible();
		await page.reload();
		await expect(page.getByRole("textbox", { name: "File editor" })).toContainText(
			"export const highlighted = 42;",
		);
		const contrast = await page.locator(".cm-content span").evaluateAll((spans) => {
			const luminance = (color: string) => {
				const channels = color
					.match(/\d+/gu)!
					.slice(0, 3)
					.map((value) => {
						const channel = Number(value) / 255;
						return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
					});
				return channels[0]! * 0.2126 + channels[1]! * 0.7152 + channels[2]! * 0.0722;
			};
			const background = luminance(getComputedStyle(document.querySelector(".cm-editor")!).backgroundColor);
			return spans
				.filter((span) => span.textContent?.trim())
				.map((span) => {
					const foreground = luminance(getComputedStyle(span).color);
					return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
				});
		});
		expect(contrast.length).toBeGreaterThan(0);
		for (const ratio of contrast) expect(ratio).toBeGreaterThanOrEqual(4.5);
		await page.screenshot({ path: "../../artifacts/forge/files-desktop.png", fullPage: true });
		await page.getByRole("tab", { name: "Board", exact: true }).click();
		await page.getByRole("button", { name: "Drag TASK-1", exact: true }).hover();
		await page.mouse.down();
		const target = (await page.getByRole("region", { name: "Ready for development", exact: true }).boundingBox())!;
		await page.mouse.move(target.x + 80, target.y + 120);
		await expect(page.locator(".ticket-drop-placeholder")).toBeVisible();
		await expect(page.locator(".ticket-drag-preview")).toBeVisible();
		await page.screenshot({ path: "../../artifacts/forge/tasks-production-drag.png" });
		await page.keyboard.press("Escape");
		await page.mouse.up();
		await page.goBack();
		await page.getByRole("tab", { name: "Terminals", exact: true }).click();
		await expect(
			page.getByRole("region", { name: "Terminal", exact: true }).getByRole("button", { name: "Reset terminal" }),
		).toBeVisible();
		await expect(page.locator(".xterm-rows")).toContainText("Production terminal output");
		await expect.poll(() => sizes.length).toBeGreaterThan(0);
		await page.screenshot({ path: "../../artifacts/forge/production-desktop.png", fullPage: true });
		await page.setViewportSize({ width: 390, height: 844 });
		await expect.poll(() => sizes.at(-1)?.cols).toBeLessThan(sizes[0]!.cols);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		await page.screenshot({ path: "../../artifacts/forge/production-mobile.png", fullPage: true });
		expect(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations)).toEqual([]);
		await page.evaluate(() => {
			const script = document.createElement("script");
			script.textContent = "window.inlineScriptRan = true";
			document.body.append(script);
		});
		await expect
			.poll(() => page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations))
			.toContain("script-src-elem");
		expect(await page.evaluate(() => (window as unknown as { inlineScriptRan: boolean }).inlineScriptRan)).toBe(
			false,
		);
		expect(await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations)).toEqual([
			"script-src-elem",
		]);
		await page.getByRole("tab", { name: "Code", exact: true }).click();
		await page.getByRole("tab", { name: "file.ts", exact: true }).click();
		await expect(page.getByRole("textbox", { name: "File editor" })).toBeVisible();
		expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe("dark");
		const colors = await page
			.locator(".cm-content span")
			.evaluateAll((spans) => spans.map((span) => getComputedStyle(span).color));
		expect(new Set(colors).size).toBeGreaterThan(1);

		const mobile = await page.context().newCDPSession(page);
		await mobile.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 30, bottom: 24 } });
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		expect((await page.getByRole("link", { name: "Forge home" }).boundingBox())!.y).toBeGreaterThanOrEqual(30);
		const tasks = (await page.getByRole("main").boundingBox())!;
		expect(tasks.y + tasks.height).toBeLessThanOrEqual(844 - 24);
	} finally {
		server.closeAllConnections();
		await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
	}
});

test("Chats renders successive frames directly under the production CSP", async ({ page }) => {
	const mock = new MockApi();
	const projectId = "123e4567-e89b-42d3-a456-426614174000";
	const [chat] = projectChatSummariesSchema.parse(
		mock.read(new URL(`http://forge.test/api/projects/${projectId}/chats`)),
	);
	const chatId = chat!.id;
	const update = Promise.withResolvers<void>();
	const fixture = createServer((request, response) => {
		if (request.url === "/update") {
			void update.promise.then(() => response.writeHead(204).end());
			return;
		}
		if (request.url === "/next") {
			response.writeHead(200, { "content-type": "text/html" }).end(
				`<!doctype html><body style="background:red">
				<button style="position:absolute;left:900px;top:200px;width:300px;height:100px"
					onclick="document.body.style.background='blue'">Change color</button>`,
			);
			return;
		}
		response.writeHead(200, { "content-type": "text/html" }).end(
			`<!doctype html><body style="background: red">
			<a href="/next" style="position:absolute;left:64px;top:64px;width:300px;height:100px">Next page</a>
			<script>
			fetch("/update").then(() => { document.body.style.background = "blue"; });
			</script>`,
		);
	});
	fixture.listen(0, "127.0.0.1");
	await once(fixture, "listening");
	const target = `http://127.0.0.1:${(fixture.address() as AddressInfo).port}`;
	const replacementFixture = createServer((_request, response) => {
		response
			.writeHead(200, { "content-type": "text/html" })
			.end(`<!doctype html><body style="background: green"></body>`);
	});
	replacementFixture.listen(0, "127.0.0.1");
	await once(replacementFixture, "listening");
	const replacementTarget = `http://127.0.0.1:${(replacementFixture.address() as AddressInfo).port}`;
	const state = new WebPreviewState();
	const revision = state.request(chatId, target);
	// This test renders a trusted fixture on the browser runner.
	const renderer = new PlaywrightPreviewRenderer((options) => chromium.launch(options));
	const frames = new PreviewFrameStreams(state, renderer, () => {});
	const sends: { text: string; feedback?: unknown }[] = [];
	let failSend = false;
	const service = {
		assertPreview: async (_actor, id, requestedRevision) => {
			if (id !== chatId || state.view(id)?.revision !== requestedRevision)
				throw new AgentError("agent-not-found");
		},
		send: async (_actor, id: string, text: string, _settings?: unknown, feedback?: unknown) => {
			if (failSend) throw new AgentError("agent-conflict");
			sends.push({ text, feedback });
			return agentViewSchema.parse(mock.read(new URL(`http://forge.test/api/agents/${id}`)));
		},
	} satisfies Pick<IAgentService, "assertPreview" | "send">;
	const router = new AgentRouter(service as IAgentService, sleep, frames);
	// The browser origin stands in for the trusted PaaS ingress origin on mutations.
	const accessConfiguration: AccessConfiguration = { owner: "owner", origin: "https://forge.test" };
	const app = new HttpApplication(projects, new AccessService(accessConfiguration)).create(
		[router],
		new StaticAssets(directory, files),
	);
	const server = createServer(app.callback());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		const forge = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		accessConfiguration.origin = forge;
		const viewerPath = `/api/agents/${chatId}/preview/${revision}`;
		const replacementGate = Promise.withResolvers<void>();
		const requests: string[] = [];
		page.on("request", (request) => requests.push(request.url()));
		await page.setExtraHTTPHeaders({ "x-webauth-user": "owner" });
		await page.route(
			(url) => url.pathname.startsWith("/api/"),
			(route) => {
				const url = new URL(route.request().url());
				if (url.pathname === `${viewerPath}/frames`) return route.continue();
				if (url.pathname.endsWith("/capture")) return route.continue();
				if (url.pathname === `${viewerPath}/click`) return route.continue();
				if (url.pathname === `/api/agents/${chatId}/messages`) return route.continue();
				if (url.pathname.startsWith(`/api/agents/${chatId}/preview/`)) {
					// Hold the replacement stream before its first frame arrives.
					void replacementGate.promise.then(() => route.continue());
					return;
				}
				if (url.pathname.endsWith("/events"))
					return route.fulfill({ contentType: "text/event-stream", body: "data: preview\n\n" });
				// The /updates pathname is itself a MockApi route that serves the updates envelope, so
				// read the plain agent view explicitly when a browser request targets that path.
				const value =
					url.pathname === `/api/agents/${chatId}/updates`
						? (mock.read(new URL(`http://forge.test/api/agents/${chatId}`)) as
								| { thread?: Record<string, unknown> }
								| undefined)
						: (mock.read(url) as { thread?: Record<string, unknown> } | undefined);
				if (url.pathname === `/api/agents/${chatId}` || url.pathname === `/api/agents/${chatId}/updates`)
					return route.fulfill({
						json: url.pathname.endsWith("/updates")
							? {
									kind: "snapshot",
									cursor: null,
									view: {
										...Object(value),
										thread: { ...value?.thread, status: "idle" },
										requests: [],
										preview: state.view(chatId),
									},
								}
							: {
									...Object(value),
									thread: { ...value?.thread, status: "idle" },
									requests: [],
									preview: state.view(chatId),
								},
					});
				return value === undefined ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: value });
			},
		);
		const response = await page.goto(`${forge}/projects/forge/chats?chat=${chatId}`);
		expect(response?.headers()["content-security-policy"]).toContain("default-src 'self'");
		expect(response?.headers()["content-security-policy"]).toContain("img-src 'self' data:");
		const image = page.locator(".chat-preview-pane img");
		await expect(image).toHaveAttribute("src", `${viewerPath}/frames`);
		await expect(image).toHaveAttribute("alt", "Live web preview");
		await expect(image).toHaveAttribute("draggable", "false");
		await expect(page.locator(".chat-preview-pane iframe")).toHaveCount(0);
		await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(1280);
		await expect(page.getByText("Loading web preview…")).toHaveCount(0);
		const decoder = await page.context().newPage();
		const centerPixel = async () => {
			const screenshot = (await image.screenshot()).toString("base64");
			return decoder.evaluate(async (base64) => {
				const image = new Image();
				image.src = `data:image/png;base64,${base64}`;
				await image.decode();
				const canvas = document.createElement("canvas");
				canvas.width = canvas.height = 1;
				const ctx = canvas.getContext("2d")!;
				ctx.drawImage(image, image.width / 2, image.height / 2, 1, 1, 0, 0, 1, 1);
				const [red, green, blue] = ctx.getImageData(0, 0, 1, 1).data;
				return red! > 240 && blue! < 10
					? "red"
					: blue! > 240 && red! < 10
						? "blue"
						: green! > 100 && red! < 10 && blue! < 10
							? "green"
							: "other";
			}, screenshot);
		};
		await expect.poll(centerPixel).toBe("red");
		// Under the production CSP, a frozen capture can be annotated and sent as one message.
		const captureButton = page.getByRole("button", { name: "Drag to select", exact: true });
		await expect(captureButton).toBeVisible();
		await captureButton.click();
		const overlay = page.locator(".preview-feedback");
		await expect(overlay).toBeVisible();
		const frozenFrame = page.locator(".preview-feedback-frame");
		await expect(frozenFrame.locator("img")).toHaveAttribute("alt", "Captured web preview");
		expect(
			await frozenFrame
				.locator("img")
				.evaluate((element: HTMLImageElement) => element.src.startsWith("data:image/jpeg;base64,")),
		).toBe(true);
		expect(await frozenFrame.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(
			1280,
		);
		expect(await frozenFrame.locator("img").evaluate((element: HTMLImageElement) => element.naturalHeight)).toBe(
			720,
		);
		const box = (await frozenFrame.boundingBox())!;
		const scale = Math.min(box.width / 1280, box.height / 720);
		const imagePoint = (x: number, y: number) => ({
			x: box.x + (box.width - 1280 * scale) / 2 + x * scale,
			y: box.y + (box.height - 720 * scale) / 2 + y * scale,
		});
		const from = imagePoint(200, 150);
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		const to = imagePoint(600, 450);
		await page.mouse.move(to.x, to.y, { steps: 5 });
		await page.mouse.up();
		await expect(overlay.locator(".preview-feedback-mark")).toHaveCount(1);
		expect(requests).not.toContain(`${forge}${viewerPath}/click`);
		await page.getByRole("textbox", { name: "Annotation comment" }).fill("Align this region");
		await page.getByRole("button", { name: "Add annotation" }).click();
		const annotations = page.getByRole("list", { name: "Preview annotations" });
		await expect(annotations).toContainText("Align this region");
		await page.locator(".agent-draft textarea").fill("Polish the layout");
		const sendButton = page.getByRole("button", { name: "Send message", exact: true });
		await expect(sendButton).toBeEnabled();
		failSend = true;
		await sendButton.click();
		await expect(page.locator(".forge-toast-viewport [role='alert']")).toHaveText(
			/Chat changed\. Refresh its status before trying again\. Your draft is preserved\./,
		);
		await expect(annotations).toContainText("Align this region");
		expect(sends).toHaveLength(0);
		failSend = false;
		await sendButton.click();
		await expect(annotations).toHaveCount(0);
		expect(sends).toHaveLength(1);
		expect(sends[0]!.text).toBe("Polish the layout");
		const feedback = sends[0]!.feedback as {
			width: number;
			height: number;
			revision: number;
			regions: { note: string }[];
		};
		expect(feedback.width).toBe(1280);
		expect(feedback.height).toBe(720);
		expect(feedback.revision).toBe(revision);
		expect(feedback.regions).toHaveLength(1);
		expect(feedback.regions[0]).toMatchObject({
			x: 200,
			y: 150,
			width: 400,
			height: 300,
			note: "Align this region",
		});
		await expect(sendButton).toBeDisabled();
		update.resolve();
		await expect.poll(centerPixel).toBe("blue");
		const clickUrl = `${forge}${viewerPath}/click`;
		const renderedPoint = async (x: number, y: number) => {
			const box = (await image.boundingBox())!;
			const scale = Math.min(box.width / 1280, box.height / 720);
			return {
				x: box.x + (box.width - 1280 * scale) / 2 + x * scale,
				y: box.y + (box.height - 720 * scale) / 2 + y * scale,
			};
		};
		const imageBounds = (await image.boundingBox())!;
		const link = await renderedPoint(180, 100);
		expect(link.y).toBeGreaterThan(imageBounds.y + 3);
		await page.mouse.click(link.x, imageBounds.y + 2);
		const clicked = page.waitForResponse(clickUrl);
		await page.mouse.click(link.x, link.y);
		expect((await clicked).status()).toBe(204);
		await expect.poll(centerPixel).toBe("red");
		expect(requests.filter((url) => url === clickUrl)).toHaveLength(1);

		await page.setViewportSize({ width: 390, height: 844 });
		await page.getByRole("tab", { name: "Web preview" }).click();
		await expect(image).toBeVisible();
		const touch = await page.context().newCDPSession(page);
		const button = await renderedPoint(1050, 250);
		const tapped = page.waitForResponse(clickUrl);
		await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [button] });
		await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
		expect((await tapped).status()).toBe(204);
		await expect.poll(centerPixel).toBe("blue");
		await touch.detach();
		await page.setViewportSize({ width: 1280, height: 900 });
		expect(requests).toContain(`${forge}${viewerPath}/frames`);
		const replacement = state.request(chatId, replacementTarget);
		expect(replacement).toBe(revision + 1);
		frames.replace(chatId);
		await expect(image).toHaveAttribute("src", `/api/agents/${chatId}/preview/${replacement}/frames`);
		// The previous image is removed while the replacement stream is held.
		await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBe(0);
		replacementGate.resolve();
		await expect.poll(centerPixel).toBe("green");
		expect(requests).toContain(`${forge}/api/agents/${chatId}/preview/${replacement}/frames`);
		expect(requests.some((url) => new URL(url).pathname.endsWith("/view"))).toBe(false);
		expect(requests.filter((url) => new URL(url).origin !== forge)).toEqual([]);
		await decoder.close();
	} finally {
		update.resolve();
		await frames.close();
		server.closeAllConnections();
		fixture.closeAllConnections();
		replacementFixture.closeAllConnections();
		await Promise.all([
			new Promise<void>((resolve) => server.close(() => resolve())),
			new Promise<void>((resolve) => fixture.close(() => resolve())),
			new Promise<void>((resolve) => replacementFixture.close(() => resolve())),
		]);
	}
});

interface WorkerEvent {
	notification?: { close(): Promise<void> };
	data?: { json(): unknown };
	waitUntil(promise: Promise<void>): void;
}

const workerSource = async (page: Page, origin: string): Promise<string> => {
	const response = await page.request.get(`${origin}/sw.js`, { headers: { "x-webauth-user": "owner" } });
	expect(response.status()).toBe(200);
	expect(response.headers()["content-type"]).toContain("text/javascript");
	return response.text();
};

const runWorker = (
	source: string,
	clients: { url: string; focus(): Promise<void>; postMessage(message: unknown): void }[],
	opened: string[],
	shown: Record<string, unknown>[],
	shownTitles: string[],
) => {
	const handlers = new Map<string, (event: WorkerEvent) => void>();
	const fakeSelf = {
		addEventListener: (type: string, handler: (event: WorkerEvent) => void) => void handlers.set(type, handler),
		skipWaiting: () => Promise.resolve(),
		clients: {
			matchAll: async () => clients,
			openWindow: async (url: string) => void opened.push(url),
		},
		registration: {
			showNotification: async (title: string, options: Record<string, unknown>) => {
				shownTitles.push(title);
				shown.push(options);
			},
		},
	};
	new Function("self", source)(fakeSelf);
	return handlers;
};

test("root worker registers at the site scope, delivers synthetic push and routes taps to /notifications", async ({
	page,
	browser,
}) => {
	const app = new HttpApplication(
		projects,
		new AccessService({ owner: "owner", origin: "https://forge.example.com" }),
	).create([], new StaticAssets(directory, files));
	const server = createServer(app.callback());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	// The worker script fetch made during registration bypasses page-level
	// interception entirely, so authorize it with browser-level request interception.
	const cdp = await browser.newBrowserCDPSession();
	cdp.on("Fetch.requestPaused", (event: { requestId: string; request: { headers?: unknown } }) => {
		const headers = Array.isArray(event.request.headers)
			? event.request.headers.map((entry: { name: string; value: string }) => ({
					name: entry.name,
					value: entry.value,
				}))
			: [];
		void cdp
			.send("Fetch.continueRequest", {
				requestId: event.requestId,
				headers: [...headers, { name: "x-webauth-user", value: "owner" }],
			})
			.catch(() => undefined);
	});
	await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*/sw.js" }] });
	try {
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		await page.setExtraHTTPHeaders({ "x-webauth-user": "owner" });
		await page.addInitScript(() => {
			Object.assign(window, { pushMessages: [] });
			navigator.serviceWorker?.addEventListener("message", (event) => {
				(window as unknown as { pushMessages: unknown[] }).pushMessages.push(event.data);
			});
		});
		const client = await page.context().newCDPSession(page);
		await client.send("ServiceWorker.enable");
		const registered = new Promise<string>((resolve) => {
			client.on(
				"ServiceWorker.workerRegistrationUpdated",
				(event: { registrations?: { registrationId: string }[] }) => {
					const id = event.registrations?.at(-1)?.registrationId;
					if (id) resolve(id);
				},
			);
		});
		await page.goto(`${origin}/notifications`);
		await page.evaluate(() => navigator.serviceWorker.register("/sw.js"));
		const registrationId = await registered;
		const scope = await page.evaluate(async () => {
			const registration = await navigator.serviceWorker.getRegistration();
			return { scope: registration?.scope ?? "", scriptURL: registration?.active?.scriptURL ?? "" };
		});
		expect(scope).toEqual({ scope: `${origin}/`, scriptURL: `${origin}/sw.js` });
		const payload = JSON.stringify({ tag: "TASK-168", title: "ignored", body: "ignored", url: "/elsewhere" });
		await client.send("ServiceWorker.deliverPushMessage", { origin, registrationId, data: payload });
		await expect
			.poll(() => page.evaluate(() => (window as unknown as { pushMessages: unknown[] }).pushMessages))
			.toEqual([{ title: "ignored", body: "ignored", tag: "TASK-168" }]);

		const source = await workerSource(page, origin);
		const posted: unknown[] = [];
		const opened: string[] = [];
		const shown: Record<string, unknown>[] = [];
		const shownTitles: string[] = [];
		const focused: string[] = [];
		const clientFor = (url: string) => ({
			url,
			focus: async () => void focused.push(url),
			postMessage: (message: unknown) => void posted.push(message),
		});
		let closed = 0;
		const handlers = runWorker(
			source,
			[clientFor(`${origin}/projects`), clientFor(`${origin}/notifications`)],
			opened,
			shown,
			shownTitles,
		);
		let clickSettled: Promise<void> | undefined;
		handlers.get("notificationclick")!({
			notification: { close: async () => void closed++ },
			waitUntil: (promise) => void (clickSettled = promise),
		});
		await clickSettled;
		// The click closed the alert and focused the existing /notifications window.
		await expect.poll(() => focused).toEqual([`${origin}/notifications`]);
		expect(opened).toEqual([]);
		expect(closed).toBe(1);

		const openHandlers = runWorker(source, [clientFor(`${origin}/projects`)], opened, shown, shownTitles);
		openHandlers.get("notificationclick")!({
			notification: { close: async () => undefined },
			waitUntil: (promise) => void (clickSettled = promise),
		});
		await clickSettled;
		expect(opened).toEqual(["/notifications"]);

		// Title, body and tag follow the payload per field; blank or invalid fields fall back.
		const pushHandlers = runWorker(source, [clientFor(`${origin}/projects`)], opened, shown, shownTitles);
		const cases: { data: WorkerEvent["data"]; title: string; body: string; tag: string | null }[] = [
			{ data: undefined, title: "Forge", body: "New notification in Forge.", tag: null },
			{
				data: {
					json: () => {
						throw new Error("malformed");
					},
				},
				title: "Forge",
				body: "New notification in Forge.",
				tag: null,
			},
			{ data: { json: () => 42 }, title: "Forge", body: "New notification in Forge.", tag: null },
			{
				data: { json: () => ({ tag: "TASK-168" }) },
				title: "Forge",
				body: "New notification in Forge.",
				tag: "TASK-168",
			},
			{
				data: {
					json: () => ({
						tag: "TASK-169",
						title: "  TASK-169 — Useful browser push notifications  ",
						body: "   ",
						url: "/elsewhere",
					}),
				},
				title: "TASK-169 — Useful browser push notifications",
				body: "New notification in Forge.",
				tag: "TASK-169",
			},
		];
		for (const fixture of cases) {
			posted.length = 0;
			shown.length = 0;
			shownTitles.length = 0;
			let settled: Promise<void> | undefined;
			pushHandlers.get("push")!({ data: fixture.data, waitUntil: (promise) => void (settled = promise) });
			await settled;
			expect(posted).toEqual([{ title: fixture.title, body: fixture.body, tag: fixture.tag }]);
			expect(shownTitles).toEqual([fixture.title]);
			expect(shown).toHaveLength(1);
			expect(shown[0]).toMatchObject({
				body: fixture.body,
				badge: "/assets/notification-badge.png",
				data: { url: "/notifications" },
			});
			expect(shown[0]!["tag"]).toBe(fixture.tag ?? undefined);
		}
	} finally {
		await cdp.send("Fetch.disable").catch(() => undefined);
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

import { once } from "node:events";
import { createServer } from "node:http";

import { sleep } from "@forge/backend-infrastructure/sleep";
import { agentUpdatesCursorSchema } from "@forge/contracts/agents";
import Router from "@koa/router";
import { expect, test, vi } from "vitest";

import { AccessService } from "../auth/access-service.ts";
import { HttpApplication } from "../http/http-application.ts";
import { PreviewFrameStreams } from "../web-preview/frame-stream.ts";
import { WebPreviewState } from "../web-preview/preview-state.ts";
import { AgentRouter } from "./agent-router.ts";
import { StandaloneCapacityError, StandaloneRecoveryError, type IAgentService } from "./agent-service.ts";
import { AgentError } from "./errors.ts";

/** Minimal JPEG whose first start-of-frame marker declares the given dimensions. */
const jpegBase64 = (width: number, height: number): string =>
	Buffer.from([
		0xff,
		0xd8, // SOI
		0xff,
		0xc0,
		0x00,
		0x0b,
		0x08, // SOF0 with one component
		(height >> 8) & 0xff,
		height & 0xff,
		(width >> 8) & 0xff,
		width & 0xff,
		0x01,
		0x01,
		0x11,
		0x00,
		0xff,
		0xd9, // EOI
	]).toString("base64");

test("owner/origin validation, bounded inputs, safe failures and reconnectable SSE invalidations", async () => {
	const id = "123e4567-e89b-42d3-a456-426614174000";
	const view = {
		thread: {
			id,
			projectId: id,
			workspaceId: id,
			title: "Chat",
			createdAt: "2026-11-03T00:00:00.000Z",
			status: "idle" as const,
			turnId: "turn",
		},
		items: [],
		requests: [],
		truncated: false,
		performance: {
			turnId: "turn",
			outputTokens: 100,
			requestCount: 1,
			requestDurationMs: 5000,
			firstTokenLatencyMs: 1000,
			generationDurationMs: 4000,
			state: "complete" as const,
		},
	};
	let changed = () => {};
	const detach = vi.fn();
	const create = vi.fn<IAgentService["create"]>(async () => view);
	const archive = vi.fn<IAgentService["archive"]>(async () => {});
	const send = vi.fn<IAgentService["send"]>(async () => view);
	const viewPresence = vi.fn<IAgentService["viewPresence"]>(async () => {});
	const updates = vi.fn<IAgentService["updates"]>(async (_actor, _id, cursor) => {
		if (cursor !== undefined && !agentUpdatesCursorSchema.safeParse(cursor).success)
			throw new AgentError("invalid-request");
		return cursor === undefined
			? { kind: "snapshot" as const, cursor: `1:${id}:1:0`, view }
			: {
					kind: "delta" as const,
					base: cursor,
					cursor: `1:${id}:1:1`,
					metadata: { thread: view.thread, requests: [], truncated: view.truncated },
					removed: [],
					upserts: [],
				};
	});
	const previews = new WebPreviewState();
	const click = vi.fn(async () => {});
	const frames = new PreviewFrameStreams(
		previews,
		{
			open: async () => ({
				capture: async () => Buffer.from("fixture pixels"),
				captureSnapshot: async () => ({
					image: Buffer.from("fixture pixels"),
					width: 1280,
					height: 720,
					elements: [],
				}),
				click,
				close: async () => {},
			}),
			close: async () => {},
		},
		() => changed(),
	);
	const service: IAgentService = {
		archive,
		options: vi.fn(async () => ({ models: [], skills: [] })),
		files: vi.fn(async () => ["src/main.ts"]),
		create,
		send,
		list: async () => [
			{
				id,
				projectId: id,
				title: view.thread.title,
				createdAt: view.thread.createdAt,
				status: view.thread.status,
				working: false,
				attention: false,
			},
		],
		get: async () => view,
		updates,
		assertPreview: async (_actor, chatId, revision) => {
			if (chatId !== id || previews.view(chatId)?.revision !== revision) throw new AgentError("agent-not-found");
		},
		resume: async () => view,
		interrupt: async () => {
			throw new AgentError("agent-conflict", { cause: new Error("SECRET") });
		},
		reply: vi.fn(async () => view),
		viewPresence,
		subscribe: async (_actor, _id, listener) => {
			changed = listener;
			return detach;
		},
		shutdown: async () => {},
	};
	const router = new AgentRouter(service, sleep, frames);
	const server = createServer(
		new HttpApplication(
			{ create: () => new Router() },
			new AccessService({ owner: "owner", origin: "https://forge.example" }),
		)
			.create([router])
			.callback(),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No port");
	const request = (
		path: string,
		method = "GET",
		body?: unknown,
		user: string | null = "owner",
		origin = "https://forge.example",
	) =>
		fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
			method,
			headers: {
				...(user === null ? {} : { "x-webauth-user": user }),
				origin,
				"content-type": "application/json",
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	try {
		expect((await request(`projects/${id}/chats/${id}/archive`, "POST")).status).toBe(200);
		expect(archive).toHaveBeenCalledWith(expect.objectContaining({ username: "owner" }), id, id);
		expect(await (await request(`agents/${id}`)).json()).toEqual(view);
		const updatesPath = `agents/${id}/updates`;
		expect((await request(updatesPath, "GET", undefined, "other")).status).toBe(403);
		expect(await (await request(updatesPath)).json()).toEqual({ kind: "snapshot", cursor: `1:${id}:1:0`, view });
		expect((await request(`${updatesPath}?cursor=not-a-cursor`)).status).toBe(400);
		expect(updates).toHaveBeenLastCalledWith({ username: "owner" }, id, "not-a-cursor");
		expect(await (await request(`${updatesPath}?cursor=1%3A${id}%3A1%3A0`)).json()).toEqual({
			kind: "delta",
			base: `1:${id}:1:0`,
			cursor: `1:${id}:1:1`,
			metadata: { thread: view.thread, requests: [], truncated: view.truncated },
			removed: [],
			upserts: [],
		});
		expect(updates).toHaveBeenLastCalledWith({ username: "owner" }, id, `1:${id}:1:0`);
		view.performance.requestDurationMs = 0;
		expect((await request(`agents/${id}`)).status).toBe(500);
		view.performance.requestDurationMs = 5000;
		expect(await (await request(`agents/${id}/options`)).json()).toEqual({ models: [], skills: [] });
		expect(await (await request(`agents/${id}/files?query=main`)).json()).toEqual(["src/main.ts"]);
		expect(service.files).toHaveBeenCalledWith({ username: "owner" }, id, "main");
		expect((await request(`agents/${id}/files?query=${"x".repeat(501)}`)).status).toBe(400);
		expect((await request(`projects/${id}/agents`)).status).toBe(404);
		expect((await request(`projects/${id}/agents`, "POST", { title: "Chat" })).status).toBe(404);
		const chats = `projects/${id}/chats`;
		expect((await request(chats, "GET", undefined, "other")).status).toBe(403);
		expect(await (await request(chats)).json()).toEqual([
			{
				id,
				projectId: id,
				title: "Chat",
				createdAt: view.thread.createdAt,
				status: "idle",
				working: false,
				attention: false,
			},
		]);
		expect((await request(chats, "POST", { text: "Hello", providerId: id, title: "Injected" })).status).toBe(400);
		expect((await request(chats, "POST", { text: " Hello ", providerId: id })).status).toBe(201);
		expect(create).toHaveBeenLastCalledWith({ username: "owner" }, id, { text: "Hello", providerId: id });
		create.mockRejectedValueOnce(new StandaloneCapacityError(id, { id: "TASK-114", key: "TASK-114" }));
		const blocked = await request(chats, "POST", { text: "Hello", providerId: id });
		expect(blocked.status).toBe(409);
		expect(await blocked.json()).toEqual({
			error: "provider-capacity",
			providerId: id,
			blockingTicket: { id: "TASK-114", key: "TASK-114" },
		});
		create.mockRejectedValueOnce(new StandaloneRecoveryError(id, new Error("SECRET")));
		const recovery = await request(chats, "POST", { text: "Hello", providerId: id });
		expect(recovery.status).toBe(503);
		expect(await recovery.json()).toEqual({ error: "agent-unavailable", chatId: id });
		expect((await request(`agents/${id}/messages`, "POST", { text: "Hello", providerId: id })).status).toBe(400);
		expect((await request(`agents/${id}/messages`, "POST", { text: "Hello" })).status).toBe(200);
		expect(send).toHaveBeenLastCalledWith({ username: "owner" }, id, "Hello", {}, undefined);
		expect((await request(`agents/${id}/messages`, "POST", { text: "" })).status).toBe(400);
		// Standalone follow-ups may carry a marked screenshot with bounded regions.
		const feedbackFixture = {
			image: jpegBase64(8, 8),
			width: 8,
			height: 8,
			revision: 3,
			regions: [{ x: 0, y: 0, width: 4, height: 4, note: "Change this" }],
		};
		expect(
			(await request(`agents/${id}/messages`, "POST", { text: "  Hello  ", previewFeedback: feedbackFixture }))
				.status,
		).toBe(200);
		expect(send).toHaveBeenLastCalledWith({ username: "owner" }, id, "Hello", {}, feedbackFixture);
		expect(
			(await request(`agents/${id}/messages`, "POST", { text: "", previewFeedback: feedbackFixture })).status,
		).toBe(200);
		expect(send).toHaveBeenLastCalledWith({ username: "owner" }, id, "", {}, feedbackFixture);
		const oversizedRegion = { ...feedbackFixture, regions: [{ x: 6, y: 0, width: 4, height: 4, note: "n" }] };
		expect(
			(await request(`agents/${id}/messages`, "POST", { text: "Hello", previewFeedback: oversizedRegion }))
				.status,
		).toBe(400);
		const mismatchedDimensions = { ...feedbackFixture, width: 9 };
		expect(
			(await request(`agents/${id}/messages`, "POST", { text: "Hello", previewFeedback: mismatchedDimensions }))
				.status,
		).toBe(400);
		expect((await request(`agents/${id}/messages`, "POST", { text: "x".repeat(3 * 1024 * 1024) })).status).toBe(
			413,
		);
		expect(
			(await request(`agents/${id}/replies`, "POST", { requestId: "request" }, "owner", "https://evil.example"))
				.status,
		).toBe(403);
		const conflict = await request(`agents/${id}/interrupt`, "POST", {});
		expect(conflict.status).toBe(409);
		expect(await conflict.json()).toEqual({ error: "agent-conflict" });
		const presencePath = `agents/${id}/view-presence`;
		expect((await request(presencePath, "PUT", undefined, "other")).status).toBe(403);
		expect((await request(presencePath, "PUT", undefined, "owner", "https://evil.example")).status).toBe(403);
		for (const invalid of [
			{ viewId: "not-a-uuid", revision: 0, active: true },
			{ viewId: id, revision: -1, active: true },
			{ viewId: id, revision: 1.5, active: true },
			{ viewId: id, revision: 0 },
			{ viewId: id, revision: 0, active: "yes" },
			{ viewId: id, revision: 0, active: true, extra: 1 },
		]) {
			expect((await request(presencePath, "PUT", invalid)).status).toBe(400);
		}
		expect(
			(await request("agents/not-a-uuid/view-presence", "PUT", { viewId: id, revision: 0, active: true })).status,
		).toBe(400);
		const viewId = "123e4567-e89b-42d3-a456-426614174111";
		expect((await request(presencePath, "PUT", { viewId, revision: 0, active: true })).status).toBe(204);
		expect(viewPresence).toHaveBeenLastCalledWith({ username: "owner" }, id, { viewId, revision: 0, active: true });
		const response = await request(`agents/${id}/events`);
		expect(response.headers.get("content-type")).toContain("text/event-stream");
		const reader = response.body!.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toContain("data: changed");

		const preview = `agents/${id}/preview`;
		expect((await request(`${preview}/1/view`)).status).toBe(404);
		previews.request(id, "http://127.0.0.1/private-fixture");
		for (const route of ["view", "frames", "capture"]) {
			expect((await request(`${preview}/1/${route}`, "GET", undefined, "other")).status).toBe(403);
			expect((await request(`${preview}/1/${route}`, "GET", undefined, null)).status).toBe(403);
			expect((await request(`agents/123e4567-e89b-42d3-a456-426614174001/preview/1/${route}`)).status).toBe(404);
		}
		const viewer = await request(`${preview}/1/view`);
		expect(viewer.status).toBe(200);
		expect(viewer.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
		const html = await viewer.text();
		expect(html).toContain('src="frames"');
		expect(html).not.toContain("private-fixture");
		expect((await request(`agents/${id}`)).headers.get("content-security-policy")).toContain(
			"frame-ancestors 'none'",
		);
		const stream = await request(`${preview}/1/frames`);
		expect(stream.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		expect(stream.headers.get("content-type")).toContain("multipart/x-mixed-replace");
		expect(stream.headers.get("cache-control")).toBe("no-store");
		expect(stream.headers.get("x-accel-buffering")).toBe("no");
		const pixels = stream.body!.getReader();
		expect(new TextDecoder().decode((await pixels.read()).value)).toContain("fixture pixels");
		const point = { x: 0.25, y: 0.5 };
		const clickPath = `${preview}/1/click`;
		expect((await request(clickPath, "POST", point, "other")).status).toBe(403);
		expect((await request(clickPath, "POST", point, "owner", "https://evil.example")).status).toBe(403);
		for (const invalid of [
			{ x: 1, y: 0 },
			{ x: -0.1, y: 0 },
			{ x: 0, y: "0" },
			{ ...point, url: "http://localhost" },
		]) {
			expect((await request(clickPath, "POST", invalid)).status).toBe(400);
		}
		expect((await request(clickPath, "POST", point)).status).toBe(204);
		expect(click).toHaveBeenCalledExactlyOnceWith(point);
		expect(new TextDecoder().decode((await reader.read()).value)).toContain("data: changed");
		const captured = await request(`${preview}/1/capture`);
		expect(captured.status).toBe(200);
		expect(captured.headers.get("cache-control")).toBe("no-store");
		expect(captured.headers.get("content-type")).toContain("application/json");
		expect(await captured.json()).toEqual({
			image: Buffer.from("fixture pixels").toString("base64"),
			width: 1280,
			height: 720,
			elements: [],
		});
		previews.request(id, "http://localhost/replacement");
		frames.replace(id);
		expect((await request(clickPath, "POST", point)).status).toBe(404);
		expect((await pixels.read()).done).toBe(true);
		for (const route of ["view", "frames", "capture"]) {
			const stale = await request(`${preview}/1/${route}`);
			expect(stale.status).toBe(404);
			expect(stale.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
		}
		// The replacement revision serves its own snapshot once its session opens.
		await vi.waitFor(async () => {
			expect((await request(`${preview}/2/capture`)).status).toBe(200);
		});
		await reader.cancel();
	} finally {
		await router.close();
		await frames.close();
		server.closeAllConnections();
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
	expect(detach).toHaveBeenCalledOnce();
});

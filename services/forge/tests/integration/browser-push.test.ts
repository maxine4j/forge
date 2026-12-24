import { generateKeyPairSync, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { createLogger } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import Router from "@koa/router";
import { expect, test, vi } from "vitest";

import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import type { AgentThreadRecord } from "../../src/agents/types.ts";
import { AccessService } from "../../src/auth/access-service.ts";
import type { Actor } from "../../src/auth/types.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { PushDispatcher } from "../../src/push/push-dispatcher.ts";
import { PushRouter } from "../../src/push/push-router.ts";
import { PushStore } from "../../src/push/push-store.ts";
import type { IWebPushSender } from "../../src/push/web-push-sender.ts";
import { NotificationService } from "../../src/tickets/notification-service.ts";
import { NotificationStore } from "../../src/tickets/notification-store.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";
import { WorkspaceStore } from "../../src/workspaces/workspace-store.ts";

function subscriptionKeys() {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
	const point = Buffer.concat([
		Buffer.from([0x04]),
		Buffer.from(jwk.x, "base64url"),
		Buffer.from(jwk.y, "base64url"),
	]);
	return { p256dh: point.toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

const endpointOne = "https://fcm.googleapis.com/fcm/send/one";
const endpointTwo = "https://fcm.googleapis.com/fcm/send/two";

interface Harness {
	request: (path: string, method?: string, body?: unknown, origin?: string, user?: string) => Promise<Response>;
	store: PushStore;
	close: () => Promise<void>;
}

async function harness(origin: string, database: SqliteDatabase): Promise<Harness> {
	await database.initialize();
	const store = new PushStore(database);
	await store.initialize();
	const access = new AccessService({ owner: "owner", origin });
	const app = new HttpApplication({ create: () => new Router<{ actor: Actor }>() }, access);
	const server = createServer(app.create([new PushRouter(store, origin)]).callback());
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("No listener");
	return {
		store,
		request: (path, method = "GET", body, requestOrigin = origin, user = "owner") =>
			fetch(`http://127.0.0.1:${address.port}${path}`, {
				method,
				headers: { "x-webauth-user": user, origin: requestOrigin, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			}),
		close: async () => {
			server.close();
			await database.close();
		},
	};
}

test("serves the owner-only VAPID public key and hides it for insecure origins", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-browser-push-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	try {
		const { request, store, close } = await harness("https://forge.example", db);
		try {
			const config = await request("/api/notifications/push/config");
			expect(config.status).toBe(200);
			const body = (await config.json()) as { publicKey: string | null };
			expect(body.publicKey).toMatch(/^[A-Za-z0-9_-]+$/u);
			expect(body.publicKey).toBe((await store.keyPair()).publicKey);
			expect((await request("/api/notifications/push/config", "GET", undefined, undefined, "guest")).status).toBe(
				403,
			);
		} finally {
			await close();
		}
		const insecure = new SqliteDatabase(join(root, "insecure.sqlite"));
		try {
			const hidden = await harness("http://forge.test", insecure);
			try {
				const config = await hidden.request("/api/notifications/push/config");
				expect(config.status).toBe(200);
				expect(await config.json()).toEqual({ publicKey: null });
			} finally {
				await hidden.close();
			}
		} finally {
			await rm(root, { recursive: true, force: true });
		}
	} finally {
		await db.close().catch(() => {});
	}
});

test("enrolls, reports status and removes subscriptions idempotently per installation", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-browser-push-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	const { request, close } = await harness("https://forge.example", db);
	try {
		const enrolled = await request("/api/notifications/push/subscription", "PUT", {
			endpoint: endpointOne,
			keys: subscriptionKeys(),
		});
		expect(enrolled.status).toBe(204);
		expect(await enrolled.text()).toBe("");
		const enrolledAgain = await request("/api/notifications/push/subscription", "PUT", {
			endpoint: endpointOne,
			keys: subscriptionKeys(),
		});
		expect(enrolledAgain.status).toBe(204);
		const status = await request("/api/notifications/push/status", "POST", { endpoint: endpointOne });
		expect(status.status).toBe(200);
		expect(await status.json()).toEqual({ enabled: true });
		const other = await request("/api/notifications/push/subscription", "PUT", {
			endpoint: endpointTwo,
			keys: subscriptionKeys(),
		});
		expect(other.status).toBe(204);
		const removed = await request("/api/notifications/push/subscription", "DELETE", { endpoint: endpointOne });
		expect(removed.status).toBe(204);
		expect(
			await (await request("/api/notifications/push/status", "POST", { endpoint: endpointOne })).json(),
		).toEqual({ enabled: false });
		const removedAgain = await request("/api/notifications/push/subscription", "DELETE", { endpoint: endpointOne });
		expect(removedAgain.status).toBe(204);
		expect(
			await (await request("/api/notifications/push/status", "POST", { endpoint: endpointTwo })).json(),
		).toEqual({ enabled: true });
	} finally {
		await close();
		await rm(root, { recursive: true, force: true });
	}
});

test("rejects invalid endpoints, key material, cross-origin mutations and non-owner users", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-browser-push-"));
	const db = new SqliteDatabase(join(root, "forge.sqlite"));
	const { request, close } = await harness("https://forge.example", db);
	try {
		for (const endpoint of [
			"https://evil.example/fcm/send",
			"http://fcm.googleapis.com/send",
			"",
			"https://fcm.googleapis.com#x",
		]) {
			const response = await request("/api/notifications/push/subscription", "PUT", {
				endpoint,
				keys: subscriptionKeys(),
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({ error: "invalid-request" });
		}
		for (const body of [
			{ endpoint: endpointOne, keys: { ...subscriptionKeys(), auth: "x" } },
			{ endpoint: endpointOne, keys: { ...subscriptionKeys(), p256dh: "abc" } },
			{ endpoint: endpointOne },
			{ endpoint: 42 },
			{},
		]) {
			expect((await request("/api/notifications/push/subscription", "PUT", body)).status).toBe(400);
		}
		expect(
			(await request("/api/notifications/push/status", "POST", { endpoint: "https://evil.example/x" })).status,
		).toBe(400);
		expect(
			(await request("/api/notifications/push/subscription", "DELETE", { endpoint: "not an endpoint" })).status,
		).toBe(400);
		expect(
			(
				await request(
					"/api/notifications/push/status",
					"POST",
					{ endpoint: endpointOne },
					"https://elsewhere.example",
				)
			).status,
		).toBe(403);
		expect(
			(
				await request(
					"/api/notifications/push/subscription",
					"PUT",
					{ endpoint: endpointOne, keys: subscriptionKeys() },
					undefined,
					"guest",
				)
			).status,
		).toBe(403);
		expect(
			(await request("/api/notifications/push/status", "POST", { endpoint: endpointOne }, undefined, "guest"))
				.status,
		).toBe(403);
	} finally {
		await close();
		await rm(root, { recursive: true, force: true });
	}
});

test("preserves the VAPID key pair and subscriptions across restarts", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-browser-push-"));
	const path = join(root, "forge.sqlite");
	try {
		let active = await harness("https://forge.example", new SqliteDatabase(path));
		const config = await active.request("/api/notifications/push/config");
		const publicKey = ((await config.json()) as { publicKey: string | null }).publicKey;
		expect(publicKey).toMatch(/^[A-Za-z0-9_-]+$/u);
		const enrolled = await active.request("/api/notifications/push/subscription", "PUT", {
			endpoint: endpointOne,
			keys: subscriptionKeys(),
		});
		expect(enrolled.status).toBe(204);
		await active.close();
		active = await harness("https://forge.example", new SqliteDatabase(path));
		const reopened = await active.request("/api/notifications/push/config");
		expect(((await reopened.json()) as { publicKey: string | null }).publicKey).toBe(publicKey);
		expect(
			await (await active.request("/api/notifications/push/status", "POST", { endpoint: endpointOne })).json(),
		).toEqual({ enabled: true });
		expect(
			await (await active.request("/api/notifications/push/status", "POST", { endpoint: endpointTwo })).json(),
		).toEqual({ enabled: false });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

const endpointThree = "https://fcm.googleapis.com/fcm/send/three";
const silent = createLogger("BrowserPushTest", { write: () => {} });

interface DispatchHarness {
	db: SqliteDatabase;
	chats: AgentThreadStore;
	tickets: TicketStore;
	jobs: TicketWorkflowStore;
	metadata: NotificationStore;
	store: PushStore;
	feed: NotificationService;
	sent: { endpoint: string; payload: string }[];
	gate: Promise<void> | undefined;
	openGate: () => void;
	tick: () => Promise<void>;
	close: () => Promise<void>;
}

interface DispatchHarnessOptions {
	gatedSender?: boolean;
}

/** Real bell feed fixtures (NotificationStore, AgentThreadStore, NotificationService) over SQLite. */
async function dispatchHarness(options: DispatchHarnessOptions = {}): Promise<DispatchHarness> {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	const store = new PushStore(db);
	await store.initialize();
	const metadata = new NotificationStore(db, () => new Date("2026-12-12T00:00:00.000Z"));
	await metadata.initialize();
	const chats = new AgentThreadStore(db, metadata);
	await chats.initialize();
	const projects = new ProjectStore(db);
	await projects.initialize();
	await projects.insert({ id: projectId, name: "Project", status: "ready", createdAt: "2026-12-12T00:00:00.000Z" });
	const workspaces = new WorkspaceStore(db);
	await workspaces.initialize();
	await workspaces.insert({
		id: projectId,
		projectId,
		name: "Chat workspace",
		branch: `forge/workspace/${projectId}`,
		status: "ready",
		createdAt: "2026-12-12T00:00:00.000Z",
	});
	const tickets = new TicketStore(db);
	await tickets.initialize();
	const jobs = new TicketWorkflowStore(db, () => new Date("2026-12-12T00:00:00.000Z"), metadata);
	await jobs.initialize();
	const feed = new NotificationService(
		metadata,
		{
			listByIds: async (_actor, ids) => (await tickets.list(false)).filter((ticket) => ids.includes(ticket.id)),
		},
		{ listByIds: async () => [] },
		projects,
		{ get: async (id) => chats.get(id), pendingStandaloneRequests: () => chats.pendingStandaloneRequests() },
		new AccessService({ owner: "owner", origin: "https://forge.example" }),
	);
	await feed.initialize();
	const sent: { endpoint: string; payload: string }[] = [];
	const sender: IWebPushSender = {
		send: async (subscription, payload) => {
			sent.push({ endpoint: subscription.endpoint, payload });
			await gate;
			return "accepted";
		},
	};
	let gate: Promise<void> = Promise.resolve();
	let openGate = () => {};
	if (options.gatedSender) {
		let release = () => {};
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		openGate = release;
	}
	let wake = () => {};
	const sleep: ISleep = vi.fn(
		(_delayMs: number, signal?: AbortSignal) =>
			new Promise<void>((resolve) => {
				const done = () => {
					signal?.removeEventListener("abort", done);
					resolve();
				};
				wake = done;
				signal?.addEventListener("abort", done, { once: true });
			}),
	);
	const dispatcher = new PushDispatcher(feed, { username: "owner" }, store, sender, sleep, silent);
	dispatcher.start();
	let expected = 1;
	await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
	return {
		db,
		chats,
		tickets,
		jobs,
		metadata,
		store,
		feed,
		sent,
		gate: undefined,
		openGate,
		tick: async () => {
			wake();
			expected += 1;
			await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(expected));
		},
		close: async () => {
			await dispatcher.close();
			await db.close();
		},
	};
}

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const chatId = "123e4567-e89b-42d3-a456-426614174012";
const chatIdentity = { id: chatId, projectId, workspaceId: projectId, title: "Background chat" };

const chatRecord = (
	status: AgentThreadRecord["status"],
	requests: AgentThreadRecord["requests"],
): AgentThreadRecord => ({
	...chatIdentity,
	status,
	createdAt: "2026-12-12T00:00:00.000Z",
	requests,
});

test("dispatches new bell IDs to every installation with startup and enrollment baselines", async () => {
	const harness = await dispatchHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.store.subscribe("owner", { endpoint: endpointTwo, keys: subscriptionKeys() });
		await harness.tick();
		// The startup baseline never replays historical IDs.
		expect(harness.sent).toHaveLength(0);
		await harness.chats.insert(chatRecord("running", []));
		await harness.tick();
		expect(harness.sent).toHaveLength(0);
		await harness.chats.update(
			chatRecord("waiting", [{ id: "request-1", kind: "command", description: "Review", questions: [] }]),
		);
		const [entry] = await harness.feed.list({ username: "owner" });
		expect(entry?.id).toBeTruthy();
		await harness.tick();
		await vi.waitFor(() => expect(harness.sent).toHaveLength(2));
		expect(harness.sent.map((send) => send.endpoint).sort()).toEqual([endpointOne, endpointTwo].sort());
		for (const send of harness.sent)
			expect(JSON.parse(send.payload)).toEqual({
				tag: entry!.id,
				title: "Background chat",
				body: "Approval required",
				url: "/notifications",
			});
		// An unchanged snapshot sends nothing.
		await harness.tick();
		await harness.tick();
		expect(harness.sent).toHaveLength(2);
		// A later installation baselines the current feed instead of replaying it.
		await harness.store.subscribe("owner", { endpoint: endpointThree, keys: subscriptionKeys() });
		await harness.tick();
		expect(harness.sent).toHaveLength(2);
		// A recurring condition with a fresh ID sends again to every installation.
		await harness.chats.update(
			chatRecord("waiting", [{ id: "request-2", kind: "command", description: "Review", questions: [] }]),
		);
		await harness.tick();
		await vi.waitFor(() => expect(harness.sent).toHaveLength(5));
		// Removals send nothing.
		await harness.chats.update(chatRecord("running", []));
		await harness.tick();
		expect(harness.sent).toHaveLength(5);
	} finally {
		await harness.close();
	}
});

test("dispatches a ticket plan review and a standalone chat approval with preview copy", async () => {
	const harness = await dispatchHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.tick();
		// The startup baseline never replays historical IDs.
		expect(harness.sent).toHaveLength(0);
		const ticket = await harness.tickets.insert(
			{ projectId, title: "Useful browser push notifications", description: "" },
			"2026-12-12T00:00:00.000Z",
		);
		await harness.tickets.move(ticket.id, { status: "in-progress" });
		await harness.jobs.save({
			ticketId: ticket.id,
			phase: "planning",
			state: "idle",
			plan: { revision: 1, text: "Private plan text stays in Forge." },
			mergeAttempts: 0,
		});
		await harness.chats.insert(chatRecord("running", []));
		await harness.chats.update(
			chatRecord("waiting", [{ id: "request-1", kind: "command", description: "Approve", questions: [] }]),
		);
		await harness.tick();
		await vi.waitFor(() => expect(harness.sent).toHaveLength(2));
		const feed = await harness.feed.list({ username: "owner" });
		const plan = feed.find((item) => item.kind === "plan");
		const chat = feed.find((item) => item.kind === "chat-request");
		expect(plan?.id).toBeTruthy();
		expect(chat?.id).toBeTruthy();
		const payloads = harness.sent.map((send) => JSON.parse(send.payload));
		expect(payloads).toContainEqual({
			tag: plan!.id,
			title: `${ticket.id} — Useful browser push notifications`,
			body: "Plan ready for review",
			url: "/notifications",
		});
		expect(payloads).toContainEqual({
			tag: chat!.id,
			title: "Background chat",
			body: "Approval required",
			url: "/notifications",
		});
	} finally {
		await harness.close();
	}
});

test("drains an in-flight dispatch on shutdown and stops dispatching afterwards", async () => {
	const harness = await dispatchHarness({ gatedSender: true });
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.tick();
		await harness.chats.insert(chatRecord("running", []));
		await harness.chats.update(
			chatRecord("waiting", [{ id: "request-1", kind: "command", description: "Review", questions: [] }]),
		);
		await harness.tick();
		await vi.waitFor(() => expect(harness.sent).toHaveLength(1));
		const closing = harness.close();
		harness.openGate();
		await closing;
		expect(harness.sent).toHaveLength(1);
		harness.openGate();
		await new Promise((resolve) => setImmediate(resolve));
		expect(harness.sent).toHaveLength(1);
	} finally {
		harness.openGate();
		await harness.close();
	}
});

test("dispatches one push per installation for each delivered chat completion and never for suppressed ones", async () => {
	const harness = await dispatchHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.store.subscribe("owner", { endpoint: endpointTwo, keys: subscriptionKeys() });
		await harness.tick();
		// The startup baseline never replays historical IDs.
		expect(harness.sent).toHaveLength(0);
		await harness.chats.insert(chatRecord("running", []));
		// A suppressed decision records no excerpt and stays out of the bell and push.
		await harness.metadata.recordChatCompletion(chatId, "turn-1", "2026-12-12T00:00:00.000Z", { kind: "suppress" });
		await harness.tick();
		expect(harness.sent).toHaveLength(0);
		expect(await harness.feed.list({ username: "owner" })).toEqual([]);
		await harness.metadata.recordChatCompletion(chatId, "turn-2", "2026-12-12T01:00:00.000Z", { kind: "deliver" });
		await harness.tick();
		await vi.waitFor(() => expect(harness.sent).toHaveLength(2));
		expect(harness.sent.map((send) => send.endpoint).sort()).toEqual([endpointOne, endpointTwo].sort());
		const cards = await harness.feed.list({ username: "owner" });
		expect(cards).toEqual([
			{
				id: expect.any(String),
				at: "2026-12-12T01:00:00.000Z",
				kind: "chat-completed",
				projectId,
				chatId,
				projectName: "Project",
				title: "Background chat",
				excerpt: "Response complete",
			},
		]);
		for (const send of harness.sent)
			expect(JSON.parse(send.payload)).toEqual({
				tag: cards[0]!.id,
				title: "Project — Background chat",
				body: "Response complete",
				url: "/notifications",
			});
		// A duplicate signal for the same turn keeps the original decision.
		await harness.metadata.recordChatCompletion(chatId, "turn-1", "2026-12-12T02:00:00.000Z", { kind: "deliver" });
		await harness.metadata.recordChatCompletion(chatId, "turn-2", "2026-12-12T02:00:00.000Z", {
			kind: "deliver",
			excerpt: "Duplicate",
		});
		await harness.tick();
		expect(harness.sent).toHaveLength(2);
		expect(await harness.feed.list({ username: "owner" })).toEqual(cards);
		await harness.feed.archive({ username: "owner" }, cards[0]!.id);
		await harness.metadata.recordChatCompletion(chatId, "turn-2", "2026-12-12T02:30:00.000Z", { kind: "deliver" });
		await harness.metadata.recordChatCompletion(chatId, "archived-before-refresh", "2026-12-12T02:45:00.000Z", {
			kind: "deliver",
		});
		const [unseen] = await harness.feed.list({ username: "owner" });
		await harness.feed.archive({ username: "owner" }, unseen!.id);
		await harness.tick();
		expect(harness.sent).toHaveLength(2);
		expect(await harness.feed.list({ username: "owner" })).toEqual([]);
		// A later successful turn is a separate occurrence.
		await harness.metadata.recordChatCompletion(chatId, "turn-3", "2026-12-12T03:00:00.000Z", {
			kind: "deliver",
			excerpt: "Follow-up completed.",
		});
		await harness.tick();
		await vi.waitFor(() => expect(harness.sent).toHaveLength(4));
		const completed = (await harness.feed.list({ username: "owner" })).filter(
			(item) => item.kind === "chat-completed",
		);
		expect(completed.map((item) => item.excerpt)).toEqual(["Follow-up completed."]);
		expect(
			harness.sent
				.slice(2)
				.map((send) => send.endpoint)
				.sort(),
		).toEqual([endpointOne, endpointTwo].sort());
		await harness.tick();
		expect(harness.sent).toHaveLength(4);
	} finally {
		await harness.close();
	}
});

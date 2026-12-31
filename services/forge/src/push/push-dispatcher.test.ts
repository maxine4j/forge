import { generateKeyPairSync, randomBytes } from "node:crypto";

import { createLogger } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { AgentRequest } from "@forge/contracts/agents";
import type { TicketNotification } from "@forge/contracts/tickets";
import { expect, test, vi } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { PushDispatcher, pushPayload, type INotificationFeed } from "./push-dispatcher.ts";
import { PushStore } from "./push-store.ts";
import type { IWebPushSender, PushDeliveryOutcome, PushSubscription } from "./web-push-sender.ts";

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
const silent = createLogger("PushDispatcherTest", { write: () => {} });

interface Harness {
	db: SqliteDatabase;
	store: PushStore;
	items: TicketNotification[];
	failFeed: () => void;
	feedReads: () => number;
	sent: { endpoint: string; payload: string }[];
	outcome: (subscription: PushSubscription) => PushDeliveryOutcome;
	gate: Promise<void> | undefined;
	openGate: () => void;
	maxConcurrent: () => number;
	concurrent: () => number;
	dispatcher: PushDispatcher;
	start: () => Promise<void>;
	tick: () => Promise<void>;
	endpoints: () => Promise<string[]>;
	close: () => Promise<void>;
}

interface HarnessOptions {
	gatedSender?: boolean;
}

const fixtureAt = "2026-12-12T00:00:00.000Z";
const chatProjectId = "123e4567-e89b-42d3-a456-426614174000";
const chatThreadId = "123e4567-e89b-42d3-a456-426614174012";

/** Minimal ticket workflow bell entry; the dispatcher only reads identity and copy fields. */
const ticketEntry = (
	id: string,
	kind: "plan" | "review" | "recovery" | "request",
	request?: AgentRequest,
	title = "Useful browser push notifications",
): TicketNotification => ({
	id,
	at: fixtureAt,
	kind,
	ticket: {
		id: "TASK-195",
		projectId: null,
		title,
		description: "",
		status: "in-progress",
		priority: "P3",
		createdAt: fixtureAt,
	},
	workflow: { ticketId: "TASK-195", phase: "planning", state: "idle", mergeAttempts: 0 },
	...(request ? { request } : {}),
});

const chatEntry = (id: string, title: string, request: AgentRequest): TicketNotification => ({
	id,
	at: fixtureAt,
	kind: "chat-request",
	projectId: chatProjectId,
	chatId: chatThreadId,
	title,
	request,
});

const agentRequestFixture = (kind: AgentRequest["kind"]): AgentRequest => ({
	id: "request-1",
	kind,
	description: "Private request details stay in Forge.",
	questions: [],
});

async function createHarness(options: HarnessOptions = {}): Promise<Harness> {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	const store = new PushStore(db);
	await store.initialize();
	const actor = { username: "owner" };
	const items: TicketNotification[] = [];
	let feedFail = false;
	const feed: INotificationFeed = {
		list: vi.fn(async () => {
			if (feedFail) throw new Error("feed unavailable");
			return [...items];
		}),
	};
	const sent: { endpoint: string; payload: string }[] = [];
	const outcome = { current: (_subscription: PushSubscription): PushDeliveryOutcome => "accepted" };
	let gate: Promise<void> | undefined;
	let openGate = () => {};
	if (options.gatedSender) {
		let release = () => {};
		gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		openGate = release;
	}
	let concurrent = 0;
	let maxConcurrent = 0;
	const sender: IWebPushSender = {
		send: async (subscription, payload) => {
			sent.push({ endpoint: subscription.endpoint, payload });
			concurrent += 1;
			maxConcurrent = Math.max(maxConcurrent, concurrent);
			try {
				await gate;
			} finally {
				concurrent -= 1;
			}
			return outcome.current(subscription);
		},
	};
	let wake = () => {};
	const sleep: ISleep = vi.fn(async (_delayMs: number, signal?: AbortSignal) => {
		await new Promise<void>((resolve) => {
			const done = () => {
				signal?.removeEventListener("abort", done);
				resolve();
			};
			wake = done;
			signal?.addEventListener("abort", done, { once: true });
		});
	});
	const dispatcher = new PushDispatcher(feed, actor, store, sender, sleep, silent);
	let expected = 0;
	const start = async () => {
		dispatcher.start();
		await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(1));
		expected = 1;
	};
	return {
		db,
		store,
		items,
		failFeed: () => {
			feedFail = !feedFail;
		},
		feedReads: () => (feed.list as unknown as ReturnType<typeof vi.fn>).mock.calls.length,
		sent,
		get outcome() {
			return outcome.current;
		},
		set outcome(value) {
			outcome.current = value;
		},
		get gate() {
			return gate;
		},
		openGate,
		maxConcurrent: () => maxConcurrent,
		concurrent: () => concurrent,
		dispatcher,
		start,
		tick: async () => {
			wake();
			expected += 1;
			await vi.waitFor(() => expect(sleep).toHaveBeenCalledTimes(expected));
		},
		endpoints: async () => (await store.list(actor.username)).map((subscription) => subscription.endpoint),
		close: async () => {
			await dispatcher.close();
			await db.close();
		},
	};
}

const settledSends = async (harness: Harness, count: number) => {
	await vi.waitFor(() => expect(harness.sent.length).toBe(count));
};

test("formats the preview copy for every feed condition", () => {
	const ticketTitle = "TASK-195 — Useful browser push notifications";
	const cases: [notification: TicketNotification, title: string, body: string][] = [
		[ticketEntry("42", "plan"), ticketTitle, "Plan ready for review"],
		[ticketEntry("42", "review"), ticketTitle, "Implementation ready for review"],
		[ticketEntry("42", "recovery"), ticketTitle, "Task needs attention"],
		[ticketEntry("42", "request", agentRequestFixture("input")), ticketTitle, "Feedback required"],
		[ticketEntry("42", "request", agentRequestFixture("command")), ticketTitle, "Approval required"],
		[ticketEntry("42", "request", agentRequestFixture("file")), ticketTitle, "Approval required"],
		[ticketEntry("42", "request"), ticketTitle, "Response required"],
		[chatEntry("42", "Background chat", agentRequestFixture("input")), "Background chat", "Feedback required"],
		[chatEntry("42", "Background chat", agentRequestFixture("command")), "Background chat", "Approval required"],
		[chatEntry("42", "Background chat", agentRequestFixture("file")), "Background chat", "Approval required"],
		[chatEntry("42", "", agentRequestFixture("input")), "Forge chat", "Feedback required"],
		[chatEntry("42", "   ", agentRequestFixture("command")), "Forge chat", "Approval required"],
		[
			{
				id: "42",
				at: "2026-01-01T00:00:00.000Z",
				kind: "chat-completed",
				projectId: "forge",
				projectName: "Forge",
				chatId: "chat",
				title: "Background chat",
				excerpt: "**Done**\n\n- First step\n- Second step",
			},
			"Forge — Background chat",
			"**Done** - First step - Second step",
		],
	];
	for (const [notification, title, body] of cases)
		expect(pushPayload(notification)).toBe(JSON.stringify({ tag: "42", title, body, url: "/notifications" }));
});

test("baselines startup and enrollment, fans new IDs out and preserves idempotent upserts", async () => {
	const harness = await createHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.start();
		// The startup baseline never replays historical IDs.
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 1);
		expect(harness.sent[0]).toEqual({ endpoint: endpointOne, payload: pushPayload(ticketEntry("1", "plan")) });
		// An unchanged snapshot sends nothing.
		await harness.tick();
		await harness.tick();
		expect(harness.sent).toHaveLength(1);
		// A new installation baselines the current feed instead of replaying it.
		await harness.store.subscribe("owner", { endpoint: endpointTwo, keys: subscriptionKeys() });
		await harness.tick();
		expect(harness.sent).toHaveLength(1);
		// New IDs fan out to every enabled installation.
		harness.items.push(ticketEntry("2", "plan"));
		await harness.tick();
		await settledSends(harness, 3);
		expect(
			harness.sent
				.slice(1)
				.map((send) => send.endpoint)
				.sort(),
		).toEqual([endpointOne, endpointTwo]);
		// An idempotent upsert keeps the installation's baseline.
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.tick();
		expect(harness.sent).toHaveLength(3);
	} finally {
		await harness.close();
	}
});

test("skips feed reads while no installation exists and baselines the first enrollment", async () => {
	const harness = await createHarness();
	try {
		await harness.start();
		await harness.tick();
		await harness.tick();
		expect(harness.feedReads()).toBe(0);
		expect(harness.sent).toHaveLength(0);
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.tick();
		expect(harness.feedReads()).toBe(1);
		expect(harness.sent).toHaveLength(0);
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 1);
	} finally {
		await harness.close();
	}
});

test("retains the last successful snapshot across feed read failures", async () => {
	const harness = await createHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.start();
		harness.failFeed();
		await harness.tick();
		expect(harness.sent).toHaveLength(0);
		harness.failFeed();
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 1);
		// The failed read did not corrupt the baseline.
		harness.failFeed();
		await harness.tick();
		expect(harness.sent).toHaveLength(1);
	} finally {
		await harness.close();
	}
});

test("sends again when a condition recurs with a fresh ID and nothing on removals", async () => {
	const harness = await createHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.start();
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 1);
		// Removals send nothing.
		harness.items.splice(0, harness.items.length, ...harness.items.filter((item) => item.id !== "1"));
		await harness.tick();
		expect(harness.sent).toHaveLength(1);
		// A recurring condition with a fresh ID sends again.
		harness.items.push(ticketEntry("2", "plan"));
		await harness.tick();
		await settledSends(harness, 2);
		expect(harness.sent[1]?.payload).toBe(pushPayload(ticketEntry("2", "plan")));
	} finally {
		await harness.close();
	}
});

test("sends nothing when a title changes under the same occurrence ID", async () => {
	const harness = await createHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.start();
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 1);
		// An edited ticket title keeps the occurrence ID, so no duplicate is sent.
		harness.items[0] = ticketEntry("1", "plan", undefined, "Renamed ticket");
		await harness.tick();
		await harness.tick();
		expect(harness.sent).toHaveLength(1);
	} finally {
		await harness.close();
	}
});

test("rechecks membership so queued sends skip disabled installations", async () => {
	const harness = await createHarness({ gatedSender: true });
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.store.subscribe("owner", { endpoint: endpointTwo, keys: subscriptionKeys() });
		await harness.start();
		for (const id of ["1", "2", "3", "4", "5", "6"]) harness.items.push(ticketEntry(id, "plan"));
		await harness.tick();
		await settledSends(harness, 4);
		expect(harness.maxConcurrent()).toBeLessThanOrEqual(4);
		// Disabling one installation while sends are queued only stops its remaining work.
		await harness.store.remove("owner", endpointOne);
		harness.openGate();
		await settledSends(harness, 10);
		await vi.waitFor(() => expect(harness.sent.filter((send) => send.endpoint === endpointOne)).toHaveLength(4));
		expect(harness.sent.filter((send) => send.endpoint === endpointTwo)).toHaveLength(6);
	} finally {
		harness.openGate();
		await harness.close();
	}
});

test("bounds concurrent dispatch at four sends", async () => {
	const harness = await createHarness({ gatedSender: true });
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.start();
		for (let index = 1; index <= 12; index += 1) harness.items.push(ticketEntry(`${index}`, "plan"));
		await harness.tick();
		await settledSends(harness, 4);
		expect(harness.maxConcurrent()).toBe(4);
		harness.openGate();
		await settledSends(harness, 12);
		expect(harness.maxConcurrent()).toBe(4);
	} finally {
		harness.openGate();
		await harness.close();
	}
});

test("removes an expired subscription only while the sent version is current", async () => {
	const harness = await createHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.store.subscribe("owner", { endpoint: endpointTwo, keys: subscriptionKeys() });
		harness.outcome = (subscription) => (subscription.endpoint === endpointOne ? "expired" : "accepted");
		await harness.start();
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 2);
		expect(await harness.endpoints()).toEqual([endpointTwo]);
	} finally {
		await harness.close();
	}
});

test("keeps a replaced subscription when its stale send expires", async () => {
	const harness = await createHarness({ gatedSender: true });
	try {
		const original = subscriptionKeys();
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: original });
		await harness.start();
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 1);
		// The owner replaces the installation while its send is in flight.
		const replacement = subscriptionKeys();
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: replacement });
		harness.openGate();
		await vi.waitFor(() => expect(harness.concurrent()).toBe(0));
		expect(await harness.endpoints()).toEqual([endpointOne]);
		expect((await harness.store.list("owner"))[0]?.keys).toEqual(replacement);
	} finally {
		harness.openGate();
		await harness.close();
	}
});

test("keeps subscriptions after provider failures and continues later delivery", async () => {
	const harness = await createHarness();
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		harness.outcome = () => "failed";
		await harness.start();
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 1);
		expect(await harness.endpoints()).toEqual([endpointOne]);
		harness.outcome = () => "accepted";
		harness.items.push(ticketEntry("2", "plan"));
		await harness.tick();
		await settledSends(harness, 2);
		expect(await harness.endpoints()).toEqual([endpointOne]);
	} finally {
		await harness.close();
	}
});

test("drains an in-flight send on shutdown and stops dispatching afterwards", async () => {
	const harness = await createHarness({ gatedSender: true });
	try {
		await harness.store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await harness.start();
		harness.items.push(ticketEntry("1", "plan"));
		await harness.tick();
		await settledSends(harness, 1);
		const closing = harness.close();
		harness.openGate();
		await closing;
		expect(harness.sent).toHaveLength(1);
		harness.items.push(ticketEntry("2", "plan"));
		await new Promise((resolve) => setImmediate(resolve));
		expect(harness.sent).toHaveLength(1);
	} finally {
		harness.openGate();
		await harness.close();
	}
});

import type { LiveTopic } from "@forge/contracts";
import type { DockerOverview, DockerOperation } from "@forge/contracts/docker";
import { defaultForgeSettings } from "@forge/contracts/settings";
import {
	archivedPageQuerySchema,
	createTicketSchema,
	defaultBoardSettings,
	ticketPrioritySchema,
	type Epic,
	type TicketWorkflow,
	type TicketNotification,
} from "@forge/contracts/tickets";
import { expect, test } from "@playwright/test";
import type { Locator, Page, Route, WebSocketRoute } from "@playwright/test";

import { costFixture, phaseFixtures } from "../dev/cost-fixture.ts";
import { historyFixture, projectPhases } from "../dev/history-fixture.ts";
import { expectChatTable, serveChatTableUpdates } from "./chat-table-fixture.ts";
import { chooseDropdown, expectDropdownValue } from "./dropdown-helpers.ts";
import { expectToastPlacement } from "./toast-placement.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const referenceProjectId = "123e4567-e89b-42d3-a456-426614174001";
const localAgentId = "123e4567-e89b-42d3-a456-426614174999";
const boardPath = "/projects/forge/board";
const backlogPath = "/projects/forge/backlog";
const createdAt = "2026-11-03T00:00:00.000Z";

async function mockLiveUpdates(page: Page) {
	let socket: WebSocketRoute | undefined;
	await page.routeWebSocket("**/api/live", (connection) => {
		socket = connection;
	});
	return async (...topics: LiveTopic[]) => {
		await expect.poll(() => Boolean(socket)).toBe(true);
		socket!.send(JSON.stringify(topics));
	};
}

test("keeps the board idle until a WebSocket change and catches up on reconnect", async ({ page }) => {
	let socket: WebSocketRoute | undefined;
	let connections = 0;
	let reads = 0;
	await page.routeWebSocket("**/api/live", (connection) => {
		socket = connection;
		connections++;
	});
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/api/tickets") reads++;
	});
	await page.clock.install();
	const fixture = await setup(page);
	await expect(page.getByText("First task", { exact: true })).toBeVisible();
	await expect.poll(() => connections).toBe(1);
	await page.clock.runFor(1000);
	await expect(page.getByText("First task", { exact: true })).toBeVisible();
	const initialReads = reads;
	await page.clock.runFor(10_000);
	expect(reads).toBe(initialReads);

	fixture.setTitle("Updated over WebSocket");
	socket!.send(JSON.stringify(["board", "workflow"]));
	await expect(page.getByText("Updated over WebSocket", { exact: true })).toBeVisible();
	expect(reads).toBe(initialReads + 1);

	fixture.setTitle("Updated during disconnect");
	await socket!.close();
	await page.clock.runFor(5000);
	await expect.poll(() => connections).toBe(2);
	await expect(page.getByText("Updated during disconnect", { exact: true })).toBeVisible();
});

test("backs off disconnected board reads and catches up on return to the foreground", async ({ page }) => {
	await page.clock.install();
	await page.routeWebSocket("**/api/live", (socket) => socket.close());
	let reads = 0;
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/api/tickets") reads++;
	});
	const fixture = await setup(page);
	await expect(page.getByText("First task", { exact: true })).toBeVisible();
	const initial = reads;
	await page.clock.fastForward(10_000);
	expect(reads).toBe(initial);
	fixture.setTitle("Updated by fallback");
	await page.clock.fastForward(11_000);
	await expect(page.getByText("Updated by fallback", { exact: true })).toBeVisible();
	expect(reads).toBe(initial + 1);
	const visibility = (value: string) => {
		Object.defineProperty(document, "visibilityState", { configurable: true, value });
		document.dispatchEvent(new Event("visibilitychange"));
	};
	await page.evaluate(visibility, "hidden");
	fixture.setTitle("Updated in background");
	await page.clock.fastForward(21_000);
	expect(reads).toBe(initial + 1);
	await page.evaluate(visibility, "visible");
	await expect(page.getByText("Updated in background", { exact: true })).toBeVisible();
	expect(reads).toBe(initial + 2);
});

test("ticket diff direct link and section selection preserve navigation", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await setup(page);
	const preview = {
		kind: "text",
		hunks: [{ header: "@@ -1 +1 @@", lines: [{ kind: "addition", text: "committed line", new: 1 }] }],
	};
	await page.route("**/api/tickets/TASK-1/diff", (route) =>
		route.fulfill({
			json: {
				status: "ready",
				branch: "ticket/one",
				baseSha: "a".repeat(40),
				head: "b".repeat(40),
				committed: {
					status: "available",
					truncated: false,
					files: [
						{ path: "file.txt", status: "M", preview },
						...Array.from({ length: 35 }, (_, index) => ({
							path: `src/file-${index}.txt`,
							status: "A",
							preview: { kind: "empty" },
						})),
					],
				},
				staged: {
					status: "available",
					truncated: false,
					files: [{ path: "file.txt", status: "M", preview: { kind: "binary" } }],
				},
			},
		}),
	);
	await page.goto(`${boardPath}?ticket=TASK-1&tab=diff`);
	const dialog = page.getByRole("dialog").filter({ has: page.getByRole("tab", { name: "Diff" }) });
	await expect(dialog.getByRole("tab", { name: "Diff" })).toHaveAttribute("aria-selected", "true");
	await expect(dialog.getByText("committed line")).toBeVisible();
	await expect(dialog.getByText(/merge base|ticket\/one/)).toHaveCount(0);
	await expect(dialog.getByText(/Binary content/)).toBeVisible();
	await dialog
		.locator("section > section")
		.filter({ has: page.getByRole("heading", { name: "Staged" }) })
		.getByRole("button", { name: /file.txt/ })
		.click();
	await expect(dialog.getByText(/Binary content/)).toBeInViewport();
	await expect(dialog.getByRole("tab", { name: "Diff" })).toBeInViewport();
	await expect(dialog.getByRole("button", { name: "Close ticket" })).toBeInViewport();
	await dialog.getByRole("tab", { name: "Details" }).click();
	await page.goBack();
	await expect(dialog.getByRole("tab", { name: "Diff" })).toHaveAttribute("aria-selected", "true");
	await page.goForward();
	await expect(dialog.getByRole("tab", { name: "Details" })).toHaveAttribute("aria-selected", "true");
	await page.keyboard.press("Escape");
	await expect(dialog).not.toBeVisible();
});

test("ticket diff ignores a delayed response after switching tickets", async ({ page }) => {
	await setup(page);
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/tickets/TASK-1/diff", async (route) => {
		await pending;
		await route.fulfill({ json: { status: "unavailable", reason: "git-unavailable" } }).catch(() => {});
	});
	await page.route("**/api/tickets/TASK-2/diff", (route) =>
		route.fulfill({ json: { status: "unavailable", reason: "no-branch" } }),
	);
	await page.goto(`${boardPath}?ticket=TASK-1&tab=diff`);
	await expect(page.getByRole("status", { name: "Loading diff" })).toHaveText("Loading diff…");
	await expect(page.getByRole("tabpanel", { name: "Diff" }).locator(".skeleton-panel").first()).toBeVisible();
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "TASK-2 Second task", exact: true }).click();
	await page.getByRole("tab", { name: "Diff" }).click();
	await expect(page.getByText("No ticket branch available.")).toBeVisible();
	release();
	await expect(page.getByText("Comparison unavailable.")).not.toBeVisible();
});

test("done ticket diff tab renders the squashed merge commit against its parent", async ({ page }) => {
	await setup(page);
	const preview = {
		kind: "text",
		hunks: [{ header: "@@ -1 +1 @@", lines: [{ kind: "addition", text: "+squashed change", new: 1 }] }],
	};
	await page.route("**/api/tickets/TASK-2/diff", (route) =>
		route.fulfill({
			json: {
				status: "ready",
				branch: null,
				baseSha: "b".repeat(40),
				head: "a".repeat(40),
				committed: {
					status: "available",
					truncated: false,
					files: [{ path: "src/index.ts", status: "M", preview }],
				},
			},
		}),
	);
	await page.goto(`${boardPath}?ticket=TASK-2&tab=diff`);
	const dialog = page.getByRole("dialog").filter({ has: page.getByRole("tab", { name: "Diff" }) });
	await expect(dialog.getByRole("tab", { name: "Diff" })).toHaveAttribute("aria-selected", "true");
	await expect(dialog.getByText("Squash-merged commit vs its parent")).toHaveCount(0);
	await expect(dialog.getByText("squashed change")).toBeVisible();
});

test("ticket diff distinguishes unavailable, missing, empty and incomplete results", async ({ page }) => {
	await setup(page);
	let response: unknown = { status: "unavailable", reason: "no-branch" };
	await page.route("**/api/tickets/TASK-1/diff", (route) => route.fulfill({ json: response }));
	const open = async () => page.goto(`${boardPath}?ticket=TASK-1&tab=diff`);
	await open();
	await expect(page.getByText("No ticket branch available.")).toBeVisible();
	response = { status: "unavailable", reason: "git-unavailable" };
	await open();
	await expect(page.getByText("Comparison unavailable.")).toBeVisible();
	response = {
		status: "ready",
		branch: "ticket/one",
		baseSha: "a".repeat(40),
		head: "b".repeat(40),
		committed: { status: "available", files: [], truncated: false },
	};
	await open();
	await expect(page.getByText("No changes to show.")).toBeVisible();
	response = {
		status: "ready",
		branch: "ticket/one",
		baseSha: "a".repeat(40),
		head: "b".repeat(40),
		committed: {
			status: "available",
			files: [{ path: "large.txt", status: "M", preview: { kind: "truncated", hunks: [] } }],
			truncated: true,
		},
		staged: { status: "unavailable" },
	};
	await open();
	await expect(page.getByText("File list incomplete.")).toBeVisible();
	await expect(page.getByText("Patch incomplete.")).toBeVisible();
	await expect(page.getByText("Section unavailable.")).toBeVisible();
});

test("project Board shows and refreshes the remaining OpenAI weekly allowance", async ({ page }) => {
	await page.clock.install();
	await setup(page);
	let usedPercent = 25;
	let unavailable = false;
	const initial = Promise.withResolvers<void>();
	await page.route("**/api/costs", async (route) => {
		await initial.promise;
		return unavailable
			? route.fulfill({ status: 503 })
			: route.fulfill({
					json: {
						limits: {
							windows: [
								{ bucketId: "codex", bucket: "Codex", minutes: 300, usedPercent: 5 },
								{ bucketId: "other", bucket: "Other", minutes: 10080, usedPercent: 90 },
								{ bucketId: "codex", bucket: "Codex", minutes: 10080, usedPercent },
							],
						},
					},
				});
	});
	await page.goto(boardPath);
	const bar = page.getByRole("progressbar", { name: "OpenAI weekly limit remaining" });
	const settings = page.getByRole("button", { name: "Board settings", exact: true });
	try {
		await expect(page.locator(".board-weekly-limit")).toContainText("remaining");
		await expect(page.locator(".board-weekly-limit span[aria-hidden='true']")).toHaveText("remaining");
		await expect(bar).toBeVisible();
		await expect(bar).not.toHaveAttribute("value");
	} finally {
		initial.resolve();
	}
	await expect(bar).toHaveAttribute("value", "75");
	await expect(page.getByText("75% remaining", { exact: true })).toBeVisible();
	const bounds = (await bar.boundingBox())!;
	expect(bounds.x + bounds.width).toBeLessThan((await settings.boundingBox())!.x);

	usedPercent = 100;
	await page.clock.fastForward(300_000);
	await expect(bar).toHaveAttribute("value", "0");
	usedPercent = 0;
	await page.clock.fastForward(300_000);
	await expect(bar).toHaveAttribute("value", "100");
	await page.setViewportSize({ width: 390, height: 800 });
	await expect(bar).toBeInViewport();
	await expect(settings).toBeInViewport();

	unavailable = true;
	await page.clock.fastForward(300_000);
	await expect(bar).toHaveCount(0);
	await expect(page.locator(".board-weekly-limit")).toContainText("Unavailable");
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(page).toHaveURL(backlogPath);
	await expect(page.getByText("OpenAI weekly limit", { exact: true })).toHaveCount(0);
});

const openChatPreview = async (page: Page, events = (route: Route) => route.abort()) => {
	const fixture = await setup(page, false, true, false, false, true);
	fixture.setAgentStatus("working");
	fixture.setWorkflow({ state: "running" });
	const paths = Array.from({ length: 7 }, (_, index) => `src/search-${index + 1}.ts`);
	await page.route("**/api/workspaces/*/change-summary", (route) =>
		route.fulfill({ json: { files: paths, fileCount: 7, additions: 123, deletions: 45, truncated: false } }),
	);
	await page.route("**/api/agents/*/events", events);
	await page.goto(`${boardPath}?ticket=TASK-1&tab=chat`);
	const chat = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const firstThread = chat.getByRole("button", { name: /^Attempt 1( · Handoff)?$/ });
	await firstThread.click();
	await expect(chat.getByRole("textbox", { name: "Message", exact: true })).toBeVisible();
	return chat;
};

for (const width of [390, 1280]) {
	test(`chat composer grows through seven lines at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 800 });
		const chat = await openChatPreview(page);
		const input = chat.getByRole("textbox", { name: "Message", exact: true });
		const size = () =>
			input.evaluate((element) => ({
				height: element.clientHeight,
				content: element.scrollHeight,
				line: parseFloat(getComputedStyle(element).lineHeight),
			}));
		const one = await size();
		expect(one.height).toBeGreaterThanOrEqual(Math.floor(one.line));
		await input.fill("first");
		await input.press("Shift+Enter");
		await expect(input).toHaveValue("first\n");
		expect((await size()).height - one.height).toBeCloseTo(one.line, 0);
		await input.fill("line\n".repeat(6) + "last");
		const seven = await size();
		expect(seven.height - one.height).toBeCloseTo(6 * one.line, 0);
		expect(seven.content).toBeLessThanOrEqual(seven.height + 1);
		await input.fill("line\n".repeat(8) + "last");
		expect(await size()).toMatchObject({ height: seven.height });
		expect((await size()).content).toBeGreaterThan(seven.height);
		await input.fill("");
		expect((await size()).height).toBe(one.height);
	});

	test(`chat file changes opens a five-row scrollable disclosure at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 800 });
		const chat = await openChatPreview(page);
		const pill = chat.getByRole("button", { name: /7 files changed\s*\+123\s*−45/ });
		const list = chat.getByRole("list", { name: "Changed files" });
		if (width === 1280) {
			await pill.hover();
			await expect(list).toBeVisible();
			await chat.getByRole("tab", { name: "Chat", exact: true }).hover();
			await expect(list).toBeHidden();
		}
		await pill.click();
		await expect(pill).toHaveAttribute("aria-expanded", "true");
		await expect(list.getByRole("listitem")).toHaveCount(7);
		const size = await list.evaluate((element) => ({
			height: element.clientHeight,
			content: element.scrollHeight,
			row: element.firstElementChild!.getBoundingClientRect().height,
		}));
		expect(size.height).toBeCloseTo(5 * size.row, 0);
		expect(size.content).toBeGreaterThan(size.height);
		await list.getByText("src/search-7.ts").scrollIntoViewIfNeeded();
		expect(await list.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
		await pill.click();
		await expect(list).toBeHidden();
	});
}

test("chat retries failed streams before showing a reconnect notice over the transcript", async ({ page }) => {
	let attempts = 0;
	let recovered = false;
	const chat = await openChatPreview(page, (route) => {
		attempts++;
		return recovered
			? route.fulfill({ contentType: "text/event-stream", body: "data: changed\n\n" })
			: route.fulfill({ status: 503 });
	});
	const history = chat.getByLabel("Conversation history", { exact: true });
	const status = chat.getByText("Reconnecting to live updates…", { exact: true });
	const performance = chat.getByRole("button", { name: "Inference speed: 20.0 tokens/s" });
	await expect.poll(() => attempts).toBe(2);
	await expect(status).toBeHidden();
	await expect(status).toBeVisible();
	recovered = true;
	const bounds = (await history.boundingBox())!;
	const notice = (await status.boundingBox())!;
	const stat = (await performance.boundingBox())!;
	expect(notice.x + notice.width / 2).toBeCloseTo(bounds.x + bounds.width / 2, 0);
	expect(notice.y).toBeGreaterThanOrEqual(bounds.y);
	expect(notice.y + notice.height).toBeLessThan(bounds.y + bounds.height);
	expect(stat.y + stat.height).toBeLessThanOrEqual(bounds.y + bounds.height);
	expect(stat.y).toBeGreaterThan(bounds.y);
	await expect(status).toBeHidden();
});

test("ticket header uses the same running activity icon as the board", async ({ page }) => {
	const chat = await openChatPreview(page);
	await expect(chat.getByRole("img", { name: "Agent working", exact: true })).toBeVisible();
	await expect(chat.getByText("running", { exact: true })).toHaveCount(0);
});

const notificationFixture = (
	id: string,
	ticketId = "TASK-1",
): Exclude<TicketNotification, { kind: "chat-request" | "chat-completed" }> => ({
	id,
	at: createdAt,
	kind: "request",
	agentId: "123e4567-e89b-42d3-a456-426614174010",
	ticket: {
		id: ticketId,
		title: ticketId === "TASK-1" ? "First task" : "Second task",
		description: "",
		projectId: null,
		status: "in-progress",
		priority: "P3",
		createdAt,
		needsAttention: true,
	},
	epic: { id: "EPIC-1", projectId, title: "Notifications epic", description: "", createdAt },
	workflow: { ticketId, state: "running", phase: "planning", mergeAttempts: 0 },
	request: {
		id: `request-${id}`,
		kind: "input",
		description: "Choose deployment",
		questions: [
			{ id: "target", question: "Target environment", secret: false, options: ["Staging", "Production"] },
			{ id: "token", question: "Access token", secret: true, options: [] },
		],
	},
});

const setupNotifications = async (page: Page, initial: TicketNotification[]) => {
	const publish = await mockLiveUpdates(page);
	const fixture = await setup(page, false, true);
	await page.goto(backlogPath);
	const state = {
		fixture,
		items: initial,
		fail: false,
		failAction: false,
		publish,
		posts: [] as { path: string; body: Record<string, unknown> }[],
	};
	await page.route("**/api/tickets/notifications", (route) =>
		state.fail
			? route.fulfill({ status: 503, json: { error: "ticket-unavailable" } })
			: route.fulfill({ json: state.items }),
	);
	await page.route("**/api/agents/*/replies", async (route) => {
		const body = route.request().postDataJSON();
		state.posts.push({ path: "replies", body });
		if (state.failAction) return route.fulfill({ status: 409, json: { error: "agent-conflict" } });
		state.items = state.items.filter((item) => !("request" in item) || item.request?.id !== body.requestId);
		return route.fulfill({
			json: {
				thread: {
					id: "123e4567-e89b-42d3-a456-426614174010",
					projectId,
					workspaceId: projectId,
					title: "Planning",
					createdAt,
					status: "running",
				},
				requests: [],
				items: [],
				truncated: false,
			},
		});
	});
	await page.reload();
	await expect(page.getByRole("link", { name: `Notifications (${initial.length})`, exact: true })).toBeVisible();
	return state;
};

test("background chat requests join the bell, link to chat and remain actionable after archive", async ({ page }) => {
	const state = await setupNotifications(page, []);
	const chatId = "123e4567-e89b-42d3-a456-426614174090";
	const title = "Review the project";
	const chatPath = `/projects/forge/chats?chat=${chatId}`;
	const request = { id: "chat-approval", kind: "command" as const, description: "Review changes", questions: [] };
	const notification = { id: "101", at: createdAt, kind: "chat-request" as const, projectId, chatId, title, request };
	let pending = false;
	const thread = { id: chatId, projectId, title, createdAt };
	const view = () => ({
		thread: { ...thread, workspaceId: chatId, status: pending ? "waiting" : "running" },
		items: [],
		truncated: false,
		requests: pending ? [request] : [],
	});
	await page.route(`**/api/projects/${projectId}/chats`, (route) =>
		route.fulfill({ json: [{ ...thread, status: view().thread.status, working: !pending, attention: pending }] }),
	);
	await page.route(`**/api/projects/${projectId}/chats?archived=true`, (route) => route.fulfill({ json: [] }));
	await page.route(`**/api/agents/${chatId}{,/resume,/updates}`, (route) =>
		route.fulfill({
			json: new URL(route.request().url()).pathname.endsWith("/updates")
				? { kind: "snapshot", cursor: null, view: view() }
				: view(),
		}),
	);
	await page.route(`**/api/agents/${chatId}/replies`, async (route) => {
		const body = route.request().postDataJSON();
		state.posts.push({ path: "chat reply", body });
		pending = false;
		state.items = [];
		await route.fulfill({ json: view() });
		await state.publish("chats", "board");
	});
	await page.route("**/api/tickets/notifications/102/archive", (route) => {
		state.items = [];
		return route.fulfill({ status: 204 });
	});

	pending = true;
	state.items = [notification];
	await state.publish("board");
	await page.getByRole("link", { name: "Notifications (1)" }).click();
	const card = page.locator('[data-notification="101"]');
	const link = card.getByRole("link", { name: title });
	await expect(link).toHaveAttribute("href", `/projects/${projectId}/chats?chat=${chatId}`);
	await expect(link).toHaveCSS("text-decoration-line", "none");
	await expect(card.getByRole("navigation", { name: "Ticket breadcrumb" })).toHaveCount(0);
	await card.getByRole("button", { name: "Allow once" }).click();
	await expect(card).toHaveCount(0);

	pending = true;
	state.items = [{ ...notification, id: "102" }];
	await state.publish("board");
	const recurring = page.locator('[data-notification="102"]');
	await recurring.getByRole("link", { name: title }).click();
	await expect(page).toHaveURL(chatPath);
	const chatRow = page.getByRole("button", { name: title });
	await expect(chatRow.getByRole("img", { name: "Needs attention" })).toBeVisible();
	const composer = page.getByPlaceholder("What should we build in Forge?");
	await composer.fill("Keep this follow-up");
	await page.getByRole("link", { name: "Notifications (1)" }).click();
	await recurring.getByRole("button", { name: "Archive notification" }).click();
	await expect(page.getByRole("link", { name: "Notifications (0)" })).toBeVisible();
	await page.goBack();
	await expect(page).toHaveURL(chatPath);
	await expect(composer).toHaveValue("Keep this follow-up");
	await expect(chatRow.getByRole("img", { name: "Needs attention" })).toBeVisible();
	await page.getByRole("button", { name: "Decline" }).click();
	await expect(chatRow.getByRole("img", { name: "Working" })).toBeVisible();
	await expect(page).toHaveURL(chatPath);
	await expect(composer).toHaveValue("Keep this follow-up");
	expect(state.posts).toEqual([
		{ path: "chat reply", body: { requestId: request.id, decision: "accept" } },
		{ path: "chat reply", body: { requestId: request.id, decision: "decline" } },
	]);
});

test("completed chat cards show the project, excerpt, open the chat and archive", async ({ page }) => {
	const state = await setupNotifications(page, []);
	const chatId = "123e4567-e89b-42d3-a456-426614174092";
	const title = "Deployment summary";
	const chatPath = `/projects/forge/chats?chat=${chatId}`;
	const notification = {
		id: "103",
		at: createdAt,
		kind: "chat-completed" as const,
		projectId,
		projectName: "Forge",
		chatId,
		title,
		excerpt: "**The rollout finished**\n\n- No errors\n- See the [report](/projects/forge/chats)",
	};
	const thread = { id: chatId, projectId, title, createdAt };
	const view = () => ({
		thread: { ...thread, workspaceId: chatId, status: "running" as const },
		items: [],
		truncated: false,
		requests: [],
	});
	await page.route(`**/api/projects/${projectId}/chats`, (route) =>
		route.fulfill({ json: [{ ...thread, status: "running", working: false, attention: false }] }),
	);
	await page.route(`**/api/projects/${projectId}/chats?archived=true`, (route) => route.fulfill({ json: [] }));
	await page.route(`**/api/agents/${chatId}{,/updates}`, (route) =>
		route.fulfill({
			json: new URL(route.request().url()).pathname.endsWith("/updates")
				? { kind: "snapshot", cursor: null, view: view() }
				: view(),
		}),
	);
	await page.route("**/api/tickets/notifications/103/archive", (route) => {
		state.items = [];
		return route.fulfill({ status: 204 });
	});

	state.items = [notification];
	await state.publish("board");
	await page.getByRole("link", { name: "Notifications (1)" }).click();
	const card = page.locator('[data-notification="103"]');
	await expect(card).toBeVisible();
	await expect(card.getByText("Forge", { exact: true })).toBeVisible();
	await expect(card.locator(".notification-excerpt strong")).toHaveText("The rollout finished");
	await expect(card.getByRole("listitem")).toHaveText(["No errors", "See the report"]);
	const report = card.getByRole("link", { name: "report" });
	await expect(report).toHaveAttribute("href", "/projects/forge/chats");
	await expect(report).toHaveCSS("text-decoration-line", "none");
	const chatLink = card.getByRole("heading", { name: title }).getByRole("link");
	await expect(chatLink).toHaveAttribute("href", `/projects/${projectId}/chats?chat=${chatId}`);
	await chatLink.hover();
	await expect(chatLink).toHaveCSS("text-decoration-line", "none");
	await expect(card.locator("time")).toHaveCount(1);
	await chatLink.click();
	await expect(page).toHaveURL(chatPath);
	await expect(page.getByRole("button", { name: title })).toBeVisible();
	await page.getByRole("link", { name: "Notifications (1)" }).click();
	await card.getByRole("button", { name: "Archive notification" }).click();
	await expect(page.getByRole("link", { name: "Notifications (0)" })).toBeVisible();
	await expect(card).toHaveCount(0);
});

test("project chat presence reports selection, renewal, blur, hide, switching and leaving", async ({ page }) => {
	const chatId = "123e4567-e89b-42d3-a456-426614174091";
	const otherId = "123e4567-e89b-42d3-a456-426614174092";
	const reports: { chatId: string; body: { viewId: string; revision: number; active: boolean } }[] = [];
	await setup(page);
	await page.route(`**/api/projects/${projectId}/chats`, (route) =>
		route.fulfill({
			json: [chatId, otherId].map((id, index) => ({
				id,
				projectId,
				title: index === 0 ? "First chat" : "Second chat",
				createdAt,
				status: "running",
				providerId: localAgentId,
				providerName: "Test model",
				working: false,
				attention: false,
			})),
		}),
	);
	await page.route(`**/api/projects/${projectId}/chats?archived=true`, (route) => route.fulfill({ json: [] }));
	await page.route(`**/api/agents/{${chatId},${otherId}}{,/updates}`, (route) => {
		const id = new URL(route.request().url()).pathname.split("/")[3];
		const view = {
			thread: { id, projectId, workspaceId: id, title: "Chat", createdAt, status: "running" },
			items: [],
			requests: [],
			truncated: false,
		};
		return route.fulfill({
			json: new URL(route.request().url()).pathname.endsWith("/updates")
				? { kind: "snapshot", cursor: null, view }
				: view,
		});
	});
	await page.route("**/api/agents/*/view-presence", async (route) => {
		const body = route.request().postDataJSON();
		reports.push({ chatId: new URL(route.request().url()).pathname.split("/")[3]!, body });
		await route.fulfill({ status: 204 });
	});
	await page.clock.install();
	await page.goto(`/projects/forge/chats?chat=${chatId}`);
	// Dev StrictMode double-mounts, so startup settles as activate, release, activate.
	await expect.poll(() => reports.length).toBe(3);
	expect(reports[0]!.body).toEqual({ viewId: expect.any(String), revision: 0, active: true });
	expect(reports[1]!.body).toEqual({ viewId: expect.any(String), revision: 1, active: false });
	expect(reports[2]!.body).toEqual({ viewId: expect.any(String), revision: 2, active: true });
	const viewId = reports[2]!.body.viewId;
	expect(viewId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
	// The selected chat renews every five seconds while the page stays focused and visible.
	await page.clock.runFor(5000);
	await expect.poll(() => reports.length).toBe(4);
	expect(reports[3]!.body).toEqual({ viewId, revision: 3, active: true });
	// Losing focus or visibility releases the lease; regaining it renews again.
	await page.evaluate(() => window.dispatchEvent(new Event("blur")));
	await expect.poll(() => reports.length).toBe(5);
	expect(reports[4]!.body).toEqual({ viewId, revision: 4, active: false });
	await page.evaluate(() => window.dispatchEvent(new Event("focus")));
	await expect.poll(() => reports.length).toBe(6);
	expect(reports[5]!.body).toEqual({ viewId, revision: 5, active: true });
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect.poll(() => reports.length).toBe(7);
	expect(reports[6]!.body).toEqual({ viewId, revision: 6, active: false });
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect.poll(() => reports.length).toBe(8);
	expect(reports[7]!.body).toEqual({ viewId, revision: 7, active: true });
	// Switching chats releases the old chat and leases the new one with one shared view.
	await page.getByRole("button", { name: "Second chat" }).click();
	await expect.poll(() => reports.length).toBe(10);
	expect(reports[8]!.body).toEqual({ viewId, revision: 8, active: false });
	expect(reports[9]!).toEqual({ chatId: otherId, body: { viewId, revision: 9, active: true } });
	await expect(page).toHaveURL(`/projects/forge/chats?chat=${otherId}`);
	// Leaving the Chats panel cleans the lease up.
	await page.getByRole("tab", { name: /Board/ }).click();
	await expect.poll(() => reports.length).toBe(11);
	expect(reports[10]!.body).toEqual({ viewId, revision: 10, active: false });
	expect(reports.map(({ body }) => body.revision)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
	expect(new Set(reports.map(({ body }) => body.viewId)).size).toBe(1);
});

test("ticket actions open and dismiss by touch within the phone viewport", async ({ browser, baseURL }) => {
	const context = await browser.newContext({
		baseURL,
		viewport: { width: 320, height: 850 },
		hasTouch: true,
		isMobile: true,
	});
	const page = await context.newPage();
	await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).tap();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const actions = ticket.getByRole("button", { name: "Ticket actions" });
	await actions.tap();
	const popup = ticket.getByRole("group", { name: "Ticket actions" });
	const box = (await popup.boundingBox())!;
	expect(box.x).toBeGreaterThanOrEqual(0);
	expect(box.x + box.width).toBeLessThanOrEqual(320);
	await page.touchscreen.tap(10, 800);
	await expect(actions).toHaveAttribute("aria-expanded", "false");
	await context.close();
});

for (const width of [1280, 390]) {
	test(`notification archival prevents duplicate submissions at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const state = await setupNotifications(page, [notificationFixture("1")]);
		let posts = 0;
		let release!: () => void;
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		await page.route("**/api/tickets/notifications/*/archive", async (route) => {
			posts++;
			await pending;
			state.items = [];
			await route.fulfill({ status: 204 });
		});
		await page.getByRole("link", { name: "Notifications (1)" }).click();
		const button = page.getByRole("button", { name: "Archive notification" });
		await button.click();
		await expect(button).toBeDisabled();
		await button.evaluate((element: HTMLButtonElement) => element.click());
		expect(posts).toBe(1);
		release();
		await expect(page.getByRole("heading", { name: "No pending notifications" })).toBeVisible();
		expect(posts).toBe(1);
	});
	test(`notification archival retries and recovers focus at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const state = await setupNotifications(page, [notificationFixture("1"), notificationFixture("2", "TASK-2")]);
		let fail = true;
		let posts = 0;
		await page.route("**/api/tickets/notifications/*/archive", async (route) => {
			posts++;
			if (fail) return route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
			state.items = state.items.filter((item) => !route.request().url().includes(`/${item.id}/archive`));
			return route.fulfill({ status: 204 });
		});
		await page.getByRole("link", { name: "Notifications (2)" }).click();
		const cards = page.locator(".notification-card");
		const button = cards.first().getByRole("button", { name: "Archive notification" });
		const box = (await button.boundingBox())!;
		const cardBox = (await cards.first().boundingBox())!;
		expect(box.x + box.width).toBeLessThanOrEqual(cardBox.x + cardBox.width);
		await button.focus();
		await button.press("Enter");
		await expect(cards.first().getByRole("alert")).toBeVisible();
		fail = false;
		await button.press("Enter");
		await expect(cards).toHaveCount(1);
		await expect(cards.first()).toBeFocused();
		await expect(page.getByRole("link", { name: "Notifications (1)" })).not.toHaveClass(/notifications-pulse/);
		expect(posts).toBe(2);
		await cards.first().getByRole("button", { name: "Archive notification" }).click();
		await expect(page.getByRole("heading", { name: "No pending notifications" })).toBeFocused();
	});
	test(`notifications inline questions retain drafts and failures, resolve with focus and preserve modal ancestry at ${width}px`, async ({
		page,
	}) => {
		await page.setViewportSize({ width, height: 900 });
		const state = await setupNotifications(page, [notificationFixture("1"), notificationFixture("2", "TASK-2")]);
		const tab = page.getByRole("link", { name: "Notifications (2)", exact: true });
		await tab.press("Enter");
		await expect(tab).toBeFocused();
		await expect(page).toHaveURL("/notifications");
		await expect(page.getByRole("button", { name: "Create ticket", exact: true })).toHaveCount(0);
		const cards = page.locator(".notification-card");
		await expect(cards).toHaveCount(2);
		await expect(cards.first().getByRole("link", { name: "EPIC-1 Notifications epic" })).toBeVisible();
		await expect(cards.first().getByRole("link", { name: "TASK-1", exact: true })).toBeVisible();
		await cards.first().getByRole("button", { name: "Staging", exact: true }).click();
		await cards.first().getByLabel("Access token").fill("private-value");
		await expect(cards.first().getByLabel("Access token")).toHaveAttribute("type", "password");
		await page.goBack();
		await tab.click();
		await expect(cards.first().getByLabel("Target environment")).toHaveValue("Staging");
		state.failAction = true;
		await cards.first().getByRole("button", { name: "Submit answers" }).click();
		await expect(cards.first().getByRole("alert")).toBeVisible();
		await expect(cards.first().getByLabel("Access token")).toHaveValue("private-value");
		state.failAction = false;
		await cards.first().getByRole("button", { name: "Submit answers" }).click();
		await expect(cards).toHaveCount(1);
		await expect(cards.first()).toBeFocused();
		expect(state.posts[1]!.body["answers"]).toEqual({ target: "Staging", token: "private-value" });
		await expect(cards.first().getByRole("button", { name: "Open ticket Chat" })).toHaveCount(0);
		const opener = cards.first().getByRole("link", { name: "TASK-2", exact: true });
		await opener.click();
		const ticket = page.getByRole("dialog", { name: "TASK-2", exact: true });
		await expect(ticket).toBeVisible();
		await expect(ticket.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
		expect(await ticket.evaluate((element) => element.matches(":modal"))).toBe(width < 1024);
		await expect(page).toHaveURL(/notifications\?ticket=TASK-2&tab=chat/);
		await page.goBack();
		await expect(page).toHaveURL("/notifications");
		await expect(opener).toBeFocused();
		state.items = [];
		await state.publish("board");
		await expect(page.getByRole("heading", { name: "No pending notifications" })).toBeVisible();
		await expect(page.getByRole("link", { name: "Notifications (0)", exact: true })).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	});
}

test("notifications show relative times while retaining the source timestamps", async ({ page }) => {
	await page.clock.setFixedTime(new Date("2026-11-03T03:20:00.000Z"));
	await setupNotifications(page, [
		notificationFixture("hours"),
		{ ...notificationFixture("minutes", "TASK-2"), at: "2026-11-03T03:17:00.000Z" },
	]);
	await page.getByRole("link", { name: "Notifications (2)", exact: true }).click();
	const hours = page.locator('[data-notification="hours"] time');
	await expect(hours).toHaveText("3 hours ago");
	await expect(hours).toHaveAttribute("datetime", createdAt);
	await expect(page.locator('[data-notification="minutes"] time')).toHaveText("3 minutes ago");
});

test("notifications approvals, plan feedback, plan approval and recovery use inline controls and refresh stale items", async ({
	page,
}) => {
	const command = notificationFixture("command");
	command.request = { id: "command", kind: "command", description: "Run tests", questions: [] };
	const file = notificationFixture("file");
	file.request = { id: "file", kind: "file", description: "Edit config", questions: [] };
	const plan = notificationFixture("plan");
	delete plan.request;
	plan.kind = "plan";
	plan.workflow = {
		...plan.workflow,
		state: "idle",
		plan: { revision: 2, text: "## Deployment plan\n\nReview **carefully**." },
	};
	const recoveries = ["setup-failed", "uncertain", "idle"] as const;
	const recoveryItems = recoveries.map((state, index): TicketNotification => ({
		...notificationFixture(`recovery-${index}`),
		request: undefined,
		kind: "recovery",
		workflow: { ...plan.workflow, state },
		message: "Action required",
		action: "reconcile",
	}));
	const review: TicketNotification = {
		...notificationFixture("review"),
		request: undefined,
		kind: "review",
		action: "merge",
		workflow: { ...plan.workflow, state: "idle", phase: "review" },
	};
	const failed: TicketNotification = {
		...notificationFixture("failed"),
		request: undefined,
		kind: "recovery",
		message: "Execution failed.",
		workflow: { ...command.workflow, state: "failed", phase: "implementation", implementerId: command.agentId },
	};
	const state = await setupNotifications(page, [command, file, plan, ...recoveryItems, review, failed]);
	await page.route("**/api/tickets/TASK-1/{approve,messages,reconcile,merge}", async (route) => {
		const path = new URL(route.request().url()).pathname.split("/").at(-1)!;
		state.posts.push({ path, body: route.request().postDataJSON() });
		if (state.failAction) return route.fulfill({ status: 409, json: { error: "ticket-conflict" } });
		const index = state.items.findIndex((item) => {
			if (path === "messages" && route.request().postDataJSON().text === "Continue with your current task")
				return item.id === failed.id;
			if (path === "approve" || path === "messages") return item.kind === "plan";
			return item.kind !== "chat-request" && item.kind !== "chat-completed" && item.action === path;
		});
		const [removed] = state.items.splice(index, 1);
		if (!removed || removed.kind === "chat-request" || removed.kind === "chat-completed")
			throw new Error(`Missing notification for ${path}`);
		return route.fulfill({ json: removed.workflow });
	});
	await page.getByRole("link", { name: "Notifications (8)", exact: true }).click();
	await page.locator('[data-notification="command"]').getByRole("button", { name: "Allow once" }).click();
	await expect(page.locator('[data-notification="command"]')).toHaveCount(0);
	await page.locator('[data-notification="file"]').getByRole("button", { name: "Decline" }).click();
	await expect(page.locator('[data-notification="file"]')).toHaveCount(0);
	expect(state.posts.slice(0, 2).map((post) => post.body["decision"])).toEqual(["accept", "decline"]);
	const planCard = page.locator('[data-notification="plan"]');
	await expect(planCard.getByRole("heading", { name: "Deployment plan" })).toBeVisible();
	await planCard.getByLabel("Plan feedback").fill("Please add rollback");
	state.failAction = true;
	await planCard.getByRole("button", { name: "Submit feedback" }).click();
	await expect(planCard.getByRole("alert")).toBeVisible();
	await expect(planCard.getByLabel("Plan feedback")).toHaveValue("Please add rollback");
	state.failAction = false;
	await planCard.getByRole("button", { name: "Submit feedback" }).click();
	await expect(planCard).toHaveCount(0);
	expect(state.posts.at(-1)!.body).toEqual({ text: "Please add rollback", revision: 2 });
	state.items.push({
		...plan,
		id: "plan-3",
		workflow: { ...plan.workflow, plan: { revision: 3, text: "Updated plan" } },
	});
	await state.publish("board");
	await page.getByRole("button", { name: "Approve plan", exact: true }).click();
	await expect(page.locator('[data-notification="plan-3"]')).toHaveCount(0);
	expect(state.posts.at(-1)!.body).toEqual({ revision: 3 });
	for (const name of ["Retry setup", "Reconcile execution", "Retry cleanup", "Queue merge"]) {
		await page.getByRole("button", { name, exact: true }).click();
	}
	await page.locator('[data-notification="failed"]').getByRole("button", { name: "Retry", exact: true }).click();
	await expect(page.locator('[data-notification="failed"]')).toHaveCount(0);
	expect(state.posts.at(-1)).toEqual({ path: "messages", body: { text: "Continue with your current task" } });
	await expect(page.getByRole("heading", { name: "No pending notifications" })).toBeVisible();
	state.items = [command];
	await state.publish("board");
	const allow = page.getByRole("button", { name: "Allow once" });
	await expect(allow).toBeVisible();
	state.items = [];
	const posts = state.posts.length;
	await allow.click();
	await expect(page.getByRole("heading", { name: "No pending notifications" })).toBeVisible();
	expect(state.posts).toHaveLength(posts);
});

test("notifications identity arrivals pulse at unchanged count, errors retain snapshots and reduced motion disables animation", async ({
	page,
}) => {
	const state = await setupNotifications(page, [notificationFixture("1")]);
	const tab = page.getByRole("link", { name: "Notifications (1)", exact: true });
	await expect(tab).not.toHaveClass(/notifications-pulse/);
	await tab.click();
	state.items = [notificationFixture("2", "TASK-2")];
	await state.publish("board");
	await expect(tab).toHaveClass(/notifications-pulse/);
	await expect(page.locator(".notification-card")).toHaveAttribute("data-notification", "2");
	await expect(tab).not.toHaveClass(/notifications-pulse/);
	state.fail = true;
	await state.publish("board");
	await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeVisible();
	await expect(tab).toBeVisible();
	await expect(page.locator(".notification-card")).toHaveCount(1);
	state.fail = false;
	await page.emulateMedia({ reducedMotion: "reduce" });
	state.items = [notificationFixture("3")];
	await page.getByRole("button", { name: "Retry", exact: true }).click();
	await expect(tab).toHaveClass(/notifications-pulse/);
	await expect(tab).toHaveCSS("animation-name", "none");
	state.items = [];
	await state.publish("board");
	await expect(page.getByRole("link", { name: "Notifications (0)", exact: true })).toBeVisible();
});

interface PushEnvironment {
	permission: "granted" | "denied" | "default";
	secure?: boolean;
	userAgent?: string;
}

/** Headless Chromium denies notifications and cannot subscribe, so the push APIs stay stubbed. */
const stubBrowserPushEnvironment = async (page: Page, environment: PushEnvironment) => {
	await page.addInitScript((fixture: PushEnvironment) => {
		Object.defineProperty(window, "isSecureContext", { value: fixture.secure ?? true, configurable: true });
		if (fixture.userAgent)
			Object.defineProperty(navigator, "userAgent", { value: fixture.userAgent, configurable: true });
		Object.defineProperty(Notification, "permission", { get: () => fixture.permission, configurable: true });
		Notification.requestPermission = async () => fixture.permission;
		const events: string[] = [];
		(window as unknown as { pushEvents: string[] }).pushEvents = events;
		let subscribed = false;
		const subscription = {
			endpoint: "https://push.example.com/installation-1",
			toJSON: () => ({
				endpoint: subscription.endpoint,
				keys: { p256dh: "fixture-p256dh", auth: "fixture-auth" },
			}),
			unsubscribe: async () => {
				subscribed = false;
				events.push("unsubscribe");
			},
		};
		const registration = {
			pushManager: {
				subscribe: async () => {
					subscribed = true;
					events.push("subscribe");
					return subscription;
				},
				getSubscription: async () => (subscribed ? subscription : undefined),
			},
		};
		navigator.serviceWorker.register = async () => registration as unknown as ServiceWorkerRegistration;
		navigator.serviceWorker.getRegistration = async () => registration as unknown as ServiceWorkerRegistration;
	}, environment);
};

const stubPushEndpoints = async (page: Page, state: { operations: string[]; gate?: Promise<void> }) => {
	let subscribed = false;
	await page.route("**/api/notifications/push/config", (route) =>
		route.fulfill({ json: { publicKey: "fixture-public-key" } }),
	);
	await page.route("**/api/notifications/push/status", (route) => route.fulfill({ json: { enabled: subscribed } }));
	await page.route("**/api/notifications/push/subscription", async (route) => {
		const method = route.request().method();
		state.operations.push(method);
		if (method === "PUT") {
			subscribed = true;
			return route.fulfill({ status: 204 });
		}
		if (state.gate) await state.gate;
		subscribed = false;
		return route.fulfill({ status: 204 });
	});
};

test("browser push controls enable and disable the current installation in order", async ({ page }) => {
	await stubBrowserPushEnvironment(page, { permission: "granted" });
	await setup(page);
	const state = { operations: [] as string[], gate: undefined as Promise<void> | undefined };
	await stubPushEndpoints(page, state);
	await page.goto("/notifications");
	const settings = page.getByRole("button", { name: "Notification settings" });
	const dialog = page.getByRole("dialog", { name: "Notification settings" });
	await expect(dialog).toBeHidden();
	await settings.click();
	await expect(page.locator(".push-guidance")).toHaveCount(0);
	await expect(page.getByRole("status").filter({ hasText: "Browser push is off" })).toBeVisible();
	await dialog.getByRole("button", { name: "Close notification settings" }).click();
	await expect(dialog).toBeHidden();
	await settings.click();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(settings).toBeFocused();
	await settings.click();
	await page.getByRole("button", { name: "Enable browser push", exact: true }).click();
	await expect(page.getByRole("status").filter({ hasText: "Browser push is on" })).toBeVisible();
	expect(state.operations).toEqual(["PUT"]);
	// Disabling removes the server enrollment before dropping the local subscription.
	let releaseGate = () => {};
	state.gate = new Promise<void>((resolve) => {
		releaseGate = resolve;
	});
	await page.getByRole("button", { name: "Disable browser push", exact: true }).click();
	await expect.poll(() => state.operations).toEqual(["PUT", "DELETE"]);
	expect(await page.evaluate(() => (window as unknown as { pushEvents: string[] }).pushEvents)).toEqual([
		"subscribe",
	]);
	releaseGate();
	await expect
		.poll(() => page.evaluate(() => (window as unknown as { pushEvents: string[] }).pushEvents))
		.toEqual(["subscribe", "unsubscribe"]);
	await expect(page.getByRole("status").filter({ hasText: "Browser push is off" })).toBeVisible();
});

test("denied notification permission surfaces the blocked status and keeps the feed usable", async ({ page }) => {
	await stubBrowserPushEnvironment(page, { permission: "denied" });
	await setup(page);
	await page.goto("/notifications");
	await expect(page.getByRole("heading", { name: "No pending notifications" })).toBeVisible();
	await page.getByRole("button", { name: "Notification settings" }).click();
	await expect(page.getByRole("status").filter({ hasText: "Notifications are blocked" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Enable browser push", exact: true })).toHaveCount(0);
});

test("an insecure context reports unsupported push without breaking the feed", async ({ page }) => {
	await stubBrowserPushEnvironment(page, { permission: "granted", secure: false });
	await setup(page);
	await page.goto("/notifications");
	await expect(page.getByRole("heading", { name: "No pending notifications" })).toBeVisible();
	await page.getByRole("button", { name: "Notification settings" }).click();
	await expect(page.getByRole("status").filter({ hasText: "does not support push notifications" })).toBeVisible();
	await expect(page.getByRole("button", { name: "Enable browser push", exact: true })).toHaveCount(0);
});

test("iPhone Safari visitors get Add to Home Screen guidance for browser push", async ({ page }) => {
	await stubBrowserPushEnvironment(page, {
		permission: "granted",
		userAgent:
			"Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1",
	});
	await setup(page);
	await page.goto("/notifications");
	await page.getByRole("button", { name: "Notification settings" }).click();
	await expect(page.locator(".push-guidance")).toContainText("Add to Home Screen");
	await expect(page.getByRole("status").filter({ hasText: "Browser push is off" })).toBeVisible();
});

for (const width of [1280, 390]) {
	test(`ticket history keeps one previous tab and restores explicit sections at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await setup(page);
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await expect(page).toHaveURL(/tab=details/);
		for (const name of ["Diff", "Chat", "History", "Cost"]) {
			const tab = dialog.getByRole("tab", { name, exact: true });
			await tab.click();
			await expect(tab).toHaveAttribute("aria-selected", "true");
		}
		await page.goBack();
		await expect(dialog.getByRole("tab", { name: "Details", exact: true })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		await page.goBack();
		await expect(dialog).toHaveCount(0);
		for (const name of ["Details", "Cost"]) {
			await page.goForward();
			await expect(dialog.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true");
		}
		await page.reload();
		await expect(dialog.getByRole("tab", { name: "Cost", exact: true })).toHaveAttribute("aria-selected", "true");
		await dialog.getByRole("button", { name: "Close ticket", exact: true }).click();
		await expect(page).toHaveURL(backlogPath);
		await page.goBack();
		await expect(page).toHaveURL(boardPath);
		await expect(dialog).toHaveCount(0);
	});

	test(`ticket thread history returns to the list before leaving Chat at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await setup(page, false, true);
		await page.goto(`${boardPath}?ticket=TASK-1&tab=details`);
		const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
		const tab = (name: string) => dialog.getByRole("tab", { name, exact: true });
		await tab("Chat").click();
		const thread = dialog.getByRole("button", { name: "Attempt 1", exact: true });
		const back = dialog.getByRole("button", { name: "Back to threads", exact: true });
		await thread.click();
		await expect(back).toBeFocused();
		await page.goBack();
		await expect(thread).toBeFocused();
		await page.goForward();
		await expect(back).toBeVisible();
		await page.reload();
		await expect(back).toBeVisible();
		if (width === 390) {
			expect(
				await dialog.evaluate((element) => element.dispatchEvent(new Event("cancel", { cancelable: true }))),
			).toBe(false);
		} else await back.click();
		await expect(thread).toBeVisible();
		await page.goBack();
		await expect(tab("Details")).toHaveAttribute("aria-selected", "true");
		await page.goForward();
		await thread.click();
		await expect(back).toBeVisible();
		await tab("History").click();
		await expect(tab("History")).toHaveAttribute("aria-selected", "true");
		await page.goBack();
		await expect(tab("Details")).toHaveAttribute("aria-selected", "true");
		await page.goBack();
		await expect(dialog).toHaveCount(0);
	});

	test(`draft guards retain tab edits and protect X, Escape and failed saves at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const f = await setup(page);
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await dialog.getByRole("group", { name: "Edit description", exact: true }).click();
		await dialog.getByLabel("Description", { exact: true }).fill("Unsaved description");
		const actions = dialog.getByRole("button", { name: "Ticket actions" });
		const before = page.url();
		await actions.click();
		await actions.click();
		expect(page.url()).toBe(before);
		await actions.click();
		await dialog.getByRole("button", { name: "Archive ticket" }).click();
		await page.getByRole("dialog", { name: "Archive TASK-1?" }).getByRole("button", { name: "Cancel" }).click();
		await expect(actions).toBeFocused();
		await expect(dialog.getByLabel("Description", { exact: true })).toHaveValue("Unsaved description");
		await page.keyboard.press("Escape");
		await page
			.getByRole("dialog", { name: "Unsaved changes" })
			.getByRole("button", { name: "Keep editing" })
			.click();
		await dialog.getByRole("tab", { name: "History", exact: true }).click();
		await page.goBack();
		await expect(dialog.getByLabel("Description", { exact: true })).toHaveValue("Unsaved description");
		await dialog.getByRole("button", { name: "Close ticket", exact: true }).click();
		const guard = page.getByRole("dialog", { name: "Unsaved changes" });
		await guard.getByRole("button", { name: "Keep editing" }).click();
		f.failSaves(true);
		await dialog.getByRole("button", { name: "Save description", exact: true }).click();
		await expect(page.getByRole("alert")).toContainText("Tickets are unavailable");
		await dialog.getByRole("tab", { name: "History", exact: true }).click();
		await page.keyboard.press("Escape");
		await guard.getByRole("button", { name: "Discard changes" }).click();
		await expect(dialog).toHaveCount(0);
		await page.goForward();
		await expect(dialog.getByLabel("Description", { exact: true })).toHaveCount(0);
		await dialog.getByRole("tab", { name: "Details", exact: true }).click();
		await expect(dialog.getByText("Scope", { exact: true })).toBeVisible();
	});

	test(`settings and confirmations consume one Back step without replay at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const f = await setup(page);
		await page.getByRole("button", { name: "Board settings", exact: true }).click();
		const settings = page.getByRole("dialog", { name: "Board settings", exact: true });
		await expect(settings).toBeVisible();
		await page.goBack();
		await expect(settings).toHaveCount(0);
		await page.goForward();
		await expect(settings).toBeVisible();
		await settings.getByRole("button", { name: "Close board settings" }).click();
		await expect(settings).toHaveCount(0);
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await dialog.getByRole("button", { name: "Ticket actions" }).click();
		await dialog.getByRole("button", { name: "Archive ticket", exact: true }).click();
		const confirmation = page.getByRole("dialog", { name: "Archive TASK-1?", exact: true });
		await expect(confirmation).toBeVisible();
		await page.goBack();
		await expect(confirmation).toBeHidden();
		await expect(dialog).toBeVisible();
		await page.goForward();
		await confirmation.getByRole("button", { name: "Archive", exact: true }).click();
		await expect(dialog).toHaveCount(0);
		expect(f.operations).toEqual(["archive"]);
		await page.goForward();
		await expect(dialog).toBeVisible();
		await page.goForward();
		await expect(confirmation).toBeHidden();
		expect(f.operations).toEqual(["archive"]);
	});

	test(`epic creation and inline drafts protect nested navigation at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const f = await setup(page);
		f.epics.push({ id: "EPIC-1", projectId, title: "Milestone", description: "Epic scope", createdAt });
		f.tickets()[0]!.epicId = "EPIC-1";
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await page.getByRole("button", { name: "Create epic", exact: true }).click();
		const creation = page.getByRole("dialog", { name: "Create epic", exact: true });
		await creation.getByLabel("Title", { exact: true }).fill("Unsaved epic");
		await page.goBack();
		const guard = page.getByRole("dialog", { name: "Unsaved changes" });
		await guard.getByRole("button", { name: "Keep editing" }).click();
		await expect(creation.getByLabel("Title", { exact: true })).toHaveValue("Unsaved epic");
		await page.keyboard.press("Escape");
		await guard.getByRole("button", { name: "Discard changes" }).click();
		await expect(creation).toHaveCount(0);
		await page.goForward();
		await expect(creation.getByLabel("Title", { exact: true })).toHaveValue("");
		await creation.getByRole("button", { name: "Cancel", exact: true }).click();
		await page.getByRole("button", { name: "EPIC-1 · Milestone", exact: true }).click();
		const epic = page.getByRole("dialog", { name: "EPIC-1", exact: true });
		await epic.getByRole("button", { name: "Edit title: Milestone", exact: true }).click();
		await epic.getByLabel("Title", { exact: true }).fill("Edited epic");
		await epic.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		await guard.getByRole("button", { name: "Keep editing" }).click();
		await expect(epic.getByLabel("Title", { exact: true })).toHaveValue("Edited epic");
		await epic.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		await guard.getByRole("button", { name: "Discard changes" }).click();
		const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await expect(ticket).toBeVisible();
		await page.goBack();
		await expect(epic.getByRole("button", { name: "Edit title: Milestone", exact: true })).toBeVisible();
		await epic.getByRole("button", { name: "Edit title: Milestone", exact: true }).click();
		await epic.getByLabel("Title", { exact: true }).fill("Forward draft");
		await page.goForward();
		await guard.getByRole("button", { name: "Keep editing" }).click();
		await expect(epic.getByLabel("Title", { exact: true })).toHaveValue("Forward draft");
		await page.goForward();
		await guard.getByRole("button", { name: "Discard changes" }).click();
		await expect(ticket).toBeVisible();
		await ticket.getByRole("button", { name: "Close ticket", exact: true }).click();
		await epic.getByRole("button", { name: "Create ticket", exact: true }).click();
		const editor = page.getByRole("dialog", { name: "Create ticket", exact: true });
		await expectDropdownValue(editor.getByRole("combobox", { name: "Epic", exact: true }), "EPIC-1");
		await editor.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(epic).toBeVisible();
	});
}

test("ticket creation saves agent settings and changing assignees retains ticket flags", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page);
	const other = "123e4567-e89b-42d3-a456-426614174099";
	await page.route("**/api/model-providers", (route) =>
		route.fulfill({
			json: [
				{ id: projectId, name: "OpenAI", kind: "openai", retired: false },
				{
					id: other,
					name: "Local",
					kind: "ollama",
					endpoint: "http://ollama/v1",
					model: "local",
					retired: false,
				},
			],
		}),
	);
	await page.route("**/api/task-agents", (route) =>
		route.fulfill({
			json: [
				{
					id: projectId,
					name: "Planner",
					models: [{ providerId: projectId, model: "test-model" }],
					retired: false,
				},
				{ id: other, name: "Local", models: [{ providerId: other, model: "local" }], retired: false },
			],
		}),
	);
	await page.getByRole("button", { name: "Create ticket", exact: true }).click();
	const editor = page.getByRole("dialog", { name: "Create ticket", exact: true });
	const fields = [
		editor.getByLabel("Title", { exact: true }),
		editor.getByLabel("Description", { exact: true }),
		editor.getByRole("combobox", { name: "Epic", exact: true }),
	];
	for (const field of fields) await expect(field).toBeVisible();
	await expect(fields[0]!).toBeFocused();
	const positions = await Promise.all(fields.map(async (field) => (await field.boundingBox())!.y));
	expect(positions).toEqual([...positions].sort((a, b) => a - b));
	await expect(editor.getByRole("group", { name: "Fields", exact: true })).toBeVisible();
	const settings = editor.getByRole("group", { name: "Agent Settings", exact: true });
	const chooser = (name: string) => settings.getByRole("combobox", { name, exact: true });
	await expectDropdownValue(chooser("Permissions"), "full-access");
	await chooseDropdown(chooser("Workflow"), "planner-implementer");
	await settings.getByRole("checkbox", { name: "Auto-approve plan" }).check();
	await chooseDropdown(chooser("Planner"), projectId);
	await chooseDropdown(chooser("Implementer"), other);
	await chooseDropdown(chooser("Permissions"), "ask");
	await chooseDropdown(chooser("Agent input"), "recommendations");
	await editor.getByLabel("Title", { exact: true }).fill("Named ticket");
	const request = page.waitForRequest(
		(request) => new URL(request.url()).pathname === "/api/tickets" && request.method() === "POST",
	);
	await editor.getByRole("button", { name: "Create", exact: true }).click();
	expect((await request).postDataJSON().executionSettings).toEqual({
		workflowPreset: "planner-implementer",
		autoApprovePlan: true,
		plannerAgentId: projectId,
		implementerAgentId: other,
		permissions: "ask",
		acceptRecommendations: true,
	});
	await expect(editor).toHaveCount(0);
	expect(f.tickets().at(-1)).toMatchObject({ title: "Named ticket", status: "backlog" });
	f.tickets()[0]!.executionSettings = {
		plannerAgentId: projectId,
		implementerAgentId: projectId,
		permissions: "ask",
		skipPlanning: true,
		acceptRecommendations: true,
	};
	await publish("board");
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expectDropdownValue(dialog.getByRole("combobox", { name: "Workflow", exact: true }), "one-shot");
	await chooseDropdown(dialog.getByRole("combobox", { name: "Workflow", exact: true }), "planner-implementer");
	await expect(dialog.getByRole("combobox", { name: "Planner", exact: true })).toBeEnabled();
	await chooseDropdown(dialog.getByRole("combobox", { name: "Planner", exact: true }), other);
	await expect.poll(() => f.tickets()[0]!.executionSettings?.plannerAgentId).toBe(other);
	expect(f.tickets()[0]!.executionSettings).toMatchObject({
		permissions: "ask",
		workflowPreset: "planner-implementer",
		acceptRecommendations: true,
	});
	expect(f.tickets()[0]!.executionSettings?.implementerAgentId).toBe(projectId);
	expect(f.tickets()[0]!.executionSettings).not.toHaveProperty("skipPlanning");
	await dialog.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect(
		dialog
			.getByRole("tabpanel", { name: "Chat", exact: true })
			.getByRole("combobox", { name: "Planner", exact: true }),
	).toHaveCount(0);
});

test("both ticket phases can save the same named agent independently", async ({ page }) => {
	const f = await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const planner = dialog.getByRole("combobox", { name: "Planner", exact: true });
	const implementer = dialog.getByRole("combobox", { name: "Implementer", exact: true });
	await expect(planner).toBeVisible();
	await expect(implementer).toBeVisible();
	const plannerBounds = (await planner.boundingBox())!;
	const implementerBounds = (await implementer.boundingBox())!;
	expect(plannerBounds.x).toBeLessThan(implementerBounds.x);
	expect(plannerBounds.y).toBeCloseTo(implementerBounds.y);
	await chooseDropdown(planner, projectId);
	await chooseDropdown(implementer, projectId);
	await expect
		.poll(() => f.tickets()[0]!.executionSettings)
		.toMatchObject({ plannerAgentId: projectId, implementerAgentId: projectId });
	await dialog.getByRole("button", { name: "Close ticket" }).click();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await expectDropdownValue(planner, projectId);
	await expectDropdownValue(implementer, projectId);
	for (const trigger of [planner, implementer]) {
		await trigger.click();
		const options = page.locator(`[id="${await trigger.getAttribute("aria-controls")}"]`);
		await expect(options.getByRole("option", { name: "Select an agent" })).toHaveCount(0);
		await trigger.press("Escape");
	}
	await chooseDropdown(planner, { label: "Clear assignment" });
	await expectDropdownValue(implementer, projectId);
});

const choosePriority = async (dialog: Locator, label: string) => {
	await dialog.getByRole("combobox", { name: "Priority", exact: true }).click();
	const option = dialog.getByRole("option", { name: label, exact: true });
	await expect(option.locator("svg")).toBeVisible();
	await option.click();
};

test("priority changes save without an inline Backlog confirmation", async ({ page }) => {
	const fixture = await setup(page);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await choosePriority(ticket, "P2 High");
	await expect.poll(() => fixture.tickets()[0]!.priority).toBe("P2");
	await expect(ticket.getByRole("combobox", { name: "Priority", exact: true })).toHaveText("P2 High");
	await ticket.getByRole("button", { name: "Close ticket", exact: true }).click();
	await expect(page.getByText("TASK-1 priority is now P2 High.", { exact: true })).toHaveCount(0);
});

test("ticket creation defaults to P3, honors an explicit priority, and board icons survive a reload", async ({
	page,
}) => {
	const f = await setup(page);
	await page.getByRole("button", { name: "Create ticket", exact: true }).click();
	let editor = page.getByRole("dialog", { name: "Create ticket", exact: true });
	const priority = editor.getByRole("combobox", { name: "Priority", exact: true });
	await expect(priority).toHaveText("P3 Standard");
	await expect(priority.locator("svg")).toBeVisible();
	await editor.getByLabel("Title", { exact: true }).fill("Standard ticket");
	let created = page.waitForRequest(
		(request) => new URL(request.url()).pathname === "/api/tickets" && request.method() === "POST",
	);
	await editor.getByRole("button", { name: "Create", exact: true }).click();
	expect((await created).postDataJSON()).toMatchObject({ priority: "P3" });
	await expect(editor).toHaveCount(0);
	expect(f.tickets().at(-1)).toMatchObject({ title: "Standard ticket", priority: "P3" });
	await page.getByRole("button", { name: "Create ticket", exact: true }).click();
	editor = page.getByRole("dialog", { name: "Create ticket", exact: true });
	await choosePriority(editor, "P1 Major");
	await editor.getByLabel("Title", { exact: true }).fill("Major ticket");
	created = page.waitForRequest(
		(request) => new URL(request.url()).pathname === "/api/tickets" && request.method() === "POST",
	);
	await editor.getByRole("button", { name: "Create", exact: true }).click();
	expect((await created).postDataJSON()).toMatchObject({ priority: "P1" });
	await expect(editor).toHaveCount(0);
	expect(f.tickets().at(-1)).toMatchObject({ title: "Major ticket", priority: "P1" });
	const icon = (id: string, name: string) =>
		page.locator(`[data-ticket-id="${id}"]`).getByTitle(name, { exact: true });
	await expect(icon("TASK-3", "P3 Standard")).toBeVisible();
	await expect(icon("TASK-4", "P1 Major")).toHaveText("");
	await expect(page.getByRole("button", { name: "TASK-4 Major ticket", exact: true })).toHaveAccessibleDescription(
		"P1 Major",
	);
	await expect(icon("TASK-1", "P3 Standard")).toBeVisible();
	await page.reload();
	await expect(icon("TASK-4", "P1 Major")).toBeVisible();
	await expect(icon("TASK-3", "P3 Standard")).toBeVisible();
});

test("priority edits save in eligible states, retain the saved value on failure, and turn read-only when settled", async ({
	page,
}) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page, false, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await dialog.getByRole("tab", { name: "Details", exact: true }).click();
	const fields = dialog.getByRole("group", { name: "Fields", exact: true });
	const agents = dialog.getByRole("group", { name: "Agent Settings", exact: true });
	const priority = fields.getByRole("combobox", { name: "Priority", exact: true });
	await expect(fields.getByRole("combobox", { name: "Project", exact: true })).toBeVisible();
	await expect(fields.getByRole("group", { name: "Dependencies", exact: true })).toBeVisible();
	await expect(priority).toHaveText("P3 Standard");
	expect((await fields.boundingBox())!.y).toBeLessThan((await agents.boundingBox())!.y);
	let request = page.waitForRequest(
		(candidate) =>
			new URL(candidate.url()).pathname === "/api/tickets/TASK-1/priority" && candidate.method() === "PATCH",
	);
	await priority.press("ArrowDown");
	await priority.press("Home");
	await expect(dialog.getByRole("option", { name: "P0 Critical", exact: true }).locator("svg")).toBeVisible();
	await priority.press("Enter");
	expect((await request).postDataJSON()).toEqual({ priority: "P0" });
	await expect.poll(() => f.tickets()[0]!.priority).toBe("P0");
	await expect(page.locator('[data-ticket-id="TASK-1"]').getByTitle("P0 Critical", { exact: true })).toBeVisible();
	await expect(priority).toHaveText("P0 Critical");
	f.failSaves(true);
	await choosePriority(dialog, "P2 High");
	await expect(page.getByRole("alert").filter({ hasText: "unavailable" }).first()).toBeVisible();
	await expect(priority).toHaveText("P0 Critical");
	expect(f.tickets()[0]!.priority).toBe("P0");
	f.failSaves(false);
	await choosePriority(dialog, "P2 High");
	await expect.poll(() => f.tickets()[0]!.priority).toBe("P2");
	await expect(priority).toHaveText("P2 High");
	f.tickets()[0]!.status = "done";
	await publish("board");
	await expect(dialog.getByRole("combobox", { name: "Priority", exact: true })).toHaveCount(0);
	await expect(dialog.getByText("P2 High", { exact: true })).toBeVisible();
	f.tickets()[0]!.archivedAt = createdAt;
	await publish("board");
	await expect(dialog.getByText("Archived · Read only", { exact: true })).toBeVisible();
	await expect(dialog.getByText("P2 High", { exact: true })).toBeVisible();
});

test("in-progress ticket unlocks only the Implementer in Details and Chat", async ({ page }) => {
	await setup(page, false, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await dialog.getByRole("tab", { name: "Details", exact: true }).click();
	await expect(dialog.getByRole("combobox", { name: "Implementer", exact: true })).toBeEnabled();
	await expect(dialog.getByRole("combobox", { name: "Permissions", exact: true })).toBeDisabled();
	await expect(dialog.getByRole("combobox", { name: "Planner", exact: true })).toHaveCount(0);
	await dialog.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect(
		dialog
			.getByRole("tabpanel", { name: "Chat", exact: true })
			.getByRole("combobox", { name: "Planner", exact: true }),
	).toHaveCount(0);
});

test("an in-progress ticket hands its Implementer to another agent", async ({ page }) => {
	const f = await setup(page, false, true);
	await page.route("**/api/task-agents", (route) =>
		route.fulfill({
			json: [
				{
					id: projectId,
					name: "Hosted agent",
					models: [{ providerId: projectId, model: "test-model" }],
					retired: false,
				},
				{
					id: localAgentId,
					name: "Local agent",
					models: [{ providerId: projectId, model: "test-model" }],
					retired: false,
				},
			],
		}),
	);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await dialog.getByRole("tab", { name: "Details", exact: true }).click();
	const implementer = dialog.getByRole("combobox", { name: "Implementer", exact: true });
	await expect(implementer).toBeEnabled();
	const request = page.waitForRequest(
		(request) => new URL(request.url()).pathname === "/api/tickets/TASK-1/settings" && request.method() === "PATCH",
	);
	await chooseDropdown(implementer, localAgentId);
	expect((await request).postDataJSON()).toMatchObject({ implementerAgentId: localAgentId });
	await expect.poll(() => f.tickets()[0]!.executionSettings?.implementerAgentId).toBe(localAgentId);
	await expectDropdownValue(implementer, localAgentId);
});

test("busy creation blocks Back and rapid Back unwinds ticket entries", async ({ page }) => {
	await setup(page);
	let release = () => {};
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/tickets", async (route) => {
		if (route.request().method() === "POST") await pending;
		await route.fallback();
	});
	await page.getByRole("button", { name: "Create ticket", exact: true }).click();
	const editor = page.getByRole("dialog", { name: "Create ticket", exact: true });
	await editor.getByLabel("Title", { exact: true }).fill("Pending ticket");
	await editor.getByRole("button", { name: "Create", exact: true }).click();
	await expect(editor.getByRole("button", { name: "Saving…", exact: true })).toBeDisabled();
	await page.goBack();
	await expect(editor).toBeVisible();
	await expect(page.getByRole("dialog", { name: "Unsaved changes" })).toHaveCount(0);
	release();
	await expect(editor).toHaveCount(0);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await dialog.getByRole("tab", { name: "History", exact: true }).click();
	await dialog.getByRole("tab", { name: "Cost", exact: true }).click();
	await page.evaluate(() => {
		history.back();
		setTimeout(() => history.back(), 0);
	});
	await expect(dialog.getByRole("tab", { name: "Details", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.goBack();
	await expect(dialog).toHaveCount(0);
});

const setup = async (
	page: Page,
	crowded = false,
	agentic = false,
	review = false,
	conversationPlan = false,
	measured = false,
) => {
	const threadId = "123e4567-e89b-42d3-a456-426614174010";
	let messages = 0;
	let contextWindow: { used: number; max: number } | undefined = { used: 32000, max: 128000 };
	let compactionThresholdTokens: number | undefined = 64000;
	const modelOptions = {
		models: [
			{
				id: "test-model",
				name: "Test model",
				isDefault: true,
				supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
				defaultReasoningEffort: "high",
			},
			{ id: "other-model", name: "Other model", isDefault: false, supportedReasoningEfforts: [] },
		],
		skills: [{ name: "review", description: "Review changes" }],
	};
	let approved = false;
	let planCleared = false;
	let workflowOverride: Partial<TicketWorkflow> = {};
	let boardSettings = { ...defaultBoardSettings };
	let stopRequests = 0;
	let dockerReads = 0;
	const dockerCleanups: string[] = [];
	let docker: DockerOverview = {
		available: true,
		containers: [],
		statisticsAt: createdAt,
		statisticsStale: false,
		operation: null,
	};
	const approvals: unknown[] = [];
	let tickets: {
		id: string;
		epicId?: string | null;
		projectId: string | null;
		title: string;
		description: string;
		status: string;
		priority?: import("@forge/contracts/tickets").TicketPriority;
		createdAt: string;
		completedAt?: string;
		archivedAt?: string;
		dependencyIds?: string[];
		executionSettings?: import("@forge/contracts/tickets").TicketExecutionSettings;
		needsAttention?: true;
		agentStatus?: "queued" | "working";
		assignee?: { name: string; avatarColour: string; avatarSymbol: string };
		canReturnToBacklog?: true;
		resetting?: true;
		subtaskProgress?: {
			titles: string[];
			completedCount: number;
			currentState?: TicketWorkflow["state"];
		};
	}[] = [
		{
			id: "TASK-1",
			executionSettings: { providerId: projectId },
			projectId,
			title: "First task",
			description: "Scope",
			status: "backlog",
			createdAt,
		},
		{ id: "TASK-2", projectId, title: "Second task", description: "", status: "backlog", createdAt },
	];
	let failMove = false;
	let pickupOnReturn = false;
	const epics: Epic[] = [];
	let failArchive = false;
	let failEpicArchives = false;
	type ArchiveStream = "tickets" | "epics";
	const archiveCursors: Record<ArchiveStream, (number | undefined)[]> = { tickets: [], epics: [] };
	const failArchivedReads: Record<ArchiveStream, boolean | number> = { tickets: false, epics: false };
	let holdArchivedTickets: ((respond: () => Promise<void>) => Promise<void>) | undefined;
	let failSave = false;
	let failList = false;
	let hold: Promise<void> | undefined;
	let release = () => {};
	let held = 0;
	let threadPatch: Record<string, unknown> = {};
	const operations: string[] = [];
	if (agentic) {
		tickets[0]!.status = "in-progress";
		tickets[0]!.canReturnToBacklog = true;
	}
	if (agentic && !review) tickets[0]!.needsAttention = true;
	if (crowded)
		tickets = Array.from({ length: 60 }, (_, i) => ({
			id: `TASK-${i + 1}`,
			projectId,
			title: `Task ${i + 1}`,
			description: "Scope",
			status: i < 30 ? "backlog" : "todo",
			createdAt,
		}));
	await page.route(
		(url) => url.pathname.startsWith("/api/"),
		async (route) => {
			const path = new URL(route.request().url()).pathname;
			const method = route.request().method();
			if (path === "/api/settings") return route.fulfill({ json: defaultForgeSettings });
			if (path === "/api/tickets/notifications") return route.fulfill({ json: [] });
			if (path === "/api/tickets/archived" || path === "/api/epics/archived") {
				const stream = path === "/api/tickets/archived" ? "tickets" : "epics";
				const query = archivedPageQuerySchema.safeParse(
					Object.fromEntries(new URL(route.request().url()).searchParams),
				);
				if (!query.success) return route.fulfill({ status: 400, json: { error: "invalid-request" } });
				const { projectId: pageProjectId, after } = query.data;
				archiveCursors[stream].push(after);
				if (failArchivedReads[stream] === true || failArchivedReads[stream] === after)
					return route.fulfill({ status: 503, json: { error: "archive-unavailable" } });
				const numericId = (id: string) => Number(id.slice(id.indexOf("-") + 1));
				const summarizeEpic = (value: Epic) => {
					const children = tickets.filter((ticket) => !ticket.archivedAt && ticket.epicId === value.id);
					const counts = { backlog: 0, todo: 0, "in-progress": 0, done: 0 };
					for (const child of children) counts[child.status as keyof typeof counts]++;
					return {
						...value,
						counts,
						total: children.length,
						done: counts.done,
						complete: children.length > 0 && counts.done === children.length,
					};
				};
				const remaining = (
					path === "/api/tickets/archived"
						? (tickets as {
								id: string;
								projectId: string | null;
								epicId?: string | null;
								archivedAt?: string;
							}[])
						: (epics as { id: string; projectId: string | null; archivedAt?: string }[])
				)
					.filter((record) => record.archivedAt && record.projectId === pageProjectId)
					.sort((a, b) => numericId(a.id) - numericId(b.id))
					.filter((record) => after === undefined || numericId(record.id) > after);
				const items = remaining.slice(0, 100);
				const nextCursor = remaining.length > items.length ? numericId(items.at(-1)!.id) : null;
				if (path === "/api/epics/archived")
					return route.fulfill({
						json: { items: items.map((value) => summarizeEpic(value as Epic)), nextCursor },
					});
				const parentEpics = [
					...new Set(items.map((ticket) => (ticket as { epicId?: string | null }).epicId).filter(Boolean)),
				]
					.map((id) => epics.find((epic) => epic.id === id))
					.filter((epic): epic is Epic => Boolean(epic?.archivedAt))
					.map(summarizeEpic);
				const body = JSON.stringify({ items, nextCursor, parentEpics });
				const respond = () => route.fulfill({ contentType: "application/json", body });
				const heldResponse = holdArchivedTickets;
				holdArchivedTickets = undefined;
				return heldResponse ? heldResponse(respond) : respond();
			}
			if (path === "/api/epics" || path.startsWith("/api/epics/")) {
				const summarize = (value: Epic) => {
					const children = tickets.filter((ticket) => !ticket.archivedAt && ticket.epicId === value.id);
					const counts = { backlog: 0, todo: 0, "in-progress": 0, done: 0 };
					for (const child of children) counts[child.status as keyof typeof counts]++;
					return {
						...value,
						counts,
						total: children.length,
						done: counts.done,
						complete: children.length > 0 && counts.done === children.length,
					};
				};
				if (path.endsWith("/archive") && method === "POST") {
					const target = epics.find((value) => value.id === path.split("/")[3]);
					if (!target) return route.fulfill({ status: 404, json: { error: "epic-not-found" } });
					if (failEpicArchives) return route.fulfill({ status: 409, json: { error: "ticket-conflict" } });
					operations.push("archive-epic");
					target.archivedAt = createdAt;
					for (const ticket of tickets)
						if (ticket.epicId === target.id && !ticket.archivedAt) ticket.archivedAt = createdAt;
					return route.fulfill({
						json: {
							...summarize(target),
							children: tickets.filter((ticket) => ticket.epicId === target.id),
						},
					});
				}
				if (method !== "GET" && failSave)
					return route.fulfill({ status: 503, json: { error: "epic-unavailable" } });
				let epic = epics.find((value) => value.id === path.split("/")[3]);
				if (method === "POST") {
					epic = { ...route.request().postDataJSON(), id: `EPIC-${epics.length + 1}`, projectId, createdAt };
					epics.push(epic!);
				} else if (method === "PATCH" && epic) Object.assign(epic, route.request().postDataJSON());
				if (method === "GET" && path === "/api/epics")
					return route.fulfill({
						json: epics
							.filter(
								(value) =>
									!value.archivedAt
									|| new URL(route.request().url()).searchParams.get("includeArchived") === "true",
							)
							.map(summarize),
					});
				if (!epic) return route.fulfill({ status: 404, json: { error: "epic-not-found" } });
				return route.fulfill({
					status: method === "POST" ? 201 : 200,
					json: {
						...summarize(epic),
						children: tickets.filter(
							(ticket) => ticket.epicId === epic!.id && (!ticket.archivedAt || !!epic!.archivedAt),
						),
					},
				});
			}
			if (path === "/api/board/docker") {
				dockerReads++;
				return route.fulfill({ json: docker });
			}
			if (path.startsWith("/api/board/docker/") && path.endsWith("/cleanup")) {
				const target = path.includes("/containers/") ? path.split("/")[5]! : "all";
				dockerCleanups.push(target);
				docker = {
					...docker,
					operation: {
						id: "123e4567-e89b-42d3-a456-426614174099",
						target,
						status: "running",
						progress: "Removing containers",
						failures: [],
						retained: [],
						remaining: null,
					},
				};
				return route.fulfill({ status: 202, json: docker.operation });
			}
			if (path === "/api/task-agents")
				return route.fulfill({
					json: [
						{
							id: projectId,
							name: "Default agent",
							models: [{ providerId: projectId, model: "test-model" }],
							retired: false,
						},
					],
				});
			if (path === "/api/model-providers")
				return route.fulfill({ json: [{ id: projectId, name: "OpenAI", kind: "openai", retired: false }] });
			if (path.endsWith("/model-options") || path.endsWith("/options"))
				return route.fulfill({ json: modelOptions });
			if (path.endsWith("/files")) return route.fulfill({ json: ["src/main.ts", "README.md"] });
			if (path.startsWith("/api/tickets/") && path.endsWith("/history")) {
				const history = historyFixture(path.split("/")[3]!);
				const after = Number(new URL(route.request().url()).searchParams.get("after") ?? 0);
				return route.fulfill({
					json: { ...history, events: history.events.filter((event) => event.id > after) },
				});
			}
			if (path.startsWith("/api/tickets/") && path.endsWith("/settings")) {
				const ticket = tickets.find((value) => value.id === path.split("/")[3])!;
				ticket.executionSettings = route.request().postDataJSON();
				return route.fulfill({ json: ticket });
			}
			if (path === "/api/board/settings") {
				if (method === "PATCH") boardSettings = { ...boardSettings, ...route.request().postDataJSON() };
				return route.fulfill({ json: boardSettings });
			}
			if (path.endsWith("/board/settings"))
				return route.fulfill({ json: { requiredWorkflowPath: null, workflows: [], unavailableReason: null } });
			if (path === "/api/board/settings/stop") {
				stopRequests++;
				boardSettings = { ...boardSettings, dispatch: "stopped" };
				return route.fulfill({
					json: {
						settings: boardSettings,
						requested: stopRequests === 1 ? 2 : 0,
						recovered: 1,
						failed: stopRequests === 1 ? 1 : 0,
					},
				});
			}
			if (
				path.endsWith("/workflow")
				|| path.endsWith("/chat-threads")
				|| path.endsWith("/messages")
				|| path.endsWith("/approve")
				|| path.endsWith("/clear-plan")
				|| path.endsWith("/reconcile")
			) {
				if (path.endsWith("/clear-plan")) {
					operations.push("clear-plan");
					planCleared = true;
				}
				if (path.endsWith("/reconcile")) operations.push("reconcile");
				if (path.endsWith("/messages")) messages++;
				if (path.endsWith("/approve")) {
					approvals.push(route.request().postDataJSON());
					approved = true;
					delete tickets[0]!.needsAttention;
					tickets[0]!.agentStatus = "queued";
				}
				const workflow: TicketWorkflow = {
					ticketId: path.split("/")[3]!,
					phase: review || approved ? "implementation" : "planning",
					state: review ? "running" : approved ? "queued" : "idle",
					mergeAttempts: 0,
					...(review ? { implementerId: threadId } : {}),
					...(agentic && !planCleared
						? {
								plannerId: threadId,
								plan: {
									revision: 1,
									text: "## Search plan\n\n1. Add **filtering**.\n\n<script>unsafe</script>",
								},
							}
						: {}),
					...workflowOverride,
				};
				if (path.endsWith("/chat-threads")) {
					const rows = new Map();
					for (const [id, phase] of [
						[workflow.plannerId, "planning"],
						...(workflow.previousImplementerIds ?? []).map((id) => [id, "implementation"]),
						[workflow.implementerId, "implementation"],
						[workflow.reviewerId, "code-review"],
					]) {
						if (id) rows.set(id, { id, phase, createdAt });
					}
					return route.fulfill({ json: [...rows.values()] });
				}
				return route.fulfill({ json: workflow });
			}
			if (path.startsWith("/api/agents/")) {
				if (path.endsWith("/events"))
					return route.fulfill({ status: 200, contentType: "text/event-stream", body: "data: changed\n\n" });
				const agentView = {
					thread: {
						id: threadId,
						projectId,
						workspaceId: threadId,
						title: "Planning",
						createdAt,
						status: review ? "waiting" : "completed",
						...(review || measured ? { turnId: "turn" } : {}),
						...threadPatch,
					},
					items: [
						...Array.from({ length: 30 }, (_, i) => ({
							id: `item-${i}`,
							role: i % 2 ? "user" : "assistant",
							text: `Planning message ${i}: implement search with tests.`,
						})),
						...(conversationPlan
							? [
									{
										id: "conversation-plan",
										role: "assistant",
										kind: "plan",
										text: "## Search plan\n\n1. Add **filtering**.\n\n<script>unsafe</script>",
									},
								]
							: []),
					],
					requests: review
						? [
								{ id: "approval", kind: "command", description: "Execute", questions: [] },
								{
									id: "input",
									kind: "input",
									description: "Clarify",
									questions: [{ id: "scope", question: "Which files?", secret: false, options: [] }],
								},
							]
						: [],
					truncated: review,
					contextWindow,
					compactionThresholdTokens,
					...(measured
						? {
								performance: {
									turnId: "turn",
									inputTokens: 200534,
									cachedInputTokens: 20053,
									outputTokens: 100,
									requestCount: 1,
									requestDurationMs: 5000,
									firstTokenLatencyMs: 1000,
									generationDurationMs: 4000,
									state: "complete",
								},
							}
						: {}),
				};
				// The chat reads its transcript from the updates endpoint, which serves a snapshot envelope.
				return route.fulfill({
					json: path.endsWith("/updates") ? { kind: "snapshot", cursor: null, view: agentView } : agentView,
				});
			}
			if (path === "/api/projects")
				return route.fulfill({
					json: [
						{ id: projectId, name: "Forge", status: "ready", createdAt },
						{
							id: referenceProjectId,
							name: "Reference repo",
							status: "ready",
							createdAt,
						},
					],
				});
			if (path === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			if (path.endsWith("/tickets")) {
				if (method === "POST") {
					if (failSave) return route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
					const parsed = createTicketSchema.safeParse(route.request().postDataJSON());
					if (!parsed.success) return route.fulfill({ status: 400, json: { error: "invalid-request" } });
					const ticket = {
						...parsed.data,
						id: `TASK-${tickets.length + 1}`,
						status: "backlog",
						createdAt,
					};
					tickets.push(ticket);
					return route.fulfill({ status: 201, json: ticket });
				}
				if (hold) {
					held++;
					await hold;
					operations.push("read");
				}
				if (failList) return route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
				return route.fulfill({
					json: tickets.filter(
						(ticket) =>
							new URL(route.request().url()).searchParams.get("includeArchived") === "true"
							|| !ticket.archivedAt,
					),
				});
			}
			if (path.startsWith("/api/tickets/")) {
				const ticket = tickets.find((value) => value.id === path.split("/")[3])!;
				if (path.endsWith("/parent") && method === "PATCH") {
					operations.push("parent");
					const body = route.request().postDataJSON() as { epicId?: string | null } | undefined;
					const requested = body && Object.hasOwn(body, "epicId") ? body.epicId : undefined;
					if (requested === null) {
						if (ticket) ticket.epicId = undefined;
						return route.fulfill({ json: ticket });
					}
					const target =
						typeof requested === "string" ? epics.find((value) => value.id === requested) : undefined;
					if (!ticket || !target || target.archivedAt || target.projectId !== ticket.projectId)
						return route.fulfill({ status: 409, json: { error: "invalid-request" } });
					ticket.epicId = requested;
					return route.fulfill({ json: ticket });
				}
				if (path.endsWith("/priority") && method === "PATCH") {
					operations.push("priority");
					if (failSave) return route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
					const body = route.request().postDataJSON() as { priority?: unknown } | undefined;
					const parsed = ticketPrioritySchema.safeParse(
						body && typeof body === "object" ? (body as Record<string, unknown>)["priority"] : undefined,
					);
					if (!parsed.success) return route.fulfill({ status: 400, json: { error: "invalid-request" } });
					if (!ticket || ticket.archivedAt || ticket.status === "done")
						return route.fulfill({ status: 409, json: { error: "ticket-conflict" } });
					ticket.priority = parsed.data;
					return route.fulfill({ json: ticket });
				}
				if (path.endsWith("/archive") && method === "POST") {
					operations.push("archive");
					if (failArchive) return route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
					ticket.archivedAt = createdAt;
					return route.fulfill({ json: ticket });
				}
				if (path.endsWith("/move")) {
					operations.push("move");
					if (failMove) return route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
					const { status, beforeId } = route.request().postDataJSON();
					if (pickupOnReturn && ticket.status === "todo" && status === "backlog") {
						ticket.status = "in-progress";
						ticket.canReturnToBacklog = true;
						return route.fulfill({ status: 409, json: { error: "ticket-conflict" } });
					}
					if (ticket.status === "in-progress" && agentic) {
						ticket.resetting = true;
						workflowOverride = {
							state: "resetting",
							resetStage: "stopping",
							plannerId: undefined,
							implementerId: undefined,
						};
					}
					ticket.status = status;
					if (status === "todo") ticket.canReturnToBacklog = true;
					else delete ticket.canReturnToBacklog;
					tickets = tickets.filter((value) => value.id !== ticket.id);
					const index = tickets.findIndex((value) => value.id === beforeId);
					tickets.splice(index < 0 ? tickets.length : index, 0, ticket);
				} else if (method === "PATCH") {
					if (failSave) return route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
					Object.assign(ticket, route.request().postDataJSON());
				}
				return route.fulfill({ json: ticket });
			}
			if (path.endsWith("/branches")) return route.fulfill({ json: [{ name: "main", sha: "a".repeat(40) }] });
			if (path.endsWith("/tree"))
				return route.fulfill({ json: { path: "", head: "a".repeat(40), entries: [], truncated: false } });
			return route.fulfill({ status: 404, json: {} });
		},
	);
	await page.goto(boardPath);
	await expect(page).toHaveURL(boardPath);
	return {
		setWorkflow: (value: Partial<TicketWorkflow>) => {
			workflowOverride = value;
		},
		finishReset: () => {
			delete tickets.find((ticket) => ticket.id === "TASK-1")!.resetting;
			workflowOverride = { state: "idle", phase: "planning", plannerId: undefined, implementerId: undefined };
		},
		failReset: () => {
			workflowOverride = {
				...workflowOverride,
				resetStage: "cleanup",
				resetError: "Cleanup failed. Will retry automatically.",
			};
		},
		pickupOnReturn: () => {
			pickupOnReturn = true;
		},
		epics,
		tickets: () => tickets,
		failSaves: (value: boolean) => {
			failSave = value;
		},
		failLists: (value: boolean) => {
			failList = value;
		},
		setDocker: (value: Partial<DockerOverview>) => {
			docker = { ...docker, ...value };
		},
		dockerReads: () => dockerReads,
		dockerCleanups,
		setAgentStatus: (agentStatus?: "queued" | "working", needsAttention?: true) => {
			tickets[0]!.status = "in-progress";
			tickets[0]!.agentStatus = agentStatus;
			tickets[0]!.needsAttention = needsAttention;
		},
		setAssignee: (assignee?: { name: string; avatarColour: string; avatarSymbol: string }) => {
			if (assignee) tickets[0]!.assignee = assignee;
			else delete tickets[0]!.assignee;
		},
		setThread: (patch: Record<string, unknown>) => {
			threadPatch = patch;
		},
		setContext: (window: typeof contextWindow, threshold?: number) => {
			contextWindow = window;
			compactionThresholdTokens = threshold;
		},
		setTitle: (title: string) => {
			tickets[0]!.title = title;
		},
		operations,
		held: () => held,
		blockReads: () => {
			hold = new Promise<void>((resolve) => {
				release = resolve;
			});
		},
		releaseReads: () => {
			release();
			hold = undefined;
		},
		messages: () => messages,
		stopRequests: () => stopRequests,
		approvals,
		setArchiveFailure: (value: boolean) => {
			failArchive = value;
		},
		archiveReads: () => ({ tickets: archiveCursors.tickets.length, epics: archiveCursors.epics.length }),
		archiveCursors,
		failArchivedReads: (stream: ArchiveStream, value: boolean | number) => {
			failArchivedReads[stream] = value;
		},
		holdNextArchivedTickets: () => {
			const requested = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			const served = Promise.withResolvers<void>();
			holdArchivedTickets = async (respond) => {
				requested.resolve();
				await release.promise;
				try {
					await respond();
				} finally {
					served.resolve();
				}
			};
			return { requested: requested.promise, release: release.resolve, served: served.promise };
		},
		failEpicArchives: (value: boolean) => {
			failEpicArchives = value;
		},
		failMoves: (value = true) => {
			failMove = value;
		},
	};
};

const dragToReady = async (page: Page, id = "TASK-1") => {
	const dialog = page.getByRole("dialog", { name: id, exact: true });
	await expect(dialog).toBeVisible();
	await page.emulateMedia({ reducedMotion: "reduce" });
	const backlog = new URL(page.url()).pathname === backlogPath;
	await dialog.getByRole("button", { name: "Close ticket" }).click();
	await expect(dialog).toBeHidden();
	if (backlog) await page.goto(boardPath);
	await page.getByRole("button", { name: `Drag ${id}`, exact: true }).hover();
	await page.mouse.down();
	const ready = page.getByRole("region", { name: "Ready for development", exact: true });
	const target = (await ready.boundingBox())!;
	await page.mouse.move(target.x + 100, target.y + 100, { steps: 8 });
	await expect(ready.locator(".ticket-drop-placeholder")).toBeVisible();
	await page.mouse.up();
	await expect(ready.locator(`[data-ticket-id="${id}"]`)).toBeAttached();
	if (backlog) await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("button", { name: new RegExp(`^${id} `) }).click();
};

const switchProject = async (page: Page, name: string) => {
	await page.getByRole("button", { name: "Switch project" }).click();
	await page.getByRole("group", { name: "Switch project" }).getByRole("link", { name, exact: true }).click();
};

const rowLabels = async (region: Locator) =>
	region
		.locator("button.backlog-open")
		.evaluateAll((elements) => elements.map((element) => element.getAttribute("aria-label")));

const confirmReturn = async (page: Page) => {
	await page.getByRole("button", { name: "Ticket actions" }).click();
	await page.getByRole("button", { name: "Return to backlog", exact: true }).click();
	await page
		.getByRole("dialog", { name: "Return TASK-1 to backlog?", exact: true })
		.getByRole("button", { name: "Return to backlog", exact: true })
		.click();
};

for (const conversationPlan of [false, true]) {
	for (const width of [1280, 390]) {
		test(`Chat approval aligns right and submits once (conversation: ${conversationPlan}, ${width}px)`, async ({
			page,
		}) => {
			await page.setViewportSize({ width, height: 850 });
			const f = await setup(page, false, true, false, conversationPlan);
			await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
			const chat = page.getByRole("tabpanel", { name: "Chat", exact: true });
			await chat.getByRole("button", { name: "Attempt 1", exact: true }).click();
			const approve = chat.getByRole("button", { name: "Approve plan", exact: true });
			await expect(approve).toBeVisible();
			const article = chat
				.getByRole("article")
				.filter({ has: page.getByRole("button", { name: "Approve plan", exact: true }) });
			await expect(article.getByRole("heading", { name: "Search plan" })).toBeVisible();
			await page
				.locator("main")
				.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
			const message = (await article.boundingBox())!;
			const button = (await approve.boundingBox())!;
			expect(button.x + button.width).toBeCloseTo(message.x + message.width, 0);
			const plan = (await article.getByRole("list").boundingBox())!;
			expect(button.y).toBeGreaterThanOrEqual(plan.y + plan.height);
			await approve.evaluate((el: HTMLButtonElement) => {
				el.click();
				el.click();
			});
			await expect.poll(() => f.approvals).toEqual([{ revision: 1 }]);
			await expect(approve).toHaveCount(0);
		});
	}
}

for (const view of ["Board", "Backlog"]) {
	test(`return confirmation cancels, retries, and follows eligibility in ${view}`, async ({ page }) => {
		const publish = await mockLiveUpdates(page);
		const f = await setup(page, false, true);
		if (view === "Backlog") await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const details = page.getByRole("dialog", { name: "TASK-1", exact: true });
		const trigger = details.getByRole("button", { name: "Ticket actions", exact: true });
		const openReturn = async () => {
			await trigger.click();
			await details.getByRole("button", { name: "Return to backlog", exact: true }).click();
		};
		const confirmation = page.getByRole("dialog", { name: "Return TASK-1 to backlog?", exact: true });
		const confirm = confirmation.getByRole("button", { name: "Return to backlog", exact: true });
		await openReturn();
		await expect(confirmation).toContainText("execution worktree and unmerged branch");
		expect(f.operations).toEqual([]);
		await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(trigger).toBeFocused();
		await openReturn();
		await page.keyboard.press("Escape");
		await expect(confirmation).toBeHidden();
		await expect(details).toBeVisible();
		await expect(trigger).toBeFocused();
		expect(f.tickets()[0]!.status).toBe("in-progress");
		expect(f.operations).toEqual([]);
		await openReturn();
		delete f.tickets()[0]!.canReturnToBacklog;
		await publish("board");
		await expect(confirm).toBeDisabled();
		f.tickets()[0]!.canReturnToBacklog = true;
		await publish("board");
		await expect(confirm).toBeEnabled();
		f.failMoves();
		await confirm.click();
		await expect(confirmation.getByRole("alert")).toContainText("Tickets are unavailable");
		await expect(confirm).toBeEnabled();
		f.failMoves(false);
		await confirm.evaluate((button: HTMLButtonElement) => {
			button.click();
			button.click();
		});
		await expect(confirmation).toBeHidden();
		await expect(details).toBeVisible();
		await expect(details.getByText("Stopping ticket agents…", { exact: true })).toBeVisible();
		expect(f.operations.filter((op) => op === "move")).toHaveLength(2);
		f.failReset();
		await publish("workflow");
		await expect(details.getByText("Removing abandoned work…", { exact: true })).toBeVisible();
		f.finishReset();
		await publish("board", "workflow");
		await details.getByRole("tab", { name: "Details", exact: true }).click();
		await expect(details.getByRole("button", { name: /^Edit title:/ })).toBeEnabled();
	});
}

for (const width of [1280, 768, 600, 390, 320]) {
	test(`ticket details title, tabs and status align at ${width}px`, async ({ page }) => {
		const publish = await mockLiveUpdates(page);
		await page.setViewportSize({ width, height: 850 });
		await page.emulateMedia({ reducedMotion: "reduce" });
		const f = await setup(page);
		f.epics.push({ id: "EPIC-1", projectId, title: "Full epic title", description: "", createdAt });
		f.tickets()[0]!.epicId = "EPIC-1";
		await publish("board");
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const details = page.getByRole("dialog", { name: "TASK-1", exact: true });
		const tab = details.getByRole("tab", { name: "Details", exact: true });
		const contentLeft = await tab.locator("svg").evaluate((el) => el.getBoundingClientRect().left);
		const title = details.locator(".ticket-title");
		const textLeft = (locator: Locator) =>
			locator.evaluate((el) => {
				const range = document.createRange();
				range.selectNodeContents(el);
				return range.getBoundingClientRect().left;
			});
		await expect(title).toHaveCSS("font-size", width <= 600 ? "17.6px" : "22px");
		expect(await textLeft(title.getByRole("button"))).toBeCloseTo(contentLeft, 0);
		await title.getByRole("button").click();
		const input = details.getByRole("textbox", { name: "Title", exact: true });
		const inputLeft = await input.evaluate(
			(el) => el.getBoundingClientRect().left + parseFloat(getComputedStyle(el).paddingLeft) + el.clientLeft,
		);
		expect(inputLeft).toBeCloseTo(contentLeft, 0);
		await details.getByRole("button", { name: "Discard title changes" }).click();
		await expect(details.getByRole("button", { name: "EPIC-1", exact: true })).toHaveAttribute(
			"title",
			"EPIC-1 · Full epic title",
		);
		await expect(page.getByLabel("Status", { exact: true })).toHaveText("Backlog");
		await expect(details.getByRole("combobox", { name: "Status", exact: true })).toHaveCount(0);
		f.tickets()[0]!.status = "todo";
		f.tickets()[0]!.canReturnToBacklog = true;
		await publish("board");
		await expect(page.getByLabel("Status", { exact: true })).toHaveText("Ready for development");
		expect(await textLeft(title)).toBeCloseTo(contentLeft, 0);
		const size = width <= 600 ? 32 : 36;
		for (const name of ["Ticket actions", "Close ticket"]) {
			expect(await details.getByRole("button", { name, exact: true }).boundingBox()).toMatchObject({
				width: size,
				height: size,
			});
		}
		const row = details.locator(".ticket-details-heading");
		const status = row.getByRole("status");
		const truncates = await status.evaluate((el) => {
			el.textContent = "A very long execution label that must truncate within its own available space ".repeat(3);
			const range = document.createRange();
			range.selectNodeContents(el);
			return range.getBoundingClientRect().width > el.clientWidth;
		});
		await expect(status).toHaveCSS("text-align", "right");
		await expect(status).toHaveCSS("white-space", "nowrap");
		await expect(status).toHaveCSS("text-overflow", "ellipsis");
		await expect(status).toHaveCSS("overflow", "hidden");
		expect(truncates).toBe(true);
		const keysBox = (await row.locator(".ticket-details-key-row").boundingBox())!;
		const statusBox = (await status.boundingBox())!;
		const actionsBox = (await row.locator(".ticket-details-actions").boundingBox())!;
		expect(statusBox.x).toBeGreaterThanOrEqual(keysBox.x + keysBox.width);
		expect(statusBox.x + statusBox.width).toBeLessThanOrEqual(actionsBox.x);
		for (const box of [keysBox, statusBox, actionsBox]) {
			expect(box.y + box.height / 2).toBeCloseTo(actionsBox.y + actionsBox.height / 2, 0);
		}
		expect((await row.boundingBox())!.height).toBe(size);
		expect(await row.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await expect(details.locator(".ticket-sections-row").getByRole("status")).toHaveCount(0);
		if (width >= 390) expect(await details.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
		await tab.focus();
		await tab.press("ArrowRight");
		await expect(details.getByRole("tab", { name: "Diff", exact: true })).toBeFocused();
		await page.keyboard.press("End");
		await expect(details.getByRole("tab", { name: "Cost", exact: true })).toBeFocused();
		const actions = details.getByRole("button", { name: "Ticket actions" });
		const url = page.url();
		await actions.click();
		await expect(actions).toHaveAttribute("aria-expanded", "true");
		const popup = details.getByRole("group", { name: "Ticket actions" });
		await expect(popup.getByRole("button", { name: "Return to backlog" })).toBeVisible();
		const box = (await popup.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(width);
		await page.keyboard.press("Escape");
		await expect(actions).toBeFocused();
		await expect(actions).toHaveAttribute("aria-expanded", "false");
		await actions.press("Space");
		await expect(actions).toHaveAttribute("aria-expanded", "true");
		await page.mouse.click(10, 800);
		await expect(actions).toHaveAttribute("aria-expanded", "false");
		expect(page.url()).toBe(url);
	});
}

for (const width of [1280, 390]) {
	test(`return header retains details, polls cleanup, and clears saved plan at ${width}px`, async ({ page }) => {
		const publish = await mockLiveUpdates(page);
		await page.setViewportSize({ width, height: 850 });
		const f = await setup(page, false, true);
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await page.getByRole("tab", { name: "Details", exact: true }).click();
		await expect(dialog.getByRole("button", { name: "Clear plan", exact: true })).toHaveCount(0);
		const returning = dialog.getByRole("button", { name: "Ticket actions", exact: true });
		await returning.focus();
		await returning.press("Enter");
		await dialog.getByRole("button", { name: "Return to backlog", exact: true }).click();
		await page
			.getByRole("dialog", { name: "Return TASK-1 to backlog?", exact: true })
			.getByRole("button", { name: "Return to backlog", exact: true })
			.click();
		await expect(dialog).toBeVisible();
		await expect(dialog.getByLabel("Status", { exact: true })).toHaveText("Backlog");
		await expect(dialog.getByText("Stopping ticket agents…", { exact: true })).toBeVisible();
		await expect(dialog.getByRole("combobox", { name: "Status", exact: true })).toHaveCount(0);
		await expect(dialog.getByRole("button", { name: "Clear plan", exact: true })).toBeDisabled();
		await expect(dialog.getByRole("button", { name: "Ticket actions" })).toBeDisabled();
		f.failReset();
		await publish("workflow");
		await expect(dialog.getByText("Removing abandoned work…", { exact: true })).toBeVisible();
		await expect(page.getByRole("alert")).toContainText("Cleanup failed");
		await dialog.getByRole("button", { name: "Retry cleanup", exact: true }).click();
		await expect.poll(() => f.operations).toContain("reconcile");
		f.finishReset();
		await publish("board", "workflow");
		const clear = dialog.getByRole("button", { name: "Clear plan", exact: true });
		await expect(clear).toBeEnabled();
		await clear.focus();
		await clear.press("Enter");
		await expect(clear).toHaveCount(0);
		await expect(dialog.getByText("Search plan", { exact: true })).toHaveCount(0);
		await expect(dialog.getByRole("combobox", { name: "Status", exact: true })).toHaveCount(0);
		expect(f.operations.filter((op) => op === "move")).toHaveLength(1);
		expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
	});
}

for (const status of ["backlog", "todo"] as const) {
	test(`In progress drag to ${status} shares abandonment transitions`, async ({ page }) => {
		await page.emulateMedia({ reducedMotion: "reduce" });
		const f = await setup(page, false, true);
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		await page.getByRole("tab", { name: "Details", exact: true }).click();
		await expect(page.getByLabel("Status", { exact: true })).toHaveText("In progress");
		await page.getByRole("button", { name: "Close ticket", exact: true }).click();
		await expect(page.getByRole("dialog", { name: "TASK-1", exact: true })).toBeHidden();
		await page.getByRole("button", { name: "Drag TASK-1", exact: true }).hover();
		await page.mouse.down();
		const region = page.getByRole("region", {
			name: status === "backlog" ? "Backlog" : "Ready for development",
			exact: true,
		});
		const box = (await region.boundingBox())!;
		await page.mouse.move(box.x + 100, box.y + 100, { steps: 8 });
		await expect(region.locator(".ticket-drop-placeholder")).toBeVisible();
		await page.mouse.up();
		await expect(region.getByText("First task", { exact: true })).toBeVisible();
		expect(f.tickets().find((ticket) => ticket.id === "TASK-1")).toMatchObject({ status, resetting: true });
	});
}

for (const view of ["board", "backlog"]) {
	test(`unclaimed Ready confirms return in ${view} and restores editing`, async ({ page }) => {
		const f = await setup(page);
		if (view === "backlog") await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await dragToReady(page);
		await dialog.getByRole("tab", { name: "Details", exact: true }).click();
		await expect(dialog.getByRole("button", { name: /^Edit title:/ })).toHaveCount(0);
		await confirmReturn(page);
		await dialog.getByRole("button", { name: /^Edit title:/ }).click();
		await expect(dialog.getByRole("combobox", { name: "Add epic" })).toBeEnabled();
		await dialog.getByLabel("Title", { exact: true }).fill("Returned scope");
		await dialog.getByLabel("Title", { exact: true }).press("Enter");
		await expect(dialog.getByRole("button", { name: /^Edit title:/ })).toHaveText("Returned scope");
		await expect(dialog.getByRole("combobox", { name: "Project", exact: true })).toBeEnabled();
		await dragToReady(page);
		await expect(dialog.getByLabel("Status", { exact: true })).toHaveText("Ready for development");
		expect(f.tickets().find((ticket) => ticket.id === "TASK-1")).toMatchObject({
			title: "Returned scope",
			projectId,
			status: "todo",
		});
	});
}

test("Ready drag returns to Backlog and stale return refreshes pickup eligibility", async ({ page }) => {
	const f = await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await dragToReady(page);
	await page.getByRole("button", { name: "Close ticket", exact: true }).click();
	const handle = page.getByRole("button", { name: "Drag TASK-1", exact: true });
	await handle.hover();
	await page.mouse.down();
	const target = (await page.getByRole("region", { name: "Backlog", exact: true }).boundingBox())!;
	await page.mouse.move(target.x + 100, target.y + 100, { steps: 8 });
	await expect(page.locator(".ticket-drop-placeholder")).toBeVisible();
	await page.mouse.up();
	await expect(page.getByRole("region", { name: "Backlog", exact: true }).getByText("First task")).toBeVisible();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await dragToReady(page);
	f.pickupOnReturn();
	await confirmReturn(page);
	await expect(page.getByLabel("Status", { exact: true })).toHaveText("In progress");
	await expect(page.getByRole("combobox", { name: "Status", exact: true })).toHaveCount(0);
	const confirmation = page.getByRole("dialog", { name: "Return TASK-1 to backlog?", exact: true });
	await expect(confirmation.getByRole("alert")).toContainText("This transition is not available");
	await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
	await page.getByRole("tab", { name: "Details", exact: true }).click();
	await expect(page.getByRole("button", { name: /^Edit title:/ })).toHaveCount(0);
});

test("Project Backlog and the global notification bell preserve browser history", async ({ page }) => {
	await setup(page);
	const projectTabs = page.getByRole("tablist", { name: "Project sections" });
	const nav = page.getByRole("navigation", { name: "Forge" });
	await expect(nav.getByRole("link", { name: "Backlog", exact: true })).toHaveCount(0);
	const backlog = projectTabs.getByRole("tab", { name: "Backlog", exact: true });
	const notifications = nav.getByRole("link", { name: /^Notifications/ });
	await backlog.click();
	await expect(backlog).toHaveAttribute("aria-selected", "true");
	await expect(page).toHaveURL(backlogPath);
	await notifications.click();
	await expect(page).toHaveURL("/notifications");
	await expect(notifications).toHaveAttribute("aria-current", "page");
	await page.goBack();
	await backlog.click();
	await expect(backlog).toBeFocused();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await page.reload();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(dialog).toBeVisible();
	await dialog.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL(backlogPath);
	await page.goto("/tasks?view=unknown&ticket=TASK-2");
	await expect(page).toHaveURL(`${backlogPath}?ticket=TASK-2&tab=details`);
	await expect(backlog).toHaveAttribute("aria-selected", "true");
	await expect(page.getByRole("dialog", { name: "TASK-2", exact: true })).toBeVisible();
});

test("Backlog actions share a row with Filters at desktop and mobile widths", async ({ page }) => {
	await setup(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto(`${backlogPath}?ticket=TASK-1`);
	const actions = page.getByRole("group", { name: "Backlog actions" });
	const filters = page.getByRole("button", { name: "Filters", exact: true });
	const createTicket = actions.getByRole("button", { name: "Create ticket", exact: true });
	await expect(actions).toBeVisible();
	for (const width of [1440, 1165, 390]) {
		if (width === 390) await page.getByRole("button", { name: "Close ticket" }).click();
		await page.setViewportSize({ width, height: 900 });
		const actionBox = (await actions.boundingBox())!;
		const filterBox = (await filters.boundingBox())!;
		expect(actionBox.y).toBeCloseTo(filterBox.y, 0);
		const ticketBox = (await createTicket.boundingBox())!;
		expect(ticketBox.y).toBeCloseTo(filterBox.y, 0);
		expect(filterBox.x + filterBox.width).toBeLessThan(ticketBox.x);
		expect(ticketBox.x + ticketBox.width).toBeCloseTo(actionBox.x + actionBox.width, 0);
	}
	await filters.click();
	await expect(page.getByRole("checkbox", { name: "Show done" })).toBeVisible();
});

test("Board keeps Create ticket labeled at narrow widths", async ({ page }) => {
	await setup(page);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.goto(`${boardPath}?ticket=TASK-1`);
	const create = page.getByRole("button", { name: "Create ticket", exact: true });
	await expect(create).toHaveAccessibleName("Create ticket");
	await expect.poll(() => create.innerText()).toBe("Create ticket");
	await page.setViewportSize({ width: 1165, height: 900 });
	await expect.poll(() => create.innerText()).toBe("Create ticket");
	await page.getByRole("button", { name: "Close ticket" }).click();
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(create).toBeVisible();
	await expect.poll(() => create.innerText()).toBe("Create ticket");
	await create.click();
	await expect(page.getByRole("dialog", { name: "Create ticket" })).toBeVisible();
});

test("backlog sorts visible tickets and polling retains an open completed or archived ticket", async ({ page }) => {
	await page.clock.install();
	const f = await setup(page);
	f.tickets()[0]!.status = "todo";
	f.tickets()[0]!.agentStatus = "queued";
	f.tickets().push({ ...f.tickets()[0]!, id: "TASK-3", status: "done" });
	f.tickets().push({ ...f.tickets()[0]!, id: "TASK-4", status: "in-progress", needsAttention: true });
	f.tickets().push({ ...f.tickets()[0]!, id: "TASK-5", status: "backlog", archivedAt: createdAt });
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.clock.fastForward(21_000);
	const table = page.getByRole("table");
	await expect(table.getByRole("button")).toHaveText([/TASK-4$/, /TASK-1$/, /TASK-2$/]);
	await expect(page.getByText("3 visible tickets")).toHaveCount(0);
	await expect(table.getByRole("img", { name: "Agent queued" })).toHaveCount(1);
	await expect(table.getByRole("img", { name: "Action required" })).toHaveCount(1);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(dialog.getByRole("button", { name: /^Edit title:/ })).toHaveCount(0);
	f.tickets()[0]!.status = "done";
	await page.clock.fastForward(21_000);
	await expect(table.locator("tbody tr:has(td)")).toHaveCount(2);
	await expect(dialog).toBeVisible();
	await expect(dialog.getByLabel("Status", { exact: true })).toHaveText("Done");
	Object.assign(f.tickets()[0]!, { archivedAt: createdAt });
	await page.clock.fastForward(21_000);
	await expect(dialog).toContainText("Archived · Read only");
	await dialog.getByRole("button", { name: "Close ticket" }).click();
	await expect(page.getByRole("tab", { name: "Backlog", exact: true })).toBeFocused();
});

test("backlog and epic children sort shuffled sections and reorder on polling with a ticket open", async ({ page }) => {
	await page.clock.install();
	const f = await setup(page);
	f.epics.push(
		...[2, 10].map((n) => ({ id: `EPIC-${n}`, projectId, title: `Epic ${n}`, description: "", createdAt })),
	);
	const base = f.tickets()[0]!;
	const rows = [0, 20, 40].flatMap((offset) => {
		const make = (n: number, fields: Partial<typeof base> = {}) => ({
			...base,
			id: `TASK-${offset + n}`,
			epicId: offset === 0 ? undefined : `EPIC-${offset === 20 ? 2 : 10}`,
			status: "in-progress",
			...fields,
		});
		return [
			make(10),
			make(12, { status: "done", archivedAt: createdAt }),
			make(8, { status: "backlog", needsAttention: true }),
			make(3, { agentStatus: "queued" }),
			make(9, { status: "done" }),
			make(2),
			make(11, { archivedAt: createdAt }),
			make(7, { status: "todo", needsAttention: true }),
			make(5, { agentStatus: "working" }),
			make(4, { resetting: true, agentStatus: "working" }),
			make(6, { needsAttention: true, resetting: true, agentStatus: "working" }),
		];
	});
	f.tickets().splice(0, f.tickets().length, ...rows.reverse());
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.clock.fastForward(21_000);
	await expect(page.locator(".backlog-section h3")).toHaveText(["No epic", "EPIC-2 · Epic 2", "EPIC-10 · Epic 10"]);
	const tables = page.locator(".backlog-section table");
	const keys = (offset: number, numbers: number[]) => numbers.map((n) => `✓TASK-${offset + n}`);
	for (const [index, offset] of [0, 20, 40].entries()) {
		await expect(tables.nth(index).locator(".backlog-open")).toHaveText(keys(offset, [6, 5, 3, 4, 2, 10, 7, 8]));
	}
	await page.getByRole("button", { name: "Collapse EPIC-10", exact: true }).click();
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	const done = page.getByRole("checkbox", { name: "Show done", exact: true });
	const archived = page.getByRole("checkbox", { name: "Show archived", exact: true });
	await done.check();
	await expect(tables.nth(0).locator(".backlog-open")).toHaveText(keys(0, [6, 5, 3, 4, 2, 10, 7, 8, 9]));
	await archived.check();
	await expect(tables.nth(0).locator(".backlog-open")).toHaveText(keys(0, [6, 5, 3, 4, 2, 10, 7, 8, 9, 11, 12]));
	await done.uncheck();
	await expect(tables.nth(0).locator(".backlog-open")).toHaveText(keys(0, [6, 5, 3, 4, 2, 10, 7, 8, 11, 12]));
	await archived.uncheck();
	await archived.press("Escape");
	await expect(page.getByText("24 visible tickets")).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Expand EPIC-10", exact: true })).toHaveAttribute(
		"aria-expanded",
		"false",
	);
	await tables.nth(0).getByRole("button", { name: "TASK-2 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-2", exact: true });
	await expect(dialog).toBeVisible();
	f.tickets().find((ticket) => ticket.id === "TASK-2")!.needsAttention = true;
	await page.clock.fastForward(21_000);
	await expect(tables.nth(0).locator(".backlog-open")).toHaveText(keys(0, [2, 6, 5, 3, 4, 10, 7, 8]));
	f.tickets().find((ticket) => ticket.id === "TASK-10")!.status = "todo";
	await page.clock.fastForward(21_000);
	await expect(tables.nth(0).locator(".backlog-open")).toHaveText(keys(0, [2, 6, 5, 3, 4, 7, 10, 8]));
	await expect(dialog).toBeVisible();
	await dialog.getByRole("button", { name: "Close ticket" }).click();
	await page.getByRole("heading", { name: "EPIC-2 · Epic 2", exact: true }).getByRole("button").click();
	const epic = page.getByRole("dialog", { name: "EPIC-2", exact: true });
	await expect(epic.locator(".backlog-open")).toHaveText(keys(20, [6, 5, 3, 4, 2, 10, 7, 8, 9]));
});

for (const width of [1280, 375]) {
	test(`backlog filters persist, combine archived Done and group tickets at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 800 });
		const f = await setup(page);
		f.epics.push({ id: "EPIC-1", projectId, title: "Filtered epic", description: "", createdAt });
		f.tickets().push(
			{ ...f.tickets()[0]!, id: "TASK-3", status: "done", epicId: "EPIC-1" },
			{ ...f.tickets()[0]!, id: "TASK-4", status: "done", epicId: "EPIC-1", archivedAt: createdAt },
			{ ...f.tickets()[0]!, id: "TASK-5", status: "backlog", archivedAt: createdAt },
			{ ...f.tickets()[0]!, id: "TASK-6", status: "todo", archivedAt: createdAt },
			{ ...f.tickets()[0]!, id: "TASK-7", status: "in-progress", epicId: "EPIC-1", archivedAt: createdAt },
		);
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		const count = page.locator(".backlog-open");
		await expect(count).toHaveCount(2);
		const trigger = page.getByRole("button", { name: "Filters", exact: true });
		await trigger.focus();
		await trigger.press("ArrowDown");
		const done = page.getByRole("checkbox", { name: "Show done", exact: true });
		const archived = page.getByRole("checkbox", { name: "Show archived", exact: true });
		await expect(done).toBeFocused();
		await expect(done).not.toBeChecked();
		await expect(archived).not.toBeChecked();
		await done.press("Space");
		await expect(count).toHaveCount(3);
		await done.press("End");
		await expect(archived).toBeFocused();
		await archived.press("Space");
		await expect(count).toHaveCount(7);
		const popup = page.getByRole("group", { name: "Filters", exact: true });
		const bounds = await popup.boundingBox();
		expect(bounds!.x).toBeGreaterThanOrEqual(0);
		expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
		await done.uncheck();
		await expect(count).toHaveCount(6);
		const epic = page.getByRole("table", { name: "EPIC-1 · Filtered epic", exact: true });
		await expect(epic.getByRole("button")).toHaveText([/TASK-7$/, /TASK-4$/]);
		for (const id of ["TASK-4", "TASK-5", "TASK-6", "TASK-7"]) {
			const pill = page
				.getByRole("row")
				.filter({ has: page.getByRole("button", { name: new RegExp(id) }) })
				.locator(".backlog-status");
			await expect(pill).toHaveText("Archived");
			await expect(pill).toHaveAttribute("title", "Archived");
			await expect(pill).toHaveCSS("color", "rgb(227, 179, 65)");
			await expect(pill).toHaveCSS("background-color", "rgb(61, 46, 21)");
		}
		const labels: Record<string, string> = {
			backlog: "Backlog",
			todo: "Ready for development",
			"in-progress": "In progress",
			done: "Done",
		};
		for (const ticket of f.tickets().filter((ticket) => !ticket.archivedAt && ticket.status !== "done")) {
			const pill = page
				.getByRole("row")
				.filter({ has: page.getByRole("button", { name: new RegExp(ticket.id) }) })
				.locator(".backlog-status");
			await expect(pill).toHaveText(labels[ticket.status]!);
			await expect(pill).toHaveAttribute("title", labels[ticket.status]!);
		}
		await expect(page.getByRole("progressbar", { name: "1 / 1 done", exact: true })).toBeVisible();
		await archived.press("Escape");
		await expect(trigger).toBeFocused();
		await trigger.click();
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await expect(popup).toBeHidden();
		await page.goto(boardPath);
		await expect(page.getByRole("button", { name: /TASK-4|TASK-5/ })).toHaveCount(0);
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await expect(count).toHaveCount(6);
		await page.reload();
		await expect(count).toHaveCount(6);
		await trigger.click();
		await expect(done).not.toBeChecked();
		await expect(archived).toBeChecked();
		await archived.uncheck();
		await expect(count).toHaveCount(2);
		await expect(page.locator(".ticket-status-archived")).toHaveCount(0);
	});
}

for (const storage of ["malformed", "unavailable"] as const) {
	test(`backlog filters tolerate ${storage} storage`, async ({ page }) => {
		await page.addInitScript((mode) => {
			if (mode === "malformed")
				localStorage.setItem("forge.backlog.filters.v1", '{"showDone":"true","showArchived":true}');
			else {
				Storage.prototype.getItem = () => {
					throw new Error("Unavailable");
				};
				Storage.prototype.setItem = () => {
					throw new Error("Unavailable");
				};
			}
		}, storage);
		await setup(page);
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await page.getByRole("button", { name: "Filters", exact: true }).click();
		const done = page.getByRole("checkbox", { name: "Show done", exact: true });
		await expect(done).not.toBeChecked();
		await expect(page.getByRole("checkbox", { name: "Show archived", exact: true })).not.toBeChecked();
		await done.check();
		await expect(done).toBeChecked();
	});
}

test("epic groups include empty and completed sections, preserve collapse through polling, views and reload", async ({
	page,
}) => {
	await page.clock.install();
	const f = await setup(page);
	f.epics.push(
		...[1, 2, 3].map((number) => ({
			id: `EPIC-${number}`,
			projectId,
			title: `Epic ${number}`,
			description: "Scope",
			createdAt,
		})),
	);
	f.tickets()[0]!.epicId = "EPIC-1";
	f.tickets().push({ ...f.tickets()[0]!, id: "TASK-3", status: "done", epicId: "EPIC-3" });
	f.tickets().push({ ...f.tickets()[0]!, id: "TASK-4", status: "done", epicId: "EPIC-1" });
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.clock.fastForward(21_000);
	await expect(page.getByRole("table")).toHaveCount(4);
	await expect(page.locator(".backlog-section-header")).toHaveText([
		/No epic.*Create ticket/,
		/EPIC-1.*1 \/ 2 done/,
		/EPIC-2.*0 \/ 0 done/,
		/EPIC-3.*1 \/ 1 done/,
	]);
	const epicTable = page.getByRole("table", { name: "EPIC-1 · Epic 1", exact: true });
	await expect(epicTable.getByRole("columnheader")).toHaveCount(0);
	await expect(page.getByRole("progressbar", { name: "1 / 2 done", exact: true })).toBeVisible();
	await expect(epicTable.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	await expect(page.getByRole("table", { name: "No epic", exact: true })).not.toContainText("TASK-1");
	const collapse = page.getByRole("button", { name: "Collapse EPIC-1", exact: true });
	await collapse.focus();
	await collapse.press("Enter");
	const expand = page.getByRole("button", { name: "Expand EPIC-1", exact: true });
	await expect(expand).toHaveAttribute("aria-expanded", "false");
	await expect(expand).toHaveAttribute("aria-controls", "children-EPIC-1");
	await expect(expand).toBeFocused();
	const controlled = page.locator("#children-EPIC-1");
	await expect(controlled).toBeHidden();
	await expect(controlled.locator("tbody")).toHaveCount(0);
	await expect(page.getByRole("progressbar", { name: "1 / 2 done", exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeHidden();
	const epic1 = page
		.locator(".backlog-section")
		.filter({ has: page.getByRole("heading", { name: "EPIC-1 · Epic 1", exact: true }) });
	await epic1.getByRole("button", { name: "Create ticket", exact: true }).focus();
	await page.keyboard.press("Tab");
	await expect(page.getByRole("button", { name: "Collapse EPIC-2", exact: true })).toBeFocused();
	f.tickets()[0]!.title = "Polled title";
	await page.clock.fastForward(21_000);
	await expect(expand).toHaveAttribute("aria-expanded", "false");
	await page.goto(boardPath);
	await expect(page.getByRole("button", { name: "TASK-1 Polled title", exact: true })).toBeVisible();
	await expect(page.locator(".kanban-card").filter({ hasText: "EPIC-1" })).toHaveCount(0);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(expand).toHaveAttribute("aria-expanded", "false");
	await page.reload();
	await expect(expand).toHaveAttribute("aria-expanded", "false");
	await expand.focus();
	await expand.press("Space");
	await expect(page.getByRole("button", { name: "TASK-1 Polled title", exact: true })).toBeVisible();
	await expect(collapse).toBeFocused();
	await expect(collapse).toHaveAttribute("aria-expanded", "true");
	await page.getByRole("button", { name: "TASK-1 Polled title", exact: true }).click();
	const ticketDialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(ticketDialog).toBeVisible();
	await ticketDialog.getByRole("button", { name: "Close ticket" }).click();
	await expect(page.getByRole("button", { name: "TASK-1 Polled title", exact: true })).toBeFocused();
	await page.evaluate(() => localStorage.setItem("forge.epics.collapsed.v1", "malformed"));
	await page.reload();
	await expect(page.getByRole("button", { name: "Collapse EPIC-1", exact: true })).toBeVisible();
	await page.getByRole("heading", { name: "EPIC-1 · Epic 1", exact: true }).getByRole("button").click();
	await expect(page.getByRole("dialog", { name: "EPIC-1", exact: true })).toBeVisible();
});

test("epic details edit with retry, restore history, link Done children and preselect ticket creation", async ({
	page,
}) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("button", { name: "Create epic", exact: true }).click();
	let dialog = page.getByRole("dialog", { name: "Create epic", exact: true });
	await dialog.getByLabel("Title", { exact: true }).fill("First milestone");
	await dialog.getByLabel("Description", { exact: true }).fill("Epic scope");
	await expect(dialog.getByRole("combobox", { name: "Project", exact: true })).toHaveCount(0);
	f.failSaves(true);
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	await expect(dialog.getByRole("alert")).toContainText("Epics are unavailable");
	await expect(dialog.getByLabel("Description", { exact: true })).toHaveValue("Epic scope");
	f.failSaves(false);
	f.failLists(true);
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	dialog = page.getByRole("dialog", { name: "EPIC-1", exact: true });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("alert")).toContainText("Tickets are unavailable");
	const editDescription = dialog.getByRole("button", { name: "Edit description", exact: true });
	await expect(editDescription).toHaveText("Epic scope");
	await expect(dialog.locator(".epic-status")).toHaveText("Backlog");
	f.failLists(false);
	await dialog.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(dialog.getByRole("alert")).toHaveCount(0);
	await expect(page).toHaveURL(`${backlogPath}?epic=EPIC-1`);
	await dialog.getByRole("button", { name: "Edit title: First milestone", exact: true }).click();
	await dialog.getByLabel("Title", { exact: true }).fill("Edited milestone");
	await page.waitForTimeout(1200);
	await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("Edited milestone");
	f.failSaves(true);
	await dialog.getByRole("button", { name: "Save title", exact: true }).click();
	await expect(dialog.getByRole("alert")).toBeVisible();
	f.failSaves(false);
	await dialog.getByLabel("Title", { exact: true }).press("Enter");
	await expect.poll(() => f.epics[0]?.title).toBe("Edited milestone");
	await expect(dialog.getByRole("button", { name: "Edit title: Edited milestone", exact: true })).toBeFocused();
	await editDescription.click();
	const description = dialog.getByLabel("Description", { exact: true });
	await description.fill("Discard this draft");
	await dialog.getByRole("button", { name: "Discard description changes" }).click();
	await expect(editDescription).toBeFocused();
	await expect(editDescription).toHaveText("Epic scope");
	await editDescription.click();
	await description.fill("Updated epic scope");
	await dialog.getByRole("button", { name: "Save description", exact: true }).click();
	await expect(editDescription).toHaveText("Updated epic scope");
	await dialog.getByRole("button", { name: "Create ticket", exact: true }).click();
	const editor = page.getByRole("dialog", { name: "Create ticket", exact: true });
	await expectDropdownValue(editor.getByRole("combobox", { name: "Epic", exact: true }), "EPIC-1");
	await editor.getByLabel("Title", { exact: true }).fill("Epic child");
	await editor.getByRole("button", { name: "Create", exact: true }).click();
	await expect(editor).toHaveCount(0);
	expect(f.tickets().at(-1)?.epicId).toBe("EPIC-1");
	await expect(dialog).toBeVisible();
	const child = f.tickets().at(-1)!;
	child.status = "todo";
	await publish("board");
	await expect(dialog.locator(".epic-status")).toHaveText("Ready for development");
	child.status = "in-progress";
	await publish("board");
	await expect(dialog.locator(".epic-status")).toHaveText("In progress");
	child.status = "done";
	await publish("board");
	await expect(dialog.getByRole("progressbar", { name: "1 / 1 done", exact: true })).toBeVisible();
	await expect(dialog.locator(".epic-status")).toHaveText("Done");
	const children = dialog.getByRole("table", { name: "Child tickets", exact: true });
	await expect(children.getByText("Done", { exact: true })).toBeVisible();
	await children.getByRole("button", { name: "TASK-3 Epic child", exact: true }).click();
	await expect(page.getByRole("dialog", { name: "TASK-3", exact: true })).toBeVisible();
	await page.goBack();
	await expect(dialog).toBeVisible();
	await page.reload();
	await expect(dialog.getByRole("button", { name: "Edit title: Edited milestone", exact: true })).toBeVisible();
	await dialog.getByRole("button", { name: "Close epic", exact: true }).click();
	await page.goBack();
	await expect(dialog).toHaveCount(0);
});

test("epic breadcrumb assigns, changes and removes a draft parent and links to the epic at Ready", async ({ page }) => {
	const f = await setup(page);
	f.epics.push(
		...[1, 2].map((number) => ({
			id: `EPIC-${number}`,
			projectId,
			title: `Milestone ${number}`,
			description: "Scope",
			createdAt,
		})),
	);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	for (const [action, choice, epicId] of [
		["Add epic", "EPIC-1 · Milestone 1", "EPIC-1"],
		["Change epic", "EPIC-2 · Milestone 2", "EPIC-2"],
		["Change epic", "Remove epic", null],
		["Add epic", "EPIC-1 · Milestone 1", "EPIC-1"],
	] as const) {
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await dialog.getByRole("combobox", { name: action, exact: true }).click();
		await dialog.getByRole("listbox", { name: action }).getByRole("option", { name: choice, exact: true }).click();
		await expect.poll(() => f.tickets()[0]!.epicId).toBe(epicId ?? undefined);
		await dialog.getByRole("button", { name: "Close ticket" }).click();
	}
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await dragToReady(page);
	const changeEpic = dialog.getByRole("combobox", { name: "Change epic", exact: true });
	await expect(changeEpic).toBeEnabled();
	const trigger = (await changeEpic.boundingBox())!;
	const chevron = (await changeEpic.locator(".ticket-chevron").boundingBox())!;
	expect(Math.abs(trigger.x + trigger.width / 2 - chevron.x - chevron.width / 2)).toBeLessThan(2);
	await expect(page.locator("body")).toHaveJSProperty("scrollWidth", 390);
	await dialog.getByRole("button", { name: "EPIC-1", exact: true }).click();
	await expect(page.getByRole("dialog", { name: "EPIC-1", exact: true })).toBeVisible();
	await page.goBack();
	await expect(dialog.getByRole("button", { name: "EPIC-1", exact: true })).toBeVisible();
	await page.screenshot({ path: "../../artifacts/forge-browser/epic-mobile.png" });
});

test("epic archive cascade confirms, keeps cancellation intact and retries a failed confirmation", async ({ page }) => {
	const f = await setup(page);
	f.epics.push({ id: "EPIC-1", projectId, title: "Milestone", description: "Scope", createdAt });
	f.tickets()[0]!.epicId = "EPIC-1";
	f.tickets()[1]!.epicId = "EPIC-1";
	f.tickets().push({ ...f.tickets()[0]!, id: "TASK-3", title: "Done child", status: "done" });
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	const group = page.locator(".backlog-section-header").filter({ hasText: "EPIC-1" });
	await expect(group).toBeVisible();
	await expect(group.getByRole("button", { name: "Create ticket", exact: true })).toBeVisible();
	await page.getByRole("heading", { name: "EPIC-1 · Milestone", exact: true }).getByRole("button").click();
	const epic = page.getByRole("dialog", { name: "EPIC-1", exact: true });
	await expect(epic).toBeVisible();
	await expect(epic.getByRole("button", { name: "Archive epic", exact: true })).toBeHidden();
	await epic.getByRole("button", { name: "Epic actions", exact: true }).click();
	await epic.getByRole("button", { name: "Archive epic", exact: true }).click();
	const confirmation = page.getByRole("dialog", { name: "Archive EPIC-1?", exact: true });
	await expect(confirmation).toBeVisible();
	await confirmation.getByRole("button", { name: "Cancel" }).click();
	await expect(confirmation).toBeHidden();
	expect(f.operations).not.toContain("archive-epic");
	expect(f.epics[0]!.archivedAt).toBeUndefined();
	f.failEpicArchives(true);
	await epic.getByRole("button", { name: "Epic actions", exact: true }).click();
	await epic.getByRole("button", { name: "Archive epic", exact: true }).click();
	await confirmation.getByRole("button", { name: "Archive epic", exact: true }).click();
	await expect(confirmation.getByRole("alert").first()).toContainText("This transition is not available");
	expect(f.operations).not.toContain("archive-epic");
	expect(f.epics[0]!.archivedAt).toBeUndefined();
	expect(f.tickets().every((ticket) => !ticket.archivedAt)).toBe(true);
	f.failEpicArchives(false);
	await confirmation.getByRole("button", { name: "Archive epic", exact: true }).click();
	await expect(confirmation).toBeHidden();
	await expect(epic.locator(".epic-status")).toHaveText("Archived");
	expect(f.operations.filter((operation) => operation === "archive-epic")).toHaveLength(1);
	expect(f.epics[0]!.archivedAt).toBe(createdAt);
	expect(f.tickets().map((ticket) => ticket.archivedAt)).toEqual([createdAt, createdAt, createdAt]);
	await expect(epic.getByRole("button", { name: /^Edit title:/ })).toHaveCount(0);
	await expect(epic.getByRole("button", { name: "Create ticket", exact: true })).toHaveCount(0);
	await expect(epic.getByRole("button", { name: "Archive epic", exact: true })).toHaveCount(0);
	await epic.getByRole("button", { name: "Close epic", exact: true }).click();
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await page.getByRole("checkbox", { name: "Show done", exact: true }).check();
	await page.getByRole("checkbox", { name: "Show archived", exact: true }).uncheck();
	await page.keyboard.press("Escape");
	await expect(page.locator(".backlog-section-header").filter({ hasText: "EPIC-1" })).toHaveCount(0);
	await expect(page.getByText("No visible tickets. Change filters or create a ticket to get started.")).toBeVisible();
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await page.getByRole("checkbox", { name: "Show archived", exact: true }).check();
	await expect(group).toBeVisible();
	await expect(group.getByRole("button", { name: "Create ticket", exact: true })).toHaveCount(0);
	await page.keyboard.press("Escape");
	const archivedRows = page
		.locator(".backlog-section")
		.filter({ hasText: "EPIC-1" })
		.getByRole("button", { name: /TASK-/ });
	await expect(archivedRows).toHaveCount(3);
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await page.getByRole("checkbox", { name: "Show done", exact: true }).uncheck();
	await page.keyboard.press("Escape");
	await expect(archivedRows).toHaveCount(3);
	await page.getByRole("tab", { name: "Board", exact: true }).click();
	await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "TASK-3 Done child", exact: true })).toHaveCount(0);
});

test("archived epic deep links open details while creation selectors exclude archived epics", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page);
	f.epics.push(
		{ id: "EPIC-1", projectId, title: "Active milestone", description: "Scope", createdAt },
		{ id: "EPIC-2", projectId, title: "Retired milestone", description: "Scope", createdAt, archivedAt: createdAt },
	);
	f.tickets()[0]!.epicId = "EPIC-2";
	f.tickets()[0]!.archivedAt = createdAt;
	await page.goto(`${backlogPath}?epic=EPIC-2`);
	const epic = page.getByRole("dialog", { name: "EPIC-2", exact: true });
	await expect(epic).toBeVisible();
	await expect(epic.locator(".epic-status")).toHaveText("Archived");
	await expect(epic.getByRole("button", { name: "Archive epic", exact: true })).toHaveCount(0);
	await expect(epic.getByRole("button", { name: "Create ticket", exact: true })).toHaveCount(0);
	await expect(epic.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	await epic.getByRole("button", { name: "Close epic", exact: true }).click();
	await expect(epic).toHaveCount(0);
	await page
		.locator(".backlog-section-header")
		.filter({ hasText: "EPIC-1" })
		.getByRole("button", { name: "Create ticket", exact: true })
		.click();
	const editor = page.getByRole("dialog", { name: "Create ticket", exact: true });
	await expect(editor).toBeVisible();
	await editor.getByLabel("Title", { exact: true }).fill("Fresh ticket");
	await editor.getByRole("combobox", { name: "Epic", exact: true }).click();
	await expect(editor.getByRole("option", { name: "No epic", exact: true })).toBeVisible();
	f.epics[0]!.archivedAt = createdAt;
	await publish("board");
	await expect(editor.getByRole("option", { name: "EPIC-1 · Active milestone", exact: true })).toHaveCount(0);
	await expect(editor.getByRole("option", { name: /EPIC-/ })).toHaveCount(0);
	await editor.getByRole("combobox", { name: "Epic", exact: true }).click();
	await editor.getByRole("button", { name: "Create", exact: true }).click();
	await expect(editor).toHaveCount(0);
	expect(f.tickets().at(-1)?.epicId ?? undefined).toBeUndefined();
});

async function archiveBacklogTicket(page: Page, id: string) {
	await page.getByRole("button", { name: new RegExp(`^${id} `) }).click();
	await page.getByRole("button", { name: "Ticket actions", exact: true }).click();
	await page.getByRole("button", { name: "Archive ticket", exact: true }).click();
	const confirmation = page.getByRole("dialog", { name: `Archive ${id}?` });
	await confirmation.getByRole("button", { name: "Archive", exact: true }).click();
	await expect(confirmation).toBeHidden();
}

const archivedBacklogRows = (page: Page, name: RegExp, scope: Page | Locator = page) =>
	scope.getByRole("row").filter({ has: page.getByRole("button", { name }), hasText: "Archived" });

test("archive refresh replays two ticket pages and supersedes a pending load more", async ({ page }) => {
	test.setTimeout(60_000);
	const f = await setup(page);
	f.tickets().push(
		...Array.from({ length: 230 }, (_, index) => ({
			...f.tickets()[0]!,
			id: `TASK-${1000 + index}`,
			archivedAt: createdAt,
		})),
	);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	const archived = page.getByRole("checkbox", { name: "Show archived", exact: true });
	await archived.check();
	await archived.press("Escape");
	const loadMore = page.getByRole("button", { name: "Load more archived", exact: true });
	const archivedRows = archivedBacklogRows(page, /^TASK-(?:1 |1\d{3} )/);
	await loadMore.click();
	await expect(archivedRows).toHaveCount(200);
	expect(f.archiveCursors.tickets).toEqual([undefined, 1099]);

	const pending = f.holdNextArchivedTickets();
	await loadMore.click();
	try {
		await pending.requested;
		await expect(page.getByRole("button", { name: "Loading…", exact: true })).toBeDisabled();
		await archiveBacklogTicket(page, "TASK-1");
		await expect(archivedBacklogRows(page, /^TASK-1 /)).toHaveCount(1);
		await expect(loadMore).toBeEnabled();
		expect(f.archiveCursors.tickets).toEqual([undefined, 1099, 1199, undefined, 1098]);
		await expect(page.getByRole("button", { name: /^TASK-1199 / })).toHaveCount(0);
	} finally {
		pending.release();
		await pending.served;
	}
	await expect(archivedRows).toHaveCount(200);
	await loadMore.click();
	await expect(archivedRows).toHaveCount(231);
	expect(f.archiveCursors.tickets.at(-1)).toBe(1198);
	expect(
		new Set(await archivedRows.evaluateAll((rows) => rows.map((row) => row.textContent?.match(/TASK-\d+/)?.[0])))
			.size,
	).toBe(231);
	await expect(loadMore).toHaveCount(0);
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await expect(archived).toBeChecked();
});

test("epic archive cascade refreshes each stream at its committed depth and groups children", async ({ page }) => {
	test.setTimeout(60_000);
	const f = await setup(page);
	f.epics.push(
		{ id: "EPIC-1", projectId, title: "Cascade", description: "", createdAt },
		...Array.from({ length: 230 }, (_, index) => ({
			id: `EPIC-${1000 + index}`,
			projectId,
			title: "Retired epic",
			description: "",
			createdAt,
			archivedAt: createdAt,
		})),
	);
	for (const ticket of f.tickets()) ticket.epicId = "EPIC-1";
	f.tickets().push({
		...f.tickets()[0]!,
		id: "TASK-1000",
		epicId: "EPIC-1229",
		archivedAt: createdAt,
	});
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	const archived = page.getByRole("checkbox", { name: "Show archived", exact: true });
	await archived.check();
	await archived.press("Escape");
	const loadMore = page.getByRole("button", { name: "Load more archived", exact: true });
	await loadMore.click();
	await expect(page.getByRole("heading", { name: "EPIC-1199 · Retired epic", exact: true })).toBeVisible();
	await loadMore.waitFor();
	const group = page.getByRole("region", { name: "EPIC-1 · Cascade", exact: true });
	await group.getByRole("heading").getByRole("button").click();
	const epic = page.getByRole("dialog", { name: "EPIC-1", exact: true });
	await epic.getByRole("button", { name: "Epic actions", exact: true }).click();
	await epic.getByRole("button", { name: "Archive epic", exact: true }).click();
	const confirmation = page.getByRole("dialog", { name: "Archive EPIC-1?", exact: true });
	await confirmation.getByRole("button", { name: "Archive epic", exact: true }).click();
	await expect(confirmation).toBeHidden();
	await expect(epic.locator(".epic-status")).toHaveText("Archived");
	await epic.getByRole("button", { name: "Close epic", exact: true }).click();
	await expect(epic).toBeHidden();
	await expect(archivedBacklogRows(page, /^TASK-/, group)).toHaveCount(2);
	await expect(loadMore).toBeEnabled();
	expect(f.archiveCursors).toEqual({ tickets: [undefined, undefined], epics: [undefined, 1099, undefined, 1098] });
	await expect(page.getByRole("heading", { name: "EPIC-1199 · Retired epic", exact: true })).toHaveCount(0);
	const outsideParent = page.getByRole("region", { name: "EPIC-1229 · Retired epic", exact: true });
	await expect(outsideParent.getByRole("button", { name: /^TASK-1000 / })).toBeVisible();
	await loadMore.click();
	await expect(page.getByRole("heading", { name: "EPIC-1228 · Retired epic", exact: true })).toBeVisible();
	await expect(loadMore).toHaveCount(0);
	expect(f.archiveCursors.epics.at(-1)).toBe(1198);
});

test("hidden archive filters issue zero archive reads while Show archived loads capped keyset pages", async ({
	page,
}) => {
	await page.clock.install();
	const f = await setup(page);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.clock.fastForward(42_000);
	expect(f.archiveReads()).toEqual({ tickets: 0, epics: 0 });
	f.tickets().push(
		...Array.from({ length: 150 }, (_, index) => ({
			...f.tickets()[0]!,
			id: `TASK-${1000 + index}`,
			epicId: undefined,
			status: "backlog",
			archivedAt: createdAt,
		})),
	);
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	const archived = page.getByRole("checkbox", { name: "Show archived", exact: true });
	await archived.check();
	await archived.press("Escape");
	const archivedRows = page.getByRole("button", { name: /^TASK-1\d{3} / });
	await expect(archivedRows).toHaveCount(100);
	await expect(page.getByRole("button", { name: "Load more archived", exact: true })).toBeVisible();
	expect(f.archiveReads()).toEqual({ tickets: 1, epics: 1 });
	await page.getByRole("button", { name: "Load more archived", exact: true }).click();
	await expect(archivedRows).toHaveCount(150);
	await expect(page.getByRole("button", { name: "Load more archived", exact: true })).toHaveCount(0);
	expect(f.archiveReads()).toEqual({ tickets: 2, epics: 1 });
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await archived.uncheck();
	await archived.press("Escape");
	await page.clock.fastForward(42_000);
	await expect(archivedRows).toHaveCount(0);
	expect(f.archiveReads()).toEqual({ tickets: 2, epics: 1 });
	await archiveBacklogTicket(page, "TASK-1");
	await expect(page.getByRole("button", { name: /^TASK-1 / })).toHaveCount(0);
	await page.clock.fastForward(42_000);
	expect(f.archiveReads()).toEqual({ tickets: 2, epics: 1 });
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await archived.check();
	await archived.press("Escape");
	await expect(archivedRows).toHaveCount(99);
	await expect(archivedBacklogRows(page, /^TASK-1 /)).toBeVisible();
	expect(f.archiveCursors).toEqual({ tickets: [undefined, 1099, undefined], epics: [undefined, undefined] });
});

test("archive stream failures stay independent while rapid toggles and project switches settle cleanly", async ({
	page,
}) => {
	test.setTimeout(60_000);
	const f = await setup(page);
	f.failArchivedReads("tickets", true);
	f.epics.push({
		id: "EPIC-9",
		projectId,
		title: "Retired epic",
		description: "",
		createdAt,
		archivedAt: createdAt,
	});
	f.tickets().push(
		...Array.from({ length: 3 }, (_, index) => ({
			...f.tickets()[0]!,
			id: `TASK-${20 + index}`,
			epicId: index === 0 ? "EPIC-9" : undefined,
			status: "backlog",
			archivedAt: createdAt,
		})),
	);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	const archived = page.getByRole("checkbox", { name: "Show archived", exact: true });
	await archived.check();
	await archived.press("Escape");
	const failure = page.getByRole("alert").filter({ hasText: "Cannot load archived tickets." });
	await expect(failure).toBeVisible();
	// The healthy epics stream still groups its archived epic while ticket archive reads fail, and the board stays usable.
	await expect(page.getByRole("heading", { name: "EPIC-9 · Retired epic" })).toBeVisible();
	await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	f.failArchivedReads("tickets", false);
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await archived.uncheck();
	await archived.press("Escape");
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await archived.check();
	await archived.press("Escape");
	await expect(failure).toHaveCount(0);
	await expect(page.getByRole("button", { name: /^TASK-2\d / })).toHaveCount(3);
	// Rapid toggles settle on the final state without stale errors or rows.
	for (let index = 0; index < 3; index++) {
		await page.getByRole("button", { name: "Filters", exact: true }).click();
		await archived.uncheck();
		await archived.press("Escape");
		await page.getByRole("button", { name: "Filters", exact: true }).click();
		await archived.check();
		await archived.press("Escape");
	}
	await expect(page.getByRole("button", { name: /^TASK-2\d / })).toHaveCount(3);
	await expect(failure).toHaveCount(0);
	await switchProject(page, "Reference repo");
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(page.getByRole("button", { name: /^TASK-2\d / })).toHaveCount(0);
	await switchProject(page, "Forge");
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(page.getByRole("button", { name: /^TASK-2\d / })).toHaveCount(3);
	await expect(failure).toHaveCount(0);

	f.tickets().push(
		...Array.from({ length: 230 }, (_, index) => ({
			...f.tickets()[0]!,
			id: `TASK-${1000 + index}`,
			archivedAt: createdAt,
		})),
	);
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await archived.uncheck();
	await archived.check();
	await archived.press("Escape");
	const loadMore = page.getByRole("button", { name: "Load more archived", exact: true });
	await loadMore.click();
	const lastCommitted = page.getByRole("button", { name: /^TASK-1196 / });
	await expect(lastCommitted).toBeVisible();

	f.failArchivedReads("tickets", 1095);
	f.epics.push({
		id: "EPIC-8",
		projectId,
		title: "Newly retired",
		description: "",
		createdAt,
		archivedAt: createdAt,
	});
	await archiveBacklogTicket(page, "TASK-1");
	await expect(failure).toBeVisible();
	await expect(loadMore).toBeEnabled();
	expect(f.archiveCursors.tickets.slice(-2)).toEqual([undefined, 1095]);
	await expect(lastCommitted).toBeVisible();
	await expect(page.getByRole("button", { name: /^TASK-1 / })).toHaveCount(0);
	await expect(page.getByRole("heading", { name: "EPIC-8 · Newly retired" })).toBeVisible();

	f.failArchivedReads("tickets", false);
	await loadMore.click();
	await expect(failure).toHaveCount(0);
	await expect(archivedBacklogRows(page, /^TASK-1 /)).toBeVisible();
	await expect(lastCommitted).toHaveCount(0);
	expect(f.archiveCursors.tickets.slice(-2)).toEqual([undefined, 1095]);
});

test("legacy and current archived ticket links resolve through keyed reads while archives stay hidden", async ({
	page,
}) => {
	const f = await setup(page);
	f.tickets()[0]!.archivedAt = createdAt;
	await page.goto(`${backlogPath}?ticket=TASK-1`);
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(dialog).toBeVisible();
	await expect(dialog).toContainText("Archived");
	await page.goto("/tasks?ticket=TASK-1");
	await expect(page).toHaveURL(new RegExp(`${backlogPath}\\?ticket=TASK-1(&tab=[a-z]+)?$`));
	await expect(dialog).toBeVisible();
	// Existing modal history behavior: Back dismisses the dialog.
	await page.goBack();
	await expect(dialog).toHaveCount(0);
});

test("Done and archived tickets reparent and detach across reloads without losing completion data", async ({
	page,
}) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page);
	f.epics.push(
		...[1, 2].map((number) => ({
			id: `EPIC-${number}`,
			projectId,
			title: `Milestone ${number}`,
			description: "Scope",
			createdAt,
		})),
	);
	f.tickets()[0]!.status = "done";
	f.tickets()[0]!.completedAt = createdAt;
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await page.getByRole("checkbox", { name: "Show done", exact: true }).check();
	await page.keyboard.press("Escape");
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(dialog.getByLabel("Status", { exact: true })).toHaveText("Done");
	await dialog.getByRole("combobox", { name: "Add epic", exact: true }).click();
	await dialog
		.getByRole("listbox", { name: "Add epic" })
		.getByRole("option", { name: "EPIC-1 · Milestone 1", exact: true })
		.click();
	await expect.poll(() => f.tickets()[0]!.epicId).toBe("EPIC-1");
	expect(f.tickets()[0]!.status).toBe("done");
	expect(f.tickets()[0]!.completedAt).toBe(createdAt);
	await page.reload();
	const reopened = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(reopened.getByRole("combobox", { name: "Change epic", exact: true })).toBeVisible();
	await reopened.getByRole("combobox", { name: "Change epic", exact: true }).click();
	await reopened
		.getByRole("listbox", { name: "Change epic" })
		.getByRole("option", { name: "EPIC-2 · Milestone 2", exact: true })
		.click();
	await expect.poll(() => f.tickets()[0]!.epicId).toBe("EPIC-2");
	await reopened.getByRole("combobox", { name: "Change epic", exact: true }).click();
	await reopened
		.getByRole("listbox", { name: "Change epic" })
		.getByRole("option", { name: "Remove epic", exact: true })
		.click();
	await expect.poll(() => f.tickets()[0]!.epicId).toBeUndefined();
	await page.reload();
	const afterReload = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(afterReload.getByRole("combobox", { name: "Add epic", exact: true })).toBeVisible();
	expect(f.tickets()[0]!.status).toBe("done");
	expect(f.tickets()[0]!.completedAt).toBe(createdAt);
	f.tickets()[0]!.archivedAt = createdAt;
	await publish("board");
	await expect(afterReload).toContainText("Archived");
	await afterReload.getByRole("combobox", { name: "Add epic", exact: true }).click();
	await afterReload
		.getByRole("listbox", { name: "Add epic" })
		.getByRole("option", { name: "EPIC-1 · Milestone 1", exact: true })
		.click();
	await expect.poll(() => f.tickets()[0]!.epicId).toBe("EPIC-1");
	expect(f.tickets()[0]!.archivedAt).toBe(createdAt);
	expect(f.tickets()[0]!.status).toBe("done");
});

test("epic disclosure works without browser storage and section creation preselects its epic", async ({ page }) => {
	await page.addInitScript(() => {
		Object.defineProperty(window, "localStorage", {
			get: () => {
				throw new Error("Storage unavailable");
			},
		});
	});
	const f = await setup(page);
	f.epics.push({ id: "EPIC-1", projectId, title: "Milestone", description: "", createdAt });
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	const header = page.locator(".backlog-section-header").filter({ hasText: "EPIC-1" });
	await header.getByRole("button", { name: "Collapse EPIC-1", exact: true }).click();
	await expect(header.getByRole("button", { name: "Expand EPIC-1", exact: true })).toHaveAttribute(
		"aria-expanded",
		"false",
	);
	await header.getByRole("button", { name: "Create ticket", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
	await expectDropdownValue(dialog.getByRole("combobox", { name: "Epic", exact: true }), "EPIC-1");
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(header.getByRole("button", { name: "Expand EPIC-1", exact: true })).toHaveAttribute(
		"aria-expanded",
		"false",
	);
	const createUnassigned = page
		.getByRole("region", { name: "No epic", exact: true })
		.getByRole("button", { name: "Create ticket", exact: true });
	await createUnassigned.click();
	const epic = dialog.getByRole("combobox", { name: "Epic", exact: true });
	await expect(epic).toBeEnabled();
	await expect(epic).toHaveText("No epic");
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(createUnassigned).toBeFocused();
});

for (const width of [1280, 390]) {
	test(`epic dropdown icons, keyboard navigation and dismissal at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 844 });
		const f = await setup(page);
		f.epics.push(
			...Array.from({ length: 24 }, (_, index) => ({
				id: `EPIC-${index + 1}`,
				projectId,
				title:
					index === 0
						? "Alpha"
						: index === 1
							? "Alpine"
							: `Milestone ${index + 1} ${"long title ".repeat(8)}`,
				description: "",
				createdAt,
			})),
		);
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await page.getByRole("button", { name: "Create ticket", exact: true }).first().click();
		const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
		const epic = dialog.getByRole("combobox", { name: "Epic", exact: true });
		const list = dialog.getByRole("listbox", { name: "Epic", exact: true });
		await expect(epic).toHaveText("No epic");
		await expect(epic.locator("svg")).toHaveCount(0);
		await epic.press("Enter");
		await expect(list.getByRole("option")).toHaveCount(25);
		const triggerBox = (await epic.boundingBox())!;
		const listBox = (await list.boundingBox())!;
		expect(
			Math.min(
				Math.abs(listBox.y - (triggerBox.y + triggerBox.height)),
				Math.abs(triggerBox.y - (listBox.y + listBox.height)),
			),
		).toBeLessThanOrEqual(5);
		await expect(
			list.getByRole("option", { name: "EPIC-1 · Alpha", exact: true }).locator("svg[aria-hidden=true]"),
		).toHaveCount(1);
		await expect(list.getByRole("option", { name: "No epic", exact: true }).locator("svg")).toHaveCount(0);
		const expectActive = async (name: string) => {
			const option = list.getByRole("option", { name, exact: true });
			await expect(epic).toHaveAttribute("aria-activedescendant", (await option.getAttribute("id"))!);
			await expect(option).toBeInViewport();
		};
		await epic.press("a");
		await expectActive("EPIC-1 · Alpha");
		await epic.press("a");
		await expectActive("EPIC-2 · Alpine");
		await page.clock.install();
		await page.clock.fastForward(701);
		await epic.pressSequentially("ALP");
		await expectActive("EPIC-1 · Alpha");
		await page.clock.fastForward(701);
		await epic.pressSequentially("EPIC-2");
		await expectActive("EPIC-2 · Alpine");
		await expect(epic).toHaveText("No epic");
		await epic.press("Space");
		await expect(list).toBeHidden();
		await expect(epic).toBeFocused();
		await expect(epic).toHaveText("EPIC-2 · Alpine");
		await expect(epic.locator("svg")).toHaveCount(1);
		await epic.click();
		await epic.press("End");
		await expect(list.getByRole("option").last()).toBeInViewport();
		const box = (await list.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(width);
		await page.screenshot({ path: `../../artifacts/forge-browser/dropdown-${width}.png` });
		await epic.press("Home");
		await expectActive("No epic");
		await epic.press("Escape");
		await expect(list).toBeHidden();
		await expect(dialog).toBeVisible();
		await expect(epic).toBeFocused();
		await expect(epic).toHaveText("EPIC-2 · Alpine");
		await epic.press("ArrowDown");
		await dialog.getByRole("textbox", { name: "Title", exact: true }).click();
		await expect(list).toBeHidden();
		await expect(dialog.getByRole("textbox", { name: "Title", exact: true })).toBeFocused();
		await epic.press("ArrowUp");
		await epic.press("Tab");
		await expect(list).toBeHidden();
		await expect(epic).not.toBeFocused();
		await chooseDropdown(epic, "");
		await expect(epic).toHaveText("No epic");
		await epic.click();
		await epic.evaluate((element) => {
			const fieldset = document.createElement("fieldset");
			element.parentElement!.before(fieldset);
			fieldset.append(element.parentElement!);
			fieldset.disabled = true;
		});
		await expect(epic).toBeDisabled();
		await expect(list).toBeHidden();
		await expect(dialog).toBeVisible();
	});
}

test("retired assignees remain visible and can be cleared", async ({ page }) => {
	const f = await setup(page);
	f.tickets()[0]!.executionSettings = { plannerAgentId: projectId };
	await page.route("**/api/task-agents", (route) =>
		route.fulfill({
			json: [
				{
					id: projectId,
					name: "Prior agent",
					models: [{ providerId: projectId, model: "test-model" }],
					retired: true,
				},
			],
		}),
	);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const planner = page.getByRole("combobox", { name: "Planner", exact: true });
	await expect(planner).toHaveText("Prior agent (retired)");
	await planner.click();
	const list = page.getByRole("listbox", { name: "Planner" });
	await expect(list.getByRole("option", { name: "Prior agent (retired)" })).toHaveAttribute("aria-disabled", "true");
	await list.getByRole("option", { name: "Clear assignment" }).click();
	await expect.poll(() => f.tickets()[0]!.executionSettings?.plannerAgentId).toBeUndefined();
	await planner.click();
	await expect(list.getByRole("option", { name: "Prior agent (retired)" })).toHaveCount(0);
});

test("inline ticket title saves independently and supports keyboard save and button discard", async ({ page }) => {
	const f = await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const details = dialog.getByRole("tabpanel", { name: "Details" });
	const settings = details.getByRole("group", { name: "Agent Settings", exact: true });
	const fields = details.getByRole("group", { name: "Fields", exact: true });
	const description = details.getByLabel("Description", { exact: true });
	const edit = dialog.getByRole("button", { name: /^Edit title:/ });
	const title = dialog.getByRole("textbox", { name: "Title", exact: true });
	await expect(edit).toHaveText("First task");
	await expect(title).toHaveCount(0);
	const planner = settings.getByRole("combobox", { name: "Planner", exact: true });
	const project = fields.getByRole("combobox", { name: "Project", exact: true });
	await expect(planner).toBeVisible();
	await expect(project).toBeVisible();
	expect((await project.boundingBox())!.y).toBeLessThan((await planner.boundingBox())!.y);
	await details.getByRole("group", { name: "Edit description" }).click();
	await description.fill("Unsaved scope");
	await edit.click();
	await expect(title).toBeFocused();
	await title.fill("Discard via keyboard");
	await dialog.getByRole("button", { name: "Discard title changes" }).click();
	await expect(edit).toBeFocused();
	await expect(edit).toHaveText("First task");
	await edit.press("Enter");
	await title.fill("Discard via button");
	await dialog.getByRole("button", { name: "Discard title changes" }).click();
	await expect(edit).toHaveText("First task");
	await edit.click();
	await title.fill("   ");
	await title.press("Enter");
	await expect(page.getByRole("alert")).toContainText("Enter a title");
	await title.fill("Updated via keyboard");
	f.failSaves(true);
	await title.press("Enter");
	await expect(page.getByRole("alert").filter({ hasText: "Tickets are unavailable" })).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Save title", exact: true })).toBeEnabled();
	await expect(title).toHaveValue("Updated via keyboard");
	f.failSaves(false);
	await title.press("Enter");
	await expect(edit).toHaveText("Updated via keyboard");
	await expect(edit).toBeFocused();
	await expect(description).toHaveValue("Unsaved scope");
	expect(f.tickets()[0]!.description).not.toBe("Unsaved scope");
	await edit.click();
	await title.fill("Updated via button");
	await dialog.getByRole("button", { name: "Save title" }).click();
	await expect(edit).toHaveText("Updated via button");
	await expect(dialog).toBeVisible();
	expect(f.tickets()[0]!.title).toBe("Updated via button");
});

test("backlog creation and scope saves retain failed drafts and share changes with Board", async ({ page }) => {
	const f = await setup(page);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	const create = page
		.getByRole("group", { name: "Backlog actions" })
		.getByRole("button", { name: "Create ticket", exact: true });
	await create.click();
	let dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
	await dialog.getByLabel("Title", { exact: true }).fill("  New task  ");
	await dialog.getByLabel("Description", { exact: true }).fill("Plain text <script>scope</script>");
	f.failSaves(true);
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	await expect(dialog.getByRole("alert")).toBeVisible();
	await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("  New task  ");
	f.failSaves(false);
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	await expect(create).toBeFocused();
	const open = page.getByRole("button", { name: "TASK-3 New task", exact: true });
	await open.focus();
	await open.press("Enter");
	dialog = page.getByRole("dialog", { name: "TASK-3", exact: true });
	await dialog.getByRole("button", { name: /^Edit title:/ }).click();
	await dialog.getByLabel("Title", { exact: true }).fill("Updated task");
	await dialog.getByLabel("Title", { exact: true }).press("Enter");
	await expect(dialog.getByRole("button", { name: /^Edit title:/ })).toHaveText("Updated task");
	const editDescription = dialog.getByRole("group", { name: "Edit description" });
	await expect(dialog.getByRole("button", { name: "Edit description", exact: true })).toHaveCount(0);
	await editDescription.getByText("Plain text", { exact: false }).click();
	await expect(dialog.getByLabel("Description", { exact: true })).toBeFocused();
	await dialog.getByLabel("Description", { exact: true }).fill("Updated scope");
	await expect(dialog.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
	f.failSaves(true);
	await dialog.getByRole("button", { name: "Save description", exact: true }).click();
	await expect(page.getByRole("alert")).toBeVisible();
	await page.waitForTimeout(1200);
	await expect(page.getByRole("alert")).toBeVisible();
	await expect(dialog.getByLabel("Description", { exact: true })).toHaveValue("Updated scope");
	f.failSaves(false);
	await dialog.getByRole("button", { name: "Save description", exact: true }).click();
	await expect.poll(() => f.tickets().find(({ id }) => id === "TASK-3")?.description).toBe("Updated scope");
	await expect(editDescription).toBeFocused();
	await page.keyboard.press("Enter");
	await dialog.getByLabel("Description", { exact: true }).fill("Discard this scope");
	await dialog.getByRole("button", { name: "Discard description changes" }).click();
	await expect(dialog.getByText("Updated scope", { exact: true })).toBeVisible();
	await editDescription.click();
	await dialog.getByLabel("Description", { exact: true }).fill("Discard with Escape");
	await dialog.getByRole("button", { name: "Discard description changes" }).click();
	await expect(editDescription).toBeFocused();
	await expect(dialog.getByText("Updated scope", { exact: true })).toBeVisible();
	await dialog.getByRole("button", { name: "Close ticket" }).click();
	await expect(page.getByRole("button", { name: "TASK-3 Updated task", exact: true })).toBeFocused();
	await page.goto(boardPath);
	await expect(page.getByRole("button", { name: "TASK-3 Updated task", exact: true })).toBeVisible();
	await page.getByRole("button", { name: "TASK-3 Updated task", exact: true }).click();
	await dragToReady(page, "TASK-3");
	await expect(dialog.getByRole("button", { name: /^Edit title:/ })).toHaveCount(0);
	await dialog.getByRole("button", { name: "Close ticket" }).click();
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(page.getByRole("row").filter({ hasText: "Updated task" })).toContainText("Ready for development");
});

test("switching views shares tickets and the single pending list request", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page);
	await expect(page.locator(".ticket-card")).toHaveCount(2);
	f.blockReads();
	await publish("board");
	await expect.poll(f.held).toBe(1);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(page.getByRole("table").locator("tbody tr:has(td)")).toHaveCount(2);
	await page.goBack();
	await expect(page.locator(".ticket-card")).toHaveCount(2);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	expect(f.held()).toBe(1);
	f.releaseReads();
	await expect(page.locator(".backlog-open")).toHaveCount(2);
});

test("backlog recovers from list errors on the next successful poll", async ({ page }) => {
	await page.clock.install();
	const f = await setup(page);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(page.getByRole("table").locator("tbody tr:has(td)")).toHaveCount(2);
	await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
	f.failLists(true);
	for (let i = 0; i < 3; i++) {
		const failed = page.waitForResponse(
			(response) => new URL(response.url()).pathname === "/api/tickets" && response.status() === 503,
		);
		await page.clock.fastForward(21_000);
		await failed;
	}
	await expect(page.getByRole("alert")).toContainText("Tickets are unavailable", { timeout: 15_000 });
	f.tickets().splice(0);
	f.failLists(false);
	await page.clock.fastForward(21_000);
	await expect(page.locator(".backlog-open")).toHaveCount(0);
	await expect(page.getByText("No visible tickets. Change filters or create a ticket to get started.")).toBeVisible();
	await expect(page.getByRole("alert")).toHaveCount(0);
});

for (const width of [320, 390, 600, 601, 1280]) {
	test(`compact ticket rows and responsive epic progress at ${width}px`, async ({ page }) => {
		const publish = await mockLiveUpdates(page);
		await page.setViewportSize({ width, height: 844 });
		const f = await setup(page);
		const longTitle = "Long ticket title ".repeat(6);
		f.epics.push(
			...[1, 2, 3].map((n) => ({
				id: `EPIC-${n}`,
				projectId,
				title: "Long epic header ".repeat(7),
				description: "",
				createdAt,
			})),
		);
		const base = f.tickets()[0]!;
		f.tickets().splice(
			0,
			2,
			{ ...base, title: longTitle, epicId: "EPIC-2", agentStatus: "queued", status: "todo" },
			{
				...base,
				id: "TASK-2",
				title: "W".repeat(120),
				epicId: "EPIC-2",
				agentStatus: "working",
				status: "in-progress",
			},
			{ ...base, id: "TASK-3", title: "Cleanup", epicId: "EPIC-2", resetting: true },
			{ ...base, id: "TASK-4", title: "Action", epicId: "EPIC-2", needsAttention: true },
			{ ...base, id: "TASK-5", epicId: "EPIC-2", status: "done" },
			{ ...base, id: "TASK-6", epicId: "EPIC-3", status: "done" },
		);
		await publish("board");
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await page.emulateMedia({ reducedMotion: "reduce" });
		const assertRows = async (table: Locator) => {
			await expect(table.locator(".backlog-title-text")).toHaveCount(4);
			for (const text of await table.locator(".backlog-title-text, .backlog-status").all()) {
				await expect(text).toHaveCSS("white-space", "nowrap");
				await expect(text).toHaveCSS("overflow", "hidden");
				await expect(text).toHaveCSS("text-overflow", "ellipsis");
			}
			const ready = table.locator(".ticket-status-todo");
			await expect(ready).toHaveAttribute("title", "Ready for development");
			expect(await ready.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
			const working = table.locator(".ticket-status-in-progress");
			expect((await working.boundingBox())!.width).toBe(80);
			expect(await working.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
			const statusCell = await working.locator("..").boundingBox();
			expect(statusCell!.width).toBeLessThanOrEqual(104);
			// The previous expanding column consumed this much title space.
			expect(statusCell!.width).toBeLessThan(Math.max(116, Math.min(width * 0.19, 190)));
			const unbrokenTitle = table.locator("tr").filter({ hasText: "TASK-2" }).locator(".backlog-title-text");
			expect(await unbrokenTitle.evaluate((e) => e.scrollWidth > e.clientWidth)).toBe(true);
			for (const label of [
				"Agent queued",
				"Agent working",
				"Cancellation and cleanup pending",
				"Action required",
			]) {
				const indicator = table.getByRole("img", { name: label, exact: true });
				await expect(indicator).toBeVisible();
				const icon = (await indicator.boundingBox())!;
				const content = (await indicator.locator("..").boundingBox())!;
				const title = (await indicator.locator("..").locator(".backlog-title-text").boundingBox())!;
				expect(Math.abs(icon.x + icon.width - content.x - content.width)).toBeLessThan(1);
				expect(Math.abs(icon.y + icon.height / 2 - title.y - title.height / 2)).toBeLessThan(1);
				await expect(indicator).toHaveCSS("position", "static");
			}
			expect(await table.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
			await expect(table.getByRole("button", { name: `TASK-1 ${longTitle}`, exact: true })).toHaveAttribute(
				"title",
				longTitle,
			);
		};
		const table = page.locator("#children-EPIC-2");
		await assertRows(table);
		await expect(page.getByRole("progressbar")).toHaveCount(3);
		for (const [index, done, total] of [
			[0, 0, 0],
			[1, 1, 5],
			[2, 1, 1],
		]) {
			const progress = page.getByRole("progressbar").nth(index!);
			await expect(progress).toHaveAccessibleName(`${done} / ${total} done`);
			await expect(progress).toHaveAttribute("aria-valuenow", String(done));
			await expect(progress).toHaveAttribute("aria-valuemax", String(total || 1));
			await expect(progress).toHaveAttribute("aria-valuemin", "0");
			await expect(progress).toHaveAttribute("aria-valuetext", `${done} / ${total} done`);
			await expect(progress.locator(".epic-progress-ring")).toBeVisible({ visible: width <= 600 });
			if (width <= 600) {
				await expect(progress.locator(".epic-progress-ring")).toHaveCSS("width", "20px");
				await expect(progress.locator(".epic-progress-ring")).toHaveCSS("height", "20px");
			}
			await expect(progress.locator("progress")).toBeVisible({ visible: width > 600 });
			await expect(progress.locator(":scope > span")).toBeVisible({ visible: width > 600 });
			await expect(progress.locator(".epic-progress-completion")).toHaveAttribute(
				"stroke-dasharray",
				`${total ? (done! / total) * 100 : 0} 100`,
			);
		}
		for (const heading of await page.locator(".backlog-epic-link > span").all()) {
			await expect(heading).toHaveCSS("text-overflow", "ellipsis");
		}
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		const scroll = page.getByRole("region", { name: "Visible tickets" });
		expect(await scroll.evaluate((e) => e.scrollWidth <= e.clientWidth)).toBe(true);
		for (const indicator of await table.locator(".is-working").all())
			await expect(indicator).toHaveCSS("animation-name", "none");
		const toggle = page.getByRole("button", { name: "Collapse EPIC-2" });
		await toggle.focus();
		await toggle.press("Enter");
		await expect(table).toBeHidden();
		await page.getByRole("button", { name: "Expand EPIC-2" }).press("Space");
		await expect(table).toBeVisible();
		await page.screenshot({ path: `../../artifacts/forge-browser/compact-backlog-${width}.png` });
		await page.locator(".backlog-epic-link").nth(1).click();
		const dialog = page.getByRole("dialog");
		await expect(dialog.locator(".backlog-title-text")).toHaveCount(5);
		await expect(dialog.locator(".ticket-status-done")).toHaveText("Done");
		// The refreshed board removes archived children from the shared detail table too.
		f.tickets().find((t) => t.id === "TASK-5")!.archivedAt = createdAt;
		await publish("board");
		await expect(dialog.locator(".backlog-title-text")).toHaveCount(4);
		await assertRows(dialog.locator(".backlog-table"));
		await expect(dialog.getByRole("progressbar")).toHaveCount(1);
		await expect(dialog.locator(".epic-progress-ring")).toBeVisible({ visible: width <= 600 });
		await page.screenshot({ path: `../../artifacts/forge-browser/compact-epic-${width}.png` });
		const open = dialog.getByRole("button", { name: `TASK-1 ${longTitle}`, exact: true });
		await open.focus();
		await open.press("Enter");
		await expect(page).toHaveURL(/ticket=TASK-1/);
	});
}

for (const width of [1280, 390]) {
	test(`backlog scrolls with a sticky header and fits the page at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 844 });
		const f = await setup(page, true);
		f.tickets()[0]!.title = "Long ticket title ".repeat(6);
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await expect(page.getByRole("table").locator("tbody tr:has(td)")).toHaveCount(60);
		await expect(page.getByRole("alert")).toHaveCount(0);
		const scroll = page.getByRole("region", { name: "Visible tickets" });
		await expect.poll(() => scroll.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
		await scroll.evaluate((element) => {
			element.scrollTop = 400;
		});
		await expect(page.getByRole("heading", { name: "No epic", exact: true })).toBeInViewport();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		expect(await scroll.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
		await page.screenshot({ path: `../../artifacts/forge-browser/tasks-backlog-${width}.png` });
	});
}

for (const width of [1280, 390]) {
	test(`project backlog and board scope work items and creation at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 844 });
		const fixture = await setup(page);
		const otherProject = "123e4567-e89b-42d3-a456-426614174001";
		fixture.epics.push(
			{ id: "EPIC-1", projectId, title: "First project epic", description: "", createdAt },
			{ id: "EPIC-2", projectId: otherProject, title: "Other project epic", description: "", createdAt },
		);
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await expect(page.getByRole("heading", { name: "EPIC-1 · First project epic" })).toBeVisible();
		await expect(page.getByRole("heading", { name: "EPIC-2 · Other project epic" })).toHaveCount(0);
		await switchProject(page, "Reference repo");
		await page.getByRole("tab", { name: "Backlog", exact: true }).click();
		await expect(page.getByRole("heading", { name: "EPIC-2 · Other project epic" })).toBeVisible();
		await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toHaveCount(0);
		await page
			.getByRole("group", { name: "Backlog actions" })
			.getByRole("button", { name: "Create ticket" })
			.click();
		const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
		await dialog.getByLabel("Title", { exact: true }).fill("Other project's task");
		await chooseDropdown(dialog.getByRole("combobox", { name: "Epic", exact: true }), "EPIC-2");
		await dialog.getByRole("button", { name: "Create", exact: true }).click();
		await expect(dialog).toBeHidden();
		await expect(page.getByRole("button", { name: "TASK-3 Other project's task", exact: true })).toBeVisible();
		expect(fixture.tickets().at(-1)).toMatchObject({ projectId: otherProject, epicId: "EPIC-2" });
		await switchProject(page, "Forge");
		await page.getByRole("tab", { name: "Board", exact: true }).click();
		await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
		await expect(page.getByRole("button", { name: "TASK-3 Other project's task", exact: true })).toHaveCount(0);
		await switchProject(page, "Reference repo");
		await page.getByRole("tab", { name: "Board", exact: true }).click();
		await expect(page.getByRole("button", { name: "TASK-3 Other project's task", exact: true })).toBeVisible();
		await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toHaveCount(0);
		await page.getByRole("button", { name: "TASK-3 Other project's task", exact: true }).click();
		const ticket = page.getByRole("dialog", { name: "TASK-3", exact: true });
		await ticket.getByRole("combobox", { name: "Change epic" }).click();
		await expect(ticket.getByRole("option", { name: "EPIC-2 · Other project epic" })).toBeVisible();
		await expect(ticket.getByRole("option", { name: "EPIC-1 · First project epic" })).toHaveCount(0);
		await page.keyboard.press("Escape");
		await ticket.getByRole("button", { name: "Close ticket" }).click();
		await page.getByRole("button", { name: "Create ticket", exact: true }).click();
		await expect(dialog.getByRole("combobox", { name: "Project", exact: true })).toHaveCount(0);
	});
}

test("Back protects creation drafts and discarded forms restore empty through Forward", async ({ page }) => {
	await setup(page);
	await page.getByRole("button", { name: "Switch project" }).click();
	await page.getByRole("group", { name: "Switch project" }).getByRole("link", { name: "View all projects" }).click();
	await expect(page.getByRole("heading", { name: /^Projects/ })).toBeVisible();
	await page.getByRole("link", { name: "Open Forge", exact: true }).click();
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("group", { name: "Backlog actions" }).getByRole("button", { name: "Create ticket" }).click();
	const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
	await dialog.getByLabel("Title", { exact: true }).fill("Keep this board draft");
	await page.goBack();
	const guard = page.getByRole("dialog", { name: "Unsaved changes" });
	await guard.getByRole("button", { name: "Keep editing" }).click();
	await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("Keep this board draft");
	await page.goBack();
	await guard.getByRole("button", { name: "Discard changes" }).click();
	await expect(page).toHaveURL(backlogPath);
	await expect(dialog).toHaveCount(0);
	await page.goForward();
	await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("");
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
	for (const path of [`/projects/${projectId}/tasks`]) {
		await page.goto(path);
		await expect(page.getByRole("heading", { name: "Page not found", exact: true })).toBeVisible();
	}
});

test("Backlog execution settings save before moving to Ready and survive reopening", async ({ page }) => {
	await setup(page);
	const open = page.getByRole("button", { name: "TASK-1 First task", exact: true });
	await open.click();
	const panel = page.getByRole("dialog");
	const skip = panel.getByRole("combobox", { name: "Workflow", exact: true });
	const recommendations = panel.getByRole("combobox", { name: "Agent input", exact: true });
	const project = panel.getByRole("combobox", { name: "Project", exact: true });
	await project.click();
	await expect(panel.getByRole("option", { name: "Select a project" })).toHaveCount(0);
	await project.press("Escape");
	await expectDropdownValue(skip, "planner-subtasks");
	await expectDropdownValue(recommendations, "ask");
	await chooseDropdown(skip, "one-shot");
	await expect(skip).toBeEnabled();
	await chooseDropdown(recommendations, "recommendations");
	await expect(recommendations).toBeEnabled();
	await chooseDropdown(panel.getByRole("combobox", { name: "Implementer", exact: true }), projectId);
	await chooseDropdown(panel.getByRole("combobox", { name: "Permissions", exact: true }), "approve-for-me");
	await expect(panel.getByRole("combobox", { name: "Permissions", exact: true })).toBeEnabled();
	await dragToReady(page);
	await panel.getByRole("button", { name: "Close ticket" }).click();
	await open.click();
	await expect(panel.getByRole("combobox", { name: "Implementer", exact: true })).toHaveText("Default agent");
	await expect(skip).toHaveText("One shot, no planner");
	await expect(recommendations).toHaveText("Accept recommendations");
	await expect(skip).toBeDisabled();
	await expect(recommendations).toBeDisabled();
});

test("Auto-approve plan follows the workflow preset, saves and rolls back on failure", async ({ page }) => {
	await setup(page);
	const open = page.getByRole("button", { name: "TASK-1 First task", exact: true });
	await open.click();
	const panel = page.getByRole("dialog");
	const workflow = panel.getByRole("combobox", { name: "Workflow", exact: true });
	const autoApprove = () => panel.getByRole("checkbox", { name: "Auto-approve plan", exact: true });
	await expect(autoApprove()).toBeVisible();
	await expect(autoApprove()).not.toBeChecked();
	await page.route("**/api/tickets/TASK-1/settings", async (route) => {
		await route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
	});
	await autoApprove().check();
	await expect(page.getByRole("alert")).toBeVisible();
	await expect(autoApprove()).not.toBeChecked();
	await page.unroute("**/api/tickets/TASK-1/settings");
	await autoApprove().check();
	await expect(autoApprove()).toBeChecked();
	await panel.getByRole("button", { name: "Close ticket" }).click();
	await open.click();
	await expect(autoApprove()).toBeChecked();
	await chooseDropdown(workflow, "planner-subtasks");
	await expect(autoApprove()).toBeChecked();
	await chooseDropdown(workflow, "one-shot");
	await expect(autoApprove()).toHaveCount(0);
	await chooseDropdown(workflow, "planner-implementer");
	await expect(autoApprove()).toBeChecked();
	await dragToReady(page);
	await expect(autoApprove()).toBeDisabled();
	await expect(autoApprove()).toBeChecked();
});

test("ticket Details retains settings and Chat supports skill and file completion", async ({ page }) => {
	await setup(page, false, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const panel = page.getByRole("dialog");
	await expect(panel.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
	await panel.getByRole("tab", { name: "Details", exact: true }).click();
	await expect(panel.getByRole("combobox", { name: "Workflow", exact: true })).toBeDisabled();
	await expect(panel.getByRole("combobox", { name: "Agent input", exact: true })).toBeDisabled();
	await expect(panel.getByRole("combobox", { name: "Permissions", exact: true })).toBeDisabled();
	await panel.getByRole("tab", { name: "Chat", exact: true }).click();
	await panel.getByRole("button", { name: "Attempt 1", exact: true }).click();
	const message = panel.getByRole("textbox", { name: "Message", exact: true });
	await message.fill("Use $rev");
	await panel.getByRole("option", { name: /review.*Review changes/ }).click();
	await expect(message).toHaveValue("Use $review ");
	await message.press("@");
	await expect(panel.getByRole("option", { name: "src/main.ts", exact: true })).toBeVisible();
	await message.press("Tab");
	await expect(message).toHaveValue("Use $review @src/main.ts ");
	await panel.getByRole("tab", { name: "Details", exact: true }).click();
	await expect(panel.getByRole("combobox", { name: "Workflow", exact: true })).toBeDisabled();
	await expect(panel.getByRole("combobox", { name: "Agent input", exact: true })).toBeDisabled();
	await panel.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect(message).toHaveValue("Use $review @src/main.ts ");
});

test("ticket flags retain saved values on failure and disable during saving and settled states", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	const fixture = await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const panel = page.getByRole("dialog");
	const skip = panel.getByRole("combobox", { name: "Workflow", exact: true });
	const recommendations = panel.getByRole("combobox", { name: "Agent input", exact: true });
	let release = () => {};
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/tickets/TASK-1/settings", async (route) => {
		await pending;
		await route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
	});
	await chooseDropdown(skip, "one-shot");
	await expect(skip).toBeDisabled();
	await expect(recommendations).toBeDisabled();
	release();
	await expect(page.getByRole("alert")).toBeVisible();
	await expect(skip).toBeEnabled();
	await expectDropdownValue(skip, "planner-subtasks");
	await expectDropdownValue(recommendations, "ask");
	await page.unroute("**/api/tickets/TASK-1/settings");
	await chooseDropdown(recommendations, "recommendations");
	await expect(recommendations).toBeEnabled();
	const ticket = fixture.tickets()[0]!;
	ticket.resetting = true;
	await publish("board");
	await expect(skip).toBeDisabled();
	await expect(recommendations).toBeDisabled();
	delete ticket.resetting;
	ticket.status = "done";
	await publish("board");
	await expect(skip).toBeDisabled();
	await expect(recommendations).toBeDisabled();
	ticket.archivedAt = createdAt;
	ticket.status = "backlog";
	await publish("board");
	await expect(panel.getByText("Archived · Read only", { exact: true })).toBeVisible();
	await expect(skip).toBeDisabled();
	await expect(recommendations).toBeDisabled();
	await expect(recommendations).toHaveText("Accept recommendations");
});

test("ticket archive requires confirmation and removes the card only after success", async ({ page }) => {
	const fixture = await setup(page);
	const card = page.getByRole("button", { name: "TASK-1 First task", exact: true });
	await card.click();
	const archive = page.getByRole("button", { name: "Archive ticket", exact: true });
	const actions = page.getByRole("button", { name: "Ticket actions", exact: true });
	await actions.click();
	await archive.click();
	const confirmation = page.getByRole("dialog", { name: "Archive TASK-1?" });
	const cancel = confirmation.getByRole("button", { name: "Cancel", exact: true });
	const confirm = confirmation.getByRole("button", { name: "Archive", exact: true });
	await expect(cancel).toBeFocused();
	await cancel.click();
	await expect(confirmation).toBeHidden();
	await expect(actions).toBeFocused();
	await actions.click();
	await archive.click();
	await page.keyboard.press("Escape");
	await expect(confirmation).toBeHidden();
	await expect(actions).toBeFocused();
	expect(fixture.operations).toEqual([]);

	fixture.setArchiveFailure(true);
	await actions.click();
	await archive.click();
	await confirm.click();
	await expect(confirmation.getByRole("alert")).toHaveText(
		"Tickets are unavailable. Retry or check the server logs.",
	);
	fixture.setArchiveFailure(false);
	await confirm.evaluate((button: HTMLButtonElement) => {
		button.click();
		button.click();
	});
	await expect(page.getByRole("dialog")).toHaveCount(0);
	await expect(card).toHaveCount(0);
	await expect(page.getByRole("button", { name: "TASK-2 Second task", exact: true })).toBeVisible();
	expect(fixture.operations).toEqual(["archive", "archive"]);
});

test("agent icons poll from queued to working to idle, and attention takes precedence", async ({ page }) => {
	await page.clock.install();
	const fixture = await setup(page);
	const card = page.locator('[data-ticket-id="TASK-1"]');
	fixture.setAgentStatus("queued");
	await page.clock.fastForward(21_000);
	const clock = card.getByRole("img", { name: "Agent queued" });
	await expect(clock).toBeVisible();
	await expect(clock.locator("title")).toHaveText("Agent queued");
	const bounds = await card.locator(".ticket-open").boundingBox();
	const icon = await clock.boundingBox();
	expect(icon!.width).toBe(16);
	expect(icon!.height).toBe(16);
	expect(bounds!.x + bounds!.width - icon!.x - icon!.width).toBeCloseTo(12, 0);
	expect(bounds!.y + bounds!.height - icon!.y - icon!.height).toBeCloseTo(12, 0);
	fixture.setAgentStatus("working");
	await page.clock.fastForward(21_000);
	const spinner = card.getByRole("img", { name: "Agent working" });
	await expect(spinner).toBeVisible();
	await expect(clock).toHaveCount(0);
	await expect(spinner).toHaveCSS("animation-name", "ticket-agent-spin");
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect(spinner).toHaveCSS("animation-name", "none");
	fixture.setAgentStatus("working", true);
	await page.clock.fastForward(21_000);
	const dot = card.getByRole("img", { name: "Action required" });
	await expect(dot).toBeVisible();
	await expect(dot).toHaveAttribute("title", "Action required");
	await expect(card.getByRole("img")).toHaveCount(1);
	await expect(card).toHaveCSS("background-color", "rgb(81, 43, 18)");
	expect(await dot.boundingBox()).toEqual(icon);
	const paint = await dot.evaluate((element) => {
		const style = getComputedStyle(element, "::before");
		return [style.width, style.height, style.backgroundColor, style.borderRadius];
	});
	expect(paint).toEqual(["8px", "8px", "rgb(245, 158, 66)", "50%"]);
	await card.locator(".ticket-open").focus();
	await page.keyboard.press("Tab");
	await page.keyboard.press("Shift+Tab");
	await expect(card.locator(".ticket-open")).toBeFocused();
	await expect(card.locator(".ticket-open")).toHaveCSS("outline-style", "solid");
	await card.hover();
	await expect(card).toHaveCSS("background-color", "rgb(99, 54, 21)");
	await expect(card.locator(".ticket-key")).toHaveCSS("color", "rgb(242, 201, 165)");
	await page.mouse.move(0, 0);
	await expect(spinner).toHaveCount(0);
	for (const status of ["working", "queued", undefined] as const) {
		fixture.setAgentStatus(status, true);
		await page.clock.fastForward(21_000);
		await expect(dot).toBeVisible({ timeout: 10_000 });
		fixture.setAgentStatus(status);
		await page.clock.fastForward(21_000);
		await expect(dot).toHaveCount(0);
		await expect(card).toHaveCSS("background-color", "rgb(33, 38, 45)");
		await expect(card.getByRole("img")).toHaveCount(status ? 1 : 0);
	}
	fixture.setAgentStatus();
	await expect(card.getByRole("img")).toHaveCount(0);
	fixture.setAgentStatus("queued");
	await page.clock.fastForward(21_000);
	await expect(clock).toBeVisible();
	await card.getByRole("button", { name: "Drag TASK-1", exact: true }).hover();
	await page.mouse.down();
	await page.mouse.move(bounds!.x + 80, bounds!.y + 10, { steps: 8 });
	await expect(page.locator(".ticket-drag-preview")).toBeVisible();
	await page.keyboard.press("Escape");
	await page.mouse.up();
	await expect(page.locator(".ticket-drag-preview")).toHaveCount(0);
	await expect(clock).toBeVisible();
	await clock.click();
	await expect(page.getByRole("dialog")).toBeVisible();
});

test("board cards fit full ticket keys on phones and shorten them when space runs out", async ({ page }) => {
	await page.setViewportSize({ width: 320, height: 844 });
	const fixture = await setup(page);
	const ticket = {
		...fixture.tickets()[0]!,
		id: "TASK-8888",
		epicId: "EPIC-888",
		needsAttention: true as const,
		assignee: { name: "Maxine", avatarColour: "Coral", avatarSymbol: "Star" },
	};
	fixture.tickets().push(ticket, { ...ticket, id: "TASK-8888888", epicId: "EPIC-8888888" });
	await page.reload();

	const full = page.locator('[data-ticket-id="TASK-8888"]');
	const epic = full.getByText("EPIC-888", { exact: true });
	const task = full.getByText("TASK-8888", { exact: true });
	await expect(epic).toBeVisible();
	await expect(task).toBeVisible();
	const epicBounds = (await epic.boundingBox())!;
	const taskBounds = (await task.boundingBox())!;
	expect(taskBounds.y).toBe(epicBounds.y);
	const indicator = (await full.locator(".ticket-indicators").boundingBox())!;
	expect(taskBounds.x + taskBounds.width).toBeLessThan(indicator.x);

	const board = (await page.locator(".kanban-columns").boundingBox())!;
	const next = (await page.getByRole("region", { name: "Ready for development", exact: true }).boundingBox())!;
	expect(board.x + board.width - next.x).toBeGreaterThanOrEqual(16);

	const longer = page.locator('[data-ticket-id="TASK-8888888"]');
	await expect(longer.getByText("E-8888888", { exact: true })).toBeVisible();
	await expect(longer.getByText("T-8888888", { exact: true })).toBeVisible();
	await expect(
		longer.getByRole("button", { name: "TASK-8888888 First task", exact: true }),
	).toHaveAccessibleDescription(/EPIC-8888888/);
	await page.setViewportSize({ width: 1440, height: 900 });
	await expect(longer.getByText("TASK-8888888", { exact: true })).toBeVisible();
	await expect(longer.getByText("EPIC-8888888", { exact: true })).toBeVisible();
});

test("mobile agent icons reserve room for long titles and metadata", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.emulateMedia({ reducedMotion: "reduce" });
	const fixture = await setup(page);
	fixture.setTitle(
		"Long title with many words to wrap across the narrow mobile ticket card and preserve room for the status icon",
	);
	fixture.setAgentStatus("working");
	await publish("board");
	const card = page.locator('[data-ticket-id="TASK-1"]');
	const spinner = card.getByRole("img", { name: "Agent working" });
	await expect(spinner).toBeVisible();
	const icon = await spinner.boundingBox();
	for (const selector of [".ticket-title", ".ticket-key"]) {
		const content = await card.locator(selector).boundingBox();
		expect(content!.x + content!.width).toBeLessThan(icon!.x);
	}
	const bounds = await card.locator(".ticket-open").boundingBox();
	expect(bounds!.x + bounds!.width - icon!.x - icon!.width).toBeCloseTo(12, 0);
	expect(bounds!.y + bounds!.height - icon!.y - icon!.height).toBeCloseTo(12, 0);
	fixture.setAgentStatus("working", true);
	await publish("board");
	const dot = card.getByRole("img", { name: "Action required" });
	await expect(dot).toBeVisible();
	expect(await dot.boundingBox()).toEqual(icon);
	await expect(card.getByRole("img")).toHaveCount(1);
	await expect(card).toHaveCSS("background-color", "rgb(81, 43, 18)");
});

test("board settings persist automatic sync and retain the confirmed value on failure", async ({ page }) => {
	await setup(page);
	const button = page.getByRole("button", { name: "Board settings", exact: true });
	await button.click();
	const modal = page.getByRole("dialog", { name: "Board settings" });
	const checkbox = modal.getByRole("checkbox", { name: "Automatically sync main after ticket merges" });
	await expect(checkbox).not.toBeChecked();
	const box = (await checkbox.boundingBox())!;
	const caption = (await modal
		.getByText("Automatically sync main after ticket merges", { exact: true })
		.boundingBox())!;
	expect(box.x + box.width).toBeLessThan(caption.x);
	expect(Math.abs(box.y + box.height / 2 - caption.y - caption.height / 2)).toBeLessThan(1);
	const enabled = page.waitForRequest(
		(request) => request.url().endsWith("/api/board/settings") && request.method() === "PATCH",
	);
	await checkbox.click();
	expect((await enabled).postDataJSON()).toEqual({ autoSyncMain: true });
	await expect(checkbox).toBeChecked();
	await modal.getByRole("button", { name: "Close board settings" }).click();
	await button.click();
	await expect(checkbox).toBeChecked();
	const disabled = page.waitForRequest(
		(request) => request.url().endsWith("/api/board/settings") && request.method() === "PATCH",
	);
	await checkbox.click();
	expect((await disabled).postDataJSON()).toEqual({ autoSyncMain: false });
	await expect(checkbox).not.toBeChecked();
	await page.route("**/api/board/settings", (route) =>
		route.request().method() === "PATCH"
			? route.fulfill({ status: 500, json: { error: "Save failed" } })
			: route.fallback(),
	);
	await checkbox.click();
	await expect(checkbox).not.toBeChecked();
	await expect(page.getByRole("alert")).toBeVisible();
});

test("board settings automatically save the limit and control pause, stop and resume", async ({ page }) => {
	const fixture = await setup(page);
	const settings = page.getByRole("button", { name: "Board settings", exact: true });
	const toolbar = page.getByRole("group", { name: "Board actions" });
	await toolbar.getByRole("button", { name: "Pause new tickets" }).click();
	await settings.click();
	const modal = page.getByRole("dialog", { name: "Board settings" });
	await modal.getByRole("button", { name: "Resume ticket dispatch" }).click();
	await expect(modal.getByRole("status")).toHaveText("Ticket dispatch resumed.");
	const slider = modal.getByRole("slider", { name: "In progress tickets" });
	await expect(modal.getByRole("slider")).toHaveCount(1);
	await expect(slider).toHaveAttribute("aria-valuetext", "3");
	await expect(modal.locator(".task-agent-concurrency-stops")).toHaveText("1234510");
	await expect(modal.getByText("Standalone chats are not limited by this setting.")).toBeVisible();
	await slider.press("End");
	await expect(modal.getByRole("status")).toHaveText("In progress tickets are limited to 10.");
	await slider.press("ArrowLeft");
	await expect(slider).toHaveAttribute("aria-valuetext", "5");
	await expect(modal.getByRole("status")).toHaveText("In progress tickets are limited to 5.");
	await expect(modal.getByRole("button", { name: "Save limit" })).toHaveCount(0);
	await modal.getByRole("button", { name: "Pause new tickets" }).click();
	await expect(modal.getByRole("status")).toHaveText("New tickets are paused.");
	await modal.getByRole("button", { name: "Close board settings" }).click();
	await expect(toolbar.getByRole("button", { name: "Resume ticket dispatch" })).toBeEnabled();
	await settings.click();
	expect(fixture.stopRequests()).toBe(0);
	await modal.getByRole("button", { name: "Stop all agents" }).click();
	await expect(modal.getByRole("alert")).toHaveText(
		"Interruption requested for 2 agents. Executions settled: 1. 1 execution remains unresolved. Retry Stop all agents to reconcile again.",
	);
	expect(fixture.stopRequests()).toBe(1);
	await expect(modal.getByRole("button", { name: "Stop all agents" })).toBeEnabled();
	await modal.getByRole("button", { name: "Stop all agents" }).click();
	await expect.poll(fixture.stopRequests).toBe(2);
	await expect(modal.getByRole("status")).toHaveText("Interruption requested for 0 agents. Executions settled: 1.");
	await modal.getByRole("button", { name: "Resume ticket dispatch" }).click();
	await expect(modal.getByRole("status")).toHaveText("Ticket dispatch resumed.");
	await modal.getByRole("button", { name: "Close board settings" }).click();
	await expect(settings).toBeFocused();
	await settings.click();
	await expect(modal.getByText("Ready tickets start when agent and provider capacity opens.")).toBeVisible();
	await expect(slider).toHaveAttribute("aria-valuetext", "5");
});

test("project board settings select and clear a required check, including a saved unavailable workflow", async ({
	page,
}) => {
	await setup(page);
	const workflow = { path: ".github/workflows/ci.yml", name: "Continuous integration" };
	let requiredWorkflowPath: string | null = null;
	let unavailable = false;
	await page.route(`**/api/projects/${projectId}/board/settings`, (route) => {
		if (route.request().method() === "PATCH")
			requiredWorkflowPath = route.request().postDataJSON().requiredWorkflowPath as string | null;
		return route.fulfill({
			json: {
				requiredWorkflowPath,
				workflows: unavailable ? [] : [workflow],
				unavailableReason: unavailable && requiredWorkflowPath ? "The saved workflow is missing." : null,
			},
		});
	});
	const button = page.getByRole("button", { name: "Board settings", exact: true });
	await button.click();
	const selector = page.getByRole("combobox", { name: "Required merge check" });
	await expect(selector).toBeEnabled();
	await expectDropdownValue(selector, "");
	await chooseDropdown(selector, workflow.path);
	await expectDropdownValue(selector, workflow.path);
	await page.getByRole("button", { name: "Close board settings" }).click();
	unavailable = true;
	await button.click();
	await expect(selector).toHaveText("ci.yml (unavailable)");
	await selector.click();
	await expect(page.getByRole("option", { name: "ci.yml (unavailable)" })).toHaveAttribute("aria-disabled", "true");
	await selector.press("Escape");
	await expect(page.getByText("The saved workflow is missing.")).toBeVisible();
	await chooseDropdown(selector, "");
	await expectDropdownValue(selector, "");
});

test("ticket details display a blocked required check and the retry action", async ({ page }) => {
	const f = await setup(page);
	f.setAgentStatus();
	f.setWorkflow({
		phase: "implementation",
		state: "failed",
		resultSha: "a".repeat(40),
		mergeRetryEligible: true,
		mergeCheck: {
			state: "blocked",
			runId: projectId,
			reason: "No matching GitHub Actions run appeared before the deadline.",
		},
	});
	await page.locator('[data-ticket-id="TASK-1"] .ticket-open').click();
	await expect(page.getByText("Required merge check blocked")).toBeVisible();
	await expect(page.getByRole("alert")).toContainText("No matching GitHub Actions run");
	await expect(page.getByRole("button", { name: "Queue merge" })).toBeVisible();
});

test("Docker statistics, cleanup progress and retries stay independent of agent controls", async ({ page }) => {
	await page.clock.install();
	const fixture = await setup(page);
	const id = "a".repeat(64);
	fixture.setDocker({
		containers: [
			{
				id,
				name: "unattributed",
				image: "app:latest",
				status: "running",
				ports: "8080:80/tcp",
				stats: {
					cpu: "2.50%",
					memory: "12MiB / 1GiB",
					network: "1kB / 2kB",
					block: "3kB / 4kB",
					processes: "5",
				},
			},
		],
	});
	await page.goto("/settings?view=docker");
	const section = page.getByRole("region", { name: "Docker containers" });
	await expect(section.getByText("unattributed", { exact: false })).toBeVisible();
	for (const value of ["aaaaaaaaaaaa", "2.50%", "12MiB / 1GiB", "1kB / 2kB", "3kB / 4kB", "5"])
		await expect(section.getByText(value, { exact: true })).toBeVisible();
	await page.route(
		"**/api/board/docker",
		(route) => route.fulfill({ status: 503, json: { error: "docker-unavailable" } }),
		{ times: 1 },
	);
	await section.getByRole("button", { name: "Kill and clean up", exact: true }).click();
	await expect(section.getByRole("status")).toContainText("Cleanup running");
	await expect(page.getByRole("alert")).toContainText("Docker status unavailable");
	await expect(section.getByRole("button", { name: "Refresh Docker" })).toBeEnabled();
	expect(fixture.dockerCleanups).toEqual([id]);
	expect(fixture.stopRequests()).toBe(0);
	const operation: DockerOperation = {
		id: "123e4567-e89b-42d3-a456-426614174099",
		target: id,
		status: "partial",
		progress: "Cleanup finished",
		failures: ["Remove volume named"],
		retained: ["image: shared (shared)"],
		remaining: { containers: [], images: ["shared"], networks: [], volumes: ["named"], buildCache: [] },
	};
	fixture.setDocker({ containers: [], operation });
	await page.clock.fastForward(5100);
	await expect(page.getByRole("alert")).toContainText("Remove volume named");
	await expect(section.getByText("image: shared (shared)", { exact: true })).toBeVisible();
	await section.getByRole("button", { name: "Retry Docker cleanup" }).click();
	await expect.poll(() => fixture.dockerCleanups).toEqual([id, id]);
	fixture.setDocker({ operation: { ...operation, status: "completed", failures: [] }, statisticsStale: true });
	await section.getByRole("button", { name: "Refresh Docker" }).click();
	await expect(section.getByText("Statistics are stale or unavailable.")).toBeVisible();
	await expect(section.getByText(/No running containers/)).toBeVisible();
	await expect(section.getByRole("button", { name: "Kill all and clean Docker" })).toBeEnabled();
	await section.getByRole("button", { name: "Kill all and clean Docker" }).click();
	await expect.poll(() => fixture.dockerCleanups.at(-1)).toBe("all");
	expect(fixture.stopRequests()).toBe(0);
});

test("Docker tab follows Disk usage and polls only while selected and visible", async ({ page }) => {
	await page.clock.install();
	const fixture = await setup(page);
	await page.getByRole("button", { name: "Board settings", exact: true }).click();
	await expect(page.getByRole("region", { name: "Docker containers" })).toHaveCount(0);
	await page.keyboard.press("Escape");
	await page.goto("/settings?view=disk");
	const disk = page.getByRole("tab", { name: "Disk usage" });
	const docker = page.getByRole("tab", { name: "Docker containers" });
	const tabs = page.getByRole("tablist", { name: "Settings sections" }).getByRole("tab");
	await expect(disk).toBeVisible();
	expect((await tabs.allTextContents()).slice(-4)).toEqual([
		"Disk usage",
		"Docker containers",
		"Forge logs",
		"About",
	]);
	await docker.click();
	await expect(page.getByRole("tab", { name: "Docker containers" })).toHaveAttribute("aria-selected", "true");
	const section = page.getByRole("region", { name: "Docker containers" });
	await expect(section.getByText(/No running containers/)).toBeVisible();
	const first = fixture.dockerReads();
	await page.clock.fastForward(5100);
	expect(fixture.dockerReads()).toBe(first);
	await page.clock.fastForward(15_000);
	await expect.poll(fixture.dockerReads).toBe(first + 1);
	await expect(section.getByRole("button", { name: "Refresh Docker" })).toBeEnabled();
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await page.clock.fastForward(21_000);
	expect(fixture.dockerReads()).toBe(first + 1);
	fixture.setDocker({ available: false, statisticsStale: true });
	await page.evaluate(() => {
		Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect(page.getByRole("alert")).toContainText("Docker unavailable");
	await disk.click();
	const closed = fixture.dockerReads();
	await page.clock.fastForward(21_000);
	expect(fixture.dockerReads()).toBe(closed);
});

test("Docker refreshes do not overlap and closing cancels a pending poll", async ({ page }) => {
	await page.clock.install();
	await setup(page);
	await page.goto("/settings?view=docker");
	await expect(
		page.getByRole("region", { name: "Docker containers" }).getByText(/No running containers/),
	).toBeVisible();
	let reads = 0;
	let release!: () => void;
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/board/docker", async (route) => {
		reads++;
		await held;
		await route
			.fulfill({
				json: { available: true, containers: [], statisticsAt: null, statisticsStale: false, operation: null },
			})
			.catch(() => {});
	});
	await page.getByRole("button", { name: "Refresh Docker" }).click();
	await expect.poll(() => reads).toBe(1);
	await page.clock.fastForward(15000);
	expect(reads).toBe(1);
	await expect(page.getByRole("button", { name: "Refresh Docker" })).toBeDisabled();
	await page.getByRole("tab", { name: "Disk usage" }).click();
	release();
	await page.clock.fastForward(15000);
	expect(reads).toBe(1);
});

test("ticket sections are keyboard navigable tabs with a labelled active panel", async ({ page }) => {
	await setup(page, false, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1" });
	const tablist = modal.getByRole("tablist", { name: "Ticket sections" });
	const chat = tablist.getByRole("tab", { name: "Chat" });
	const details = tablist.getByRole("tab", { name: "Details" });
	const diff = tablist.getByRole("tab", { name: "Diff" });
	const cost = tablist.getByRole("tab", { name: "Cost" });
	const history = tablist.getByRole("tab", { name: "History" });
	await expect(tablist.getByRole("tab")).toHaveCount(5);
	await expect(chat).toHaveAttribute("aria-selected", "true");
	await details.focus();
	await details.press("ArrowRight");
	await expect(diff).toBeFocused();
	await expect(modal.getByRole("tabpanel", { name: "Diff" })).toBeVisible();
	await diff.press("ArrowRight");
	await expect(chat).toBeFocused();
	await expect(modal.getByRole("tabpanel", { name: "Chat" })).toBeVisible();
	await expect(modal.getByRole("tabpanel")).toHaveCount(1);
	await chat.press("ArrowRight");
	await expect(history).toBeFocused();
	await expect(modal.getByRole("tabpanel", { name: "History" })).toBeVisible();
	await history.press("ArrowRight");
	await expect(cost).toBeFocused();
	await expect(cost).toHaveAttribute("aria-selected", "true");
	await cost.press("ArrowRight");
	await expect(details).toBeFocused();
	await expect(details).toHaveAttribute("aria-selected", "true");
	await details.press("End");
	await expect(cost).toBeFocused();
	await expect(cost).toHaveAttribute("aria-selected", "true");
	await cost.press("Home");
	await expect(modal.getByRole("tabpanel", { name: "Details" })).toBeVisible();
});

test("legacy ticket Utils links normalize while preserving other URL components", async ({ page }) => {
	await setup(page);
	await page.goto(`${boardPath}?ticket=TASK-1&tab=utils&view=board#context`);
	const ticket = page.getByRole("dialog", { name: "TASK-1" });
	await expect(ticket.getByRole("tab", { name: "Details" })).toHaveAttribute("aria-selected", "true");
	await expect(page).toHaveURL(/ticket=TASK-1&tab=details&view=board#context$/);
	await expect(ticket.getByRole("button", { name: "Ticket actions" })).toHaveAttribute("aria-expanded", "false");
	await expect(ticket.getByRole("tab")).toHaveCount(5);
});

test("review assignment is optional, retained when disabled, and locked after backlog", async ({ page }) => {
	const f = await setup(page);
	const ticket = f.tickets().find(({ id }) => id === "TASK-1")!;
	const url = `${boardPath}?ticket=TASK-1&tab=details`;
	await page.goto(url);
	const settings = page.getByRole("group", { name: "Agent Settings", exact: true });
	const enabled = settings.getByRole("checkbox", { name: "Enable review agent" });
	const reviewer = settings.getByRole("combobox", { name: "Reviewer", exact: true });
	await expect(enabled).not.toBeChecked();
	await expect(reviewer).toHaveCount(0);
	await enabled.check();
	await chooseDropdown(reviewer, projectId);
	await expect.poll(() => ticket.executionSettings?.reviewerAgentId).toBe(projectId);
	await enabled.uncheck();
	await expect.poll(() => ticket.executionSettings?.reviewEnabled).toBe(false);
	await page.reload();
	await expect(enabled).not.toBeChecked();
	await expect(reviewer).toHaveCount(0);
	await enabled.check();
	await expect(reviewer).toHaveText("Default agent");
	await expect.poll(() => ticket.executionSettings?.reviewEnabled).toBe(true);
	ticket.status = "todo";
	await page.reload();
	await expect(enabled).toBeChecked();
	await expect(reviewer).toHaveText("Default agent");
	await expect(enabled).toBeDisabled();
	await expect(reviewer).toBeDisabled();
});

test("Details shows review results above the plan and on completed One shot tickets", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page, false, true);
	const ticket = f.tickets().find(({ id }) => id === "TASK-1")!;
	ticket.status = "in-progress";
	ticket.executionSettings = { reviewEnabled: true, reviewerAgentId: projectId };
	const candidateSha = "b".repeat(40);
	const review = {
		outcome: "request-changes",
		baseSha: "a".repeat(40),
		candidateSha,
		reviewedAt: createdAt,
		reviewAreas: {
			correctness: { score: 45, summary: "Fix **the race** in src/main.ts." },
			maintainability: { score: 80, summary: "The helper is readable." },
			performance: { score: 100, summary: "The query stays bounded." },
			security: { score: 90, summary: "Inputs are validated." },
		},
	} as const;
	const workflow = {
		phase: "code-review",
		state: "running",
		workspaceId: projectId,
		resultSha: candidateSha,
		plan: { revision: 1, text: "Saved plan" },
		review: { ...review, superseded: true },
	} as const;
	f.setWorkflow(workflow);
	await page.goto(`${boardPath}?ticket=TASK-1&tab=details`);
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const details = dialog.getByRole("tabpanel", { name: "Details" });
	const section = details.getByRole("group", { name: "Review", exact: true });
	await expect(dialog.getByText("Review in progress", { exact: true })).toBeVisible();
	await expect(details.locator("fieldset > legend")).toHaveText([
		"Description",
		"Review",
		"Plan",
		"Fields",
		"Agent Settings",
	]);
	await expect(section).toContainText("Changes requested · Superseded");
	await expect(section.getByText(candidateSha.slice(0, 12))).toHaveAttribute("title", candidateSha);
	await expect(section.getByRole("heading")).toHaveText([
		"Correctness · 45/100",
		"Maintainability · 80/100",
		"Performance · 100/100",
		"Security · 90/100",
	]);
	for (const { summary } of Object.values(review.reviewAreas)) {
		await expect(section.getByText(summary, { exact: true })).toBeVisible();
	}
	await expect(section).not.toContainText("Below minimum");
	f.setWorkflow({
		...workflow,
		review: {
			...review,
			findings: [
				{
					area: "correctness",
					severity: "High",
					disposition: "blocking",
					summary: "Concurrent saves lose edits.",
				},
				{ area: "performance", severity: "Low", disposition: "advisory", summary: "Reuse the computed label." },
			],
		},
	});
	await publish("workflow");
	await expect(section.getByRole("heading", { name: "Correctness · 45/100 · Below minimum of 80" })).toBeVisible();
	await expect(section.getByText("Correctness · High · Blocking")).toBeVisible();
	await expect(section.getByText("Performance · Low · Advisory")).toBeVisible();

	f.setWorkflow({
		...workflow,
		review,
		state: "failed",
		mergeRetryEligible: true,
		mergeCheck: { state: "blocked", reason: "The Reviewer returned an invalid review." },
	});
	await publish("workflow");
	await expect(dialog.getByRole("alert")).toHaveText("The Reviewer returned an invalid review.");
	await page.route("**/api/tickets/TASK-1/merge", (route) => {
		expect(route.request().method()).toBe("POST");
		return route.fulfill({
			json: {
				...workflow,
				ticketId: ticket.id,
				phase: "implementation",
				state: "merge-queued",
				mergeAttempts: 0,
				review,
			},
		});
	});
	await dialog.getByRole("button", { name: "Retry merge" }).click();
	await expect(dialog.getByText("Queued to merge", { exact: true })).toBeVisible();

	const actions = dialog.getByRole("button", { name: "Ticket actions" });
	const merge = dialog.getByRole("button", { name: "Merge branch into main" });
	let mergeCalls = 0;
	await page.route("**/api/tickets/TASK-1/merge-into-main", (route) => {
		mergeCalls++;
		expect(route.request().method()).toBe("POST");
		expect(route.request().postDataJSON()).toEqual({});
		ticket.status = "done";
		const done = { ...workflow, phase: "implementation", state: "idle", review } as const;
		f.setWorkflow(done);
		return route.fulfill({
			json: { sha: candidateSha, workflow: { ...done, ticketId: ticket.id, mergeAttempts: 0 } },
		});
	});
	await expect(section.getByText("Changes requested", { exact: true })).toBeVisible();
	await actions.click();
	await expect(merge).toBeEnabled();
	const confirmation = "Bypass pre-merge review, merge committed work into local main, and mark this ticket Done?";
	page.once("dialog", async (prompt) => {
		expect(prompt.message()).toBe(confirmation);
		await prompt.dismiss();
	});
	await merge.click();
	expect(mergeCalls).toBe(0);
	await actions.click();
	page.once("dialog", async (prompt) => {
		expect(prompt.message()).toBe(confirmation);
		await prompt.accept();
	});
	await merge.click();
	await expect(dialog.locator(".ticket-status-done")).toHaveText("Done");
	await expect(section.getByText("Changes requested", { exact: true })).toBeVisible();
	expect(mergeCalls).toBe(1);

	ticket.executionSettings.workflowPreset = "one-shot";
	f.setWorkflow({
		phase: "implementation",
		state: "idle",
		plan: undefined,
		review: { ...review, outcome: "approve" },
	});
	await page.reload();
	await expect(section.getByText("Approved", { exact: true })).toBeVisible();
	await expect(section).not.toContainText("Superseded");
	await expect(details.getByRole("group", { name: "Plan", exact: true })).toHaveCount(0);
	await expect(details.getByRole("combobox", { name: "Planner", exact: true })).toHaveCount(0);
});

for (const action of ["Reconcile execution", "Retry loading history"] as const) {
	test(`${action} restores ticket chat after an automatic resume fails`, async ({ page }) => {
		const f = await setup(page, false, true);
		const ticket = f.tickets().find(({ id }) => id === "TASK-1")!;
		ticket.status = "in-progress";
		const threadId = "123e4567-e89b-42d3-a456-426614174010";
		const workflow = {
			ticketId: ticket.id,
			phase: "implementation",
			state: "uncertain",
			implementerId: threadId,
			workspaceId: projectId,
			mergeAttempts: 0,
		} satisfies TicketWorkflow;
		f.setWorkflow(workflow);
		let recovered = false;
		const resumeRequests: unknown[] = [];
		const view = () => ({
			thread: {
				id: threadId,
				projectId,
				workspaceId: projectId,
				title: "Implementation",
				createdAt,
				status: recovered ? "interrupted" : "uncertain",
			},
			items: recovered ? [{ id: "saved", role: "assistant", text: "Work before the restart" }] : [],
			requests: [],
			truncated: false,
		});
		const recover = () => {
			recovered = true;
			const updated = { ...workflow, state: "failed" } as const;
			f.setWorkflow(updated);
			return updated;
		};
		await page.route(`**/api/agents/${threadId}/updates`, (route) =>
			route.fulfill({ json: { kind: "snapshot", cursor: null, view: view() } }),
		);
		await page.route(`**/api/agents/${threadId}/resume`, (route) => {
			const input = route.request().postDataJSON();
			resumeRequests.push(input);
			if (input.retry) recover();
			return recovered
				? route.fulfill({ json: view() })
				: route.fulfill({ status: 503, json: { error: "workspace-unavailable" } });
		});
		await page.route("**/api/tickets/TASK-1/reconcile", (route) => route.fulfill({ json: recover() }));

		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const ticketDialog = page.getByRole("dialog", { name: "TASK-1" });
		await ticketDialog.getByRole("tab", { name: "Chat" }).click();
		await ticketDialog.getByRole("button", { name: "Attempt 1", exact: true }).click();
		await expect(ticketDialog.getByRole("button", { name: "Retry loading history" })).toBeVisible();
		expect(resumeRequests).toEqual([{}]);
		await ticketDialog.getByRole("button", { name: action, exact: true }).click();
		await expect(ticketDialog.getByText("Work before the restart", { exact: true })).toBeVisible();
		await expect(ticketDialog.getByRole("button", { name: "Retry loading history" })).toHaveCount(0);
		expect(resumeRequests).toEqual([{}, action === "Reconcile execution" ? {} : { retry: true }]);
	});
}

test("ticket actions confirm recovery and refresh Done with Chat unavailable", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page, false, true);
	const ticket = f.tickets().find(({ id }) => id === "TASK-1")!;
	ticket.status = "in-progress";
	const workflow: Partial<TicketWorkflow> = { phase: "implementation", state: "uncertain", workspaceId: projectId };
	f.setWorkflow({ ...workflow, workspaceId: undefined });
	await page.route("**/api/agents/**", (route) =>
		route.fulfill({ status: 503, json: { error: "agent-unavailable" } }),
	);
	const sha = "a".repeat(40);
	const checkpoint = Promise.withResolvers<void>();
	let checkpointCalls = 0;
	await page.route("**/api/tickets/TASK-1/commit-checkpoint", async (route) => {
		checkpointCalls++;
		expect(route.request().postDataJSON()).toEqual({});
		await checkpoint.promise;
		await route.fulfill({ json: { outcome: "committed", sha } });
	});
	let mergeCalls = 0;
	await page.route("**/api/tickets/TASK-1/merge-into-main", (route) => {
		if (++mergeCalls === 1) return route.fulfill({ status: 409, json: { error: "ticket-branch-diverged" } });
		ticket.status = "done";
		const done = { ...workflow, state: "idle", resultSha: sha, cleanupPending: true } as const;
		f.setWorkflow(done);
		return route.fulfill({ json: { sha, workflow: { ...done, ticketId: ticket.id, mergeAttempts: 0 } } });
	});
	await page.goto(`${boardPath}?ticket=TASK-1&tab=utils`);
	const modal = page.getByRole("dialog", { name: "TASK-1" });
	await expect(page).toHaveURL(/tab=(details|chat|history|cost)/);
	const actions = modal.getByRole("button", { name: "Ticket actions" });
	const panel = modal.locator(".ticket-utils");
	const commit = modal.getByRole("button", { name: "Commit checkpoint" });
	const merge = modal.getByRole("button", { name: "Merge branch into main" });
	await expect(actions).toHaveAttribute("aria-expanded", "false");
	await actions.click();
	await expect(commit).toHaveCount(0);
	await expect(merge).toHaveCount(0);
	await expect(modal.getByRole("button", { name: "Archive ticket" })).toBeVisible();
	await expect(modal.getByText("An assigned workspace is required.")).toHaveCount(0);
	f.setWorkflow(workflow);
	await publish("workflow");
	await expect(commit).toBeVisible();
	await page.keyboard.press("Escape");
	await actions.focus();
	await actions.press("Enter");
	await expect(commit).toBeEnabled();
	await expect(commit).toBeFocused();
	await commit.press("ArrowUp");
	await expect(modal.getByRole("button", { name: "Archive ticket" })).toBeFocused();
	await page.keyboard.press("ArrowDown");
	await expect(commit).toBeFocused();
	page.once("dialog", (dialog) => dialog.dismiss());
	await commit.click();
	expect(checkpointCalls).toBe(0);
	await expect(actions).toBeFocused();
	await actions.click();
	page.once("dialog", async (dialog) => {
		expect(dialog.message()).toContain("non-ignored untracked files");
		await dialog.accept();
	});
	await commit.click();
	await expect(panel.getByRole("status")).toHaveText("Committing checkpoint…");
	await expect(actions).toBeDisabled();
	checkpoint.resolve();
	await expect(panel.getByRole("status")).toContainText(sha);
	expect(checkpointCalls).toBe(1);
	page.once("dialog", (dialog) => dialog.dismiss());
	await actions.click();
	await merge.click();
	expect(mergeCalls).toBe(0);
	await expect(actions).toBeFocused();
	page.on("dialog", async (dialog) => {
		expect(dialog.message()).toContain("mark this ticket Done");
		await dialog.accept();
	});
	await actions.click();
	await merge.click();
	await expect(panel.getByRole("alert")).toContainText("has diverged");
	await actions.click();
	await merge.click();
	await expect(panel.getByRole("status")).toContainText(`Merged into main · ${sha}`);
	await actions.click();
	await expect(commit).toHaveCount(0);
	await expect(merge).toHaveCount(0);
	await expect(modal.getByText("Workspace cleanup pending.")).toHaveCount(0);
	await expect(modal.locator(".ticket-status-done")).toHaveText("Done");
	await page.keyboard.press("Escape");
	await modal.getByRole("button", { name: "Close ticket" }).click();
	ticket.completedAt = new Date().toISOString();
	await publish("board");
	await expect(
		page.getByRole("region", { name: "Done" }).getByRole("button", { name: "TASK-1 First task" }),
	).toBeVisible();
});

test("History groups live worktree cleanup under Done and preserves reading position", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	await setup(page, false, true);
	const history = historyFixture("TASK-1", "done");
	let reads = 0;
	await page.route("**/api/tickets/TASK-1/history?*", (route) => {
		reads++;
		const after = Number(new URL(route.request().url()).searchParams.get("after"));
		const phaseOutcomes = projectPhases(history.events);
		return route.fulfill({
			json: { ...history, phaseOutcomes, events: history.events.filter((event) => event.id > after) },
		});
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await modal.getByRole("tab", { name: "History", exact: true }).click();
	const panel = modal.getByRole("tabpanel", { name: "History", exact: true });
	// The recording boundary is gone and settled phases start collapsed.
	await expect(panel.getByText(/History recorded from/u)).toHaveCount(0);
	const phases = panel.locator(".history-phase");
	await expect(phases).toHaveCount(7);
	await expect(panel.locator(".history-events")).toHaveCount(0);
	await expect(phases.filter({ hasText: "Stopped" })).toHaveCount(1);
	await page.screenshot({ path: "../../artifacts/forge-browser/ticket-history-desktop.png" });
	await expect(panel.locator(".history-spinner")).toHaveCount(0);
	// Disclosure controls are keyboard-operable and reveal nested rows.
	const backlog = phases.first().getByRole("button");
	await backlog.focus();
	await backlog.press("Enter");
	await expect(backlog).toHaveAttribute("aria-expanded", "true");
	await expect(panel.getByText("Ticket created")).toBeVisible();
	await backlog.press("Space");
	await expect(backlog).toHaveAttribute("aria-expanded", "false");
	await expect(panel.getByText("Ticket created")).toHaveCount(0);
	// Expanding the stopped visit exposes its failed attempt; the working successor visit stays collapsed.
	await phases.nth(2).getByRole("button").click();
	await expect(phases.nth(2).locator(".history-events li")).toHaveCount(6);
	await expect(phases.nth(2).getByText("Execution failed. Review Chat and retry.")).toBeVisible();
	await phases.nth(5).getByRole("button").click();
	await expect(phases.nth(5)).toContainText("Plan accepted · Revision 2");
	await expect(phases.nth(5)).toContainText("Implementing subtask · Subtask 1");
	await expect(phases.nth(5)).toContainText("Implementing subtask · Subtask 2");
	const done = phases.last();
	await done.getByRole("button").click();
	await expect(done.getByText("No recorded activity.")).toBeVisible();
	await done.getByRole("button").click();
	// Late cleanup appears inside Done and settles there as live updates arrive.
	const last = history.events.at(-1)!;
	const inProgress = history.events.find((event) => event.type === "status" && event.status === "in-progress")!;
	history.events.push({ ...inProgress, id: last.id + 1, type: "cleanup", outcome: "working" });
	await publish("history");
	await expect(phases).toHaveCount(7);
	await expect(done.getByRole("button")).toContainText("Done");
	await expect(done.getByText("Cleanup", { exact: true })).toBeVisible();
	await expect(done.locator(".history-spinner")).toHaveCount(2);
	await page.emulateMedia({ reducedMotion: "reduce" });
	await expect(panel.locator(".history-spinner").first()).toHaveCSS("animation-name", "none");
	await panel.evaluate((element) => {
		element.scrollTop = 180;
	});
	const scroll = await panel.evaluate((element) => element.scrollTop);
	const previousReads = reads;
	await publish("history");
	await expect.poll(() => reads).toBeGreaterThan(previousReads);
	expect(await panel.evaluate((element) => element.scrollTop)).toBe(scroll);
	history.outcomeUpdates.push({ id: last.id + 1, outcome: "completed" });
	history.events.push({
		...inProgress,
		id: last.id + 2,
		type: "worktree-cleaned-up",
		outcome: "completed",
	});
	await publish("history");
	await expect(phases).toHaveCount(7);
	await expect(done.getByRole("button")).toContainText("Done");
	await expect(done.getByRole("button")).toContainText("Completed");
	await expect(done.getByText("Worktree cleaned up", { exact: true })).toBeVisible();
	await expect(panel.locator(".history-spinner")).toHaveCount(0);
	// Issue both clicks before React commits the first selection.
	const historyLength = await page.evaluate(() => window.history.length);
	await modal
		.getByRole("tablist", { name: "Ticket sections" })
		.getByRole("tab")
		.evaluateAll((tabs) => {
			const byLabel = (label: string) =>
				tabs.find((tab) => tab.textContent?.trim() === label) as HTMLButtonElement;
			byLabel("Details").click();
			byLabel("History").click();
		});
	await expect.poll(() => page.evaluate(() => window.history.length)).toBe(historyLength + 2);
	await expect(modal.getByRole("tab", { name: "History", exact: true })).toHaveAttribute("aria-selected", "true");
	await expect(page).toHaveURL(/tab=history$/);
	expect(await panel.evaluate((element) => element.scrollTop)).toBe(scroll);
	await modal.getByRole("button", { name: "Close ticket" }).click();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await expect(modal.getByRole("tab", { name: "History", exact: true })).toHaveAttribute("aria-selected", "true");
	await expect(panel.getByRole("list", { name: "Ticket history", exact: true })).toBeVisible();
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(panel).toBeVisible();
	expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
	await page.screenshot({ path: "../../artifacts/forge-browser/ticket-history-mobile.png" });
});

test("History numbers accepted handoffs and keeps owner reassignments unnumbered", async ({ page }) => {
	await mockLiveUpdates(page);
	await setup(page, false, true);
	const history = historyFixture("TASK-1", "in-progress");
	const last = history.events.at(-1)!;
	const addHandoff = (handoffNumber?: number) => {
		const id = history.events.length + 1;
		history.events.push({ ...last, id, type: "handed-off", outcome: "completed", handoffNumber });
	};
	addHandoff(1);
	addHandoff(2);
	addHandoff(undefined);
	await page.route("**/api/tickets/TASK-1/history?*", (route) => {
		const after = Number(new URL(route.request().url()).searchParams.get("after"));
		return route.fulfill({ json: { ...history, events: history.events.filter((event) => event.id > after) } });
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await modal.getByRole("tab", { name: "History", exact: true }).click();
	const panel = modal.getByRole("tabpanel", { name: "History", exact: true });
	const visit = panel.locator(".history-phase").filter({ hasText: "Handoff 1" });
	await expect(visit.getByText("Handoff 1", { exact: true })).toBeVisible();
	await expect(visit.getByText("Handoff 2", { exact: true })).toBeVisible();
	await expect(visit.getByText("Handed off", { exact: true })).toBeVisible();
});

test("History follows every cursor automatically and shows named agent assignments", async ({ page }) => {
	await mockLiveUpdates(page);
	await setup(page);
	const history = historyFixture("TASK-1");
	await page.route("**/api/tickets/TASK-1/history?*", (route) => {
		const after = Number(new URL(route.request().url()).searchParams.get("after"));
		const events = history.events.filter((event) => event.id > after);
		return route.fulfill({
			json: { ...history, events: events.slice(0, 3), ...(events.length > 3 && { nextCursor: events[2]!.id }) },
		});
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await modal.getByRole("tab", { name: "History", exact: true }).click();
	const panel = modal.getByRole("tabpanel", { name: "History", exact: true });
	await expect(panel.locator(".history-phase")).toHaveCount(6);
	await expect(panel.getByRole("button", { name: "Load more history" })).toHaveCount(0);
	const backlog = panel.locator(".history-phase").first().getByRole("button");
	await backlog.click();
	const assignments = panel.getByText("Agent assigned", { exact: true });
	await expect(assignments).toHaveCount(2);
	await expect(panel.getByText("Planner: Atlas")).toBeVisible();
	await expect(panel.getByText("Implementer: Mercury")).toBeVisible();
});

test("History exposes loading, retryable errors, empty data and cursor pages", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	await setup(page);
	let fail = true;
	let release: () => void = () => {};
	const hold = new Promise<void>((resolve) => {
		release = resolve;
	});
	const history = historyFixture("TASK-1");
	let empty = true;
	await page.route("**/api/tickets/TASK-1/history?*", async (route) => {
		await hold;
		if (fail) return route.fulfill({ status: 503, json: { error: "ticket-unavailable" } });
		const after = Number(new URL(route.request().url()).searchParams.get("after"));
		const events = empty ? [] : history.events.filter((event) => event.id > after);
		return route.fulfill({
			json: { ...history, events: events.slice(0, 10), ...(events.length > 10 && { nextCursor: events[9]!.id }) },
		});
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await page.getByRole("tab", { name: "History", exact: true }).click();
	const panel = page.getByRole("tabpanel", { name: "History", exact: true });
	await expect(panel.locator(".skeleton-panel").first()).toBeVisible();
	release();
	await expect(page.getByRole("alert")).toContainText("History is unavailable");
	fail = false;
	await panel.getByRole("button", { name: "Retry", exact: true }).click();
	await expect(panel.getByText("No history recorded.")).toBeVisible();
	empty = false;
	await publish("history");
	const phases = panel.locator(".history-phase");
	await expect(phases).toHaveCount(6);
	const inProgress = phases.nth(2);
	await inProgress.getByRole("button").click();
	await expect(inProgress.locator(".history-events li")).toHaveCount(6);
	await expect(phases.filter({ hasText: "In progress" })).toHaveCount(2);
	await expect(panel.getByRole("button", { name: "Load more history" })).toHaveCount(0);
});

for (const threshold of [64000, undefined, 128000, 256000]) {
	test(`ticket chat context gauge uses threshold ${threshold ?? "absent"}`, async ({ page }) => {
		const fixture = await setup(page, false, true);
		fixture.setContext({ used: 32000, max: 128000 }, threshold);
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const modal = page.getByRole("dialog", { name: "TASK-1" });
		await modal.getByRole("button", { name: "Attempt 1", exact: true }).click();
		const ring = modal.getByRole("button", { name: "Context window" });
		await expect(ring).toBeVisible();
		await ring.focus();
		const limit = threshold === 64000 ? "64,000" : "128,000";
		const percent = threshold === 64000 ? 50 : 25;
		await expect(modal.getByRole("tooltip")).toContainText(`32,000 of ${limit} tokens`);
		await expect(modal.getByRole("tooltip")).toContainText(`${percent}% used`);
		await expect(ring.locator("circle").nth(1)).toHaveAttribute("stroke-dasharray", `${percent} 100`);
		if (threshold !== undefined)
			await expect(modal.getByRole("tooltip")).toContainText(
				`Configured compaction threshold · ${threshold.toLocaleString("en-AU")} tokens`,
			);
	});
}

test("ticket chat context gauge refreshes after compaction", async ({ page }) => {
	const fixture = await setup(page, false, true, true);
	fixture.setContext({ used: 80000, max: 128000 }, 64000);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1" });
	await modal.getByRole("button", { name: "Attempt 1", exact: true }).click();
	const ring = modal.getByRole("button", { name: "Context window" });
	await ring.focus();
	await expect(modal.getByRole("tooltip")).toContainText("125% used");
	await expect(modal.getByRole("tooltip")).toContainText("80,000 of 64,000 tokens");
	await expect(ring.locator("circle").nth(1)).toHaveAttribute("stroke-dasharray", "100 100");
	fixture.setContext({ used: 16000, max: 128000 }, 64000);
	await modal.getByRole("tab", { name: "Cost" }).click();
	await expect(modal.getByRole("tabpanel", { name: "Cost" })).toBeVisible();
	await modal.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect(ring).toBeVisible();
	await ring.focus();
	await expect(modal.getByRole("tooltip")).toContainText("16,000 of 64,000 tokens");
	await expect(modal.getByRole("tooltip")).toContainText("25% used");
	await expect(ring.locator("circle").nth(1)).toHaveAttribute("stroke-dasharray", "25 100");
});

test("ticket chat context gauge requires a sample", async ({ page }) => {
	const fixture = await setup(page, false, true);
	fixture.setContext(undefined, 64000);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await page.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await expect(page.getByRole("button", { name: "Context window" })).toHaveCount(0);
});

const tooltipRows = async (tooltip: Locator): Promise<Record<string, string>> =>
	Object.fromEntries(
		(await tooltip
			.locator("dt")
			.evaluateAll((terms) =>
				terms.map((term) => [term.textContent ?? "", term.nextElementSibling?.textContent ?? ""]),
			)) as [string, string][],
	);

for (const implementation of [false, true]) {
	test(`ticket ${implementation ? "implementation" : "planning and plan review"} retains model-request inference speed`, async ({
		page,
	}) => {
		await setup(page, false, true, implementation, false, true);
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const modal = page.getByRole("dialog", { name: "TASK-1" });
		await modal.getByRole("button", { name: "Attempt 1", exact: true }).click();
		const stat = modal.getByRole("button", { name: "Inference speed: 20.0 tokens/s", exact: true });
		await expect(stat).toBeVisible();
		await stat.hover();
		expect(await tooltipRows(modal.getByRole("tooltip"))).toEqual({
			"Provider:": "Unavailable",
			"Model:": "Unavailable",
			"Context:": "32k tokens",
			"Input:": "201k (10.0% cached)",
			"Output:": "100",
			"Model-request time:": "5.00s",
			"Time to first token:": "1.00s",
			"Generation speed:": "25.0 tokens/s",
			"Effective rate:": "20.0 tokens/s",
		});
	});
}

test("unassigned ticket chat performance tooltip omits the agent row", async ({ page }) => {
	await setup(page, false, true, false, false, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1" });
	await modal.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await modal.getByRole("button", { name: "Inference speed: 20.0 tokens/s", exact: true }).hover();
	const rows = await tooltipRows(modal.getByRole("tooltip"));
	expect(rows).not.toHaveProperty("Agent:");
	expect(rows).not.toHaveProperty("Thinking:");
});

test("assigned ticket chat performance tooltip shows the agent and identity rows", async ({ page }) => {
	const fixture = await setup(page, false, true, false, false, true);
	fixture.setAssignee({ name: "Maxine", avatarColour: "Coral", avatarSymbol: "Star" });
	fixture.setThread({ providerName: "OpenAI", model: "gpt-5", reasoningEffort: "high" });
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1" });
	await modal.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await modal.getByRole("button", { name: "Inference speed: 20.0 tokens/s", exact: true }).hover();
	expect(await tooltipRows(modal.getByRole("tooltip"))).toMatchObject({
		"Agent:": "Maxine",
		"Provider:": "OpenAI",
		"Model:": "gpt-5",
		"Thinking:": "high",
	});
});

test("prefilling ticket chat counts model-request time from the turn start", async ({ page }) => {
	await page.clock.install();
	await page.clock.pauseAt(new Date(Date.now() + 1_000));
	const fixture = await setup(page, false, true, false, false, false);
	await expect(page).toHaveURL(boardPath);
	fixture.setThread({ status: "waiting", turnStartedAt: await page.evaluate(() => Date.now()) });
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1" });
	await modal.getByRole("button", { name: "Attempt 1", exact: true }).click();
	const stat = modal.getByRole("button", { name: "Inference speed: Prefilling...", exact: true });
	await expect(stat).toBeVisible();
	await stat.hover();
	await expect(modal.getByRole("tooltip")).toContainText("Model-request time:");
	await page.clock.fastForward(5_000);
	expect((await tooltipRows(modal.getByRole("tooltip")))["Model-request time:"]).toBe("5.00s");
	await page.clock.fastForward(494_400);
	expect((await tooltipRows(modal.getByRole("tooltip")))["Model-request time:"]).toBe("8m 19.40s");
});

test("ticket Cost shows this ticket's estimates and token counts", async ({ page }) => {
	await setup(page, false, true);
	const totals = costFixture(
		{ input: 1_200_000, cached: 299_800, output: 24_680, turns: 2 },
		0.0625,
		0.123456,
		0.015 / 1.44,
	);
	totals.incomplete.api = 1;
	totals.incomplete.tokens = 1;
	totals.localCurrencies.push({ currency: "USD", effective: 0.01, incomplete: 0 });
	const openai = {
		input: 800_000,
		cached: 200_000,
		output: 16_000,
		turns: 1,
		incomplete: 0,
		incompleteTokens: 0,
		details: {
			pricedTurns: 1,
			noPrice: 0,
			noFx: 0,
			backfilled: 0,
			approximate: 0,
			completedTurns: 1,
			failedTurns: 0,
			interruptedTurns: 0,
			unknownOutcome: 0,
			durationMs: 9300,
			timedTurns: 1,
			partialTurns: 0,
			benchmarkModels: [],
		},
	};
	totals.providerTotals = {
		openai,
		ollama: {
			input: 400_000,
			cached: 99_800,
			output: 8680,
			turns: 1,
			incomplete: 0,
			incompleteTokens: 0,
			incompleteWeekly: 0,
		},
	};
	const phases = phaseFixtures(totals);
	phases[0]!.providerTotals = totals.providerTotals;
	let releaseCost = () => {};
	const pending = new Promise<void>((resolve) => {
		releaseCost = resolve;
	});
	await page.route("**/api/tickets/TASK-1/cost", async (route) => {
		await pending;
		await route.fulfill({
			json: {
				since: createdAt,
				totals,
				phases,
				ticket: {
					...totals,
					id: "TASK-1",
					title: "First task",
				},
			},
		});
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1" });
	await expect(modal.getByRole("tab", { name: "Cost" })).toBeVisible();
	await modal.getByRole("tab", { name: "Cost" }).click();
	const cost = modal.getByRole("tabpanel", { name: "Cost" });
	await expect(cost.locator(".skeleton-panel").first()).toBeVisible();
	releaseCost();
	await expect(cost.getByRole("definition").filter({ hasText: "1.2m" })).toHaveText("1.2m (25% cached)");
	await expect(cost.getByText("Cached input tokens", { exact: true })).toHaveCount(0);
	await expect(cost.getByText("Turns", { exact: true })).toHaveCount(0);
	await expect(cost.getByText(/^Range .*Recorded since/)).toHaveCount(0);
	await expect(cost.getByText(/Quota attribution and effective costs are estimates/)).toHaveCount(0);
	const openaiCosts = cost.getByRole("region", { name: "OpenAI", exact: true });
	const ollamaCosts = cost.getByRole("region", { name: "Ollama", exact: true });
	await expect(openaiCosts.getByText("Estimated API cost", { exact: true })).toBeVisible();
	await expect(openaiCosts.getByText("800k (25% cached)", { exact: true })).toBeVisible();
	await expect(ollamaCosts.getByText("OpenAI API equivalent (estimate)")).toBeVisible();
	await expect(ollamaCosts.getByText("400k (25% cached)", { exact: true })).toBeVisible();
	await expect(cost.getByText(/recorded across|completed ·/)).toHaveCount(0);
	await expect(
		cost.getByRole("definition").filter({ hasText: "AUD $0.02" }).getByText("USD $0.01", { exact: true }),
	).toBeVisible();
	for (const value of [
		"1.22m",
		"24.7k",
		"AUD $0.02",
		"AUD $0.09",
		"Partial token counts: 1 turns missing usage.",
		"0.123%",
	])
		await expect(cost.getByText(value, { exact: true })).toBeVisible();
	await expect(cost.getByRole("row", { name: /^planning/ }).getByRole("cell", { name: "612k / 1" })).toBeVisible();
	await expect(cost.getByRole("row", { name: /^planning/ }).getByText(/cached|turns/)).toHaveCount(0);
	await expect(cost.getByText("A$1.99")).toHaveCount(0);
});

test("Ticket Chat shows context recovery guidance and accepts retry", async ({ page }) => {
	const fixture = await setup(page, false, true);
	fixture.setAgentStatus(undefined, true);
	fixture.setWorkflow({
		phase: "implementation",
		state: "failed",
		implementerId: "123e4567-e89b-42d3-a456-426614174010",
		contextFailure: "checkpoint",
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const panel = page.getByRole("dialog");
	await panel.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect(panel.getByRole("alert")).toContainText("worktree checkpoint could not be verified");
	await panel.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await panel.getByLabel("Message", { exact: true }).fill("Please continue");
	await panel.getByRole("button", { name: "Send message", exact: true }).click();
	await expect.poll(fixture.messages).toBe(1);
});

test("Ticket Chat shows completion failure and hides the stale merge action", async ({ page }) => {
	const fixture = await setup(page, false, true);
	fixture.setAgentStatus(undefined, true);
	fixture.setWorkflow({
		phase: "rebase",
		state: "failed",
		implementerId: "123e4567-e89b-42d3-a456-426614174010",
		resultSha: "a".repeat(40),
		mergeRetryEligible: true,
		completionFailure: "invalid-report",
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const panel = page.getByRole("dialog");
	await panel.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect(panel.getByRole("alert")).toContainText("did not provide a valid completion report");
	await expect(panel.getByRole("button", { name: /merge/i })).toHaveCount(0);
});

for (const captured of [
	{ name: "a configured limit of 4", limit: 4 },
	{ name: "the default limit of 3", limit: 3 },
	{ name: "a limit of 1", limit: 1 },
	{ name: "a legacy failure without a captured limit", limit: undefined },
] as const) {
	test(`Ticket Chat shows the handoff-loop completion failure and resumes via guidance: ${captured.name}`, async ({
		page,
	}) => {
		const { limit } = captured;
		const fixture = await setup(page, false, true);
		fixture.setAgentStatus(undefined, true);
		fixture.setWorkflow({
			phase: "implementation",
			state: "failed",
			implementerId: "123e4567-e89b-42d3-a456-426614174010",
			completionFailure: "handoff-loop",
			handoffFailureLimit: limit,
		});
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const panel = page.getByRole("dialog");
		await panel.getByRole("tab", { name: "Chat", exact: true }).click();
		await panel.getByRole("button", { name: "Attempt 1", exact: true }).click();
		const sentence =
			limit === undefined
				? "Progression stopped after reaching the configured handoff limit."
				: `Progression stopped after reaching the configured limit of ${limit} consecutive handoff${limit === 1 ? "" : "s"}.`;
		await expect(panel.getByRole("alert")).toContainText(sentence);
		await panel.getByLabel("Message", { exact: true }).fill("Please continue");
		await panel.getByRole("button", { name: "Send message", exact: true }).click();
		await expect.poll(fixture.messages).toBe(1);
	});
}

/** The public quota summary shared by the notification and Chat surfaces; one formatter owns the copy. */
const quotaWaitFixture = (threadId: string) => ({
	windows: [{ window: "five-hour" as const, resetsAt: "2026-12-25T01:00:00.000Z" }, {}],
	threadId,
	turnId: "turn-quota",
});
const expectedQuotaText = `OpenAI usage limit reached. 5-hour limit resets at ${new Date("2026-12-25T01:00:00.000Z").toLocaleString()} (2026-12-25T01:00:00.000Z); usage limit window (identity unavailable) reset time unavailable. The ticket is pending until Codex reports quota is available again.`;

test("quota wait keeps the ticket Pending and replaces the generic failure toast with the quota notice", async ({
	page,
}) => {
	const fixture = await setup(page, false, true);
	fixture.setAgentStatus(undefined, true);
	const threadId = "123e4567-e89b-42d3-a456-426614174010";
	const structured = {
		goals: "Goals",
		scope: "Scope",
		decisions: "Decisions",
		acceptanceCriteria: "Criteria",
		tests: "Tests",
		subtasks: [
			{
				number: 1,
				title: "First",
				files: "a.ts",
				dependencies: "None",
				expectedChanges: "Change",
				exclusions: "None",
				completionCriteria: "Works",
			},
			{
				number: 2,
				title: "Second",
				files: "b.ts",
				dependencies: "1",
				expectedChanges: "Change",
				exclusions: "None",
				completionCriteria: "Works",
			},
		],
	};
	fixture.setWorkflow({
		ticketId: "TASK-1",
		phase: "implementation",
		state: "quota-wait",
		implementerId: threadId,
		approvedRevision: 1,
		completedSubtaskCount: 1,
		plan: { revision: 1, text: "Plan", structured },
		quotaWait: quotaWaitFixture(threadId),
	});
	fixture.setThread({ status: "failed" });
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const panel = page.getByRole("dialog");
	await expect(panel.getByRole("img", { name: "Pending", exact: true }).first()).toBeVisible();
	await panel.getByRole("tab", { name: "Details", exact: true }).click();
	await expect(
		panel.getByRole("row").filter({ hasText: "Second" }).getByRole("img", { name: "Pending", exact: true }),
	).toBeVisible();
	await panel.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect(panel.getByRole("alert").filter({ hasText: "OpenAI usage limit reached." })).toHaveText(
		expectedQuotaText,
	);
	await expect(page.locator(".forge-toast-viewport").getByText("Codex could not complete this turn.")).toHaveCount(0);
	// Control: an ordinary failed turn still raises the generic toast.
	await panel.getByRole("button", { name: "Close ticket" }).click();
	fixture.setWorkflow({
		ticketId: "TASK-1",
		phase: "implementation",
		state: "failed",
		implementerId: threadId,
		mergeAttempts: 0,
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const failedPanel = page.getByRole("dialog");
	await failedPanel.getByRole("tab", { name: "Chat", exact: true }).click();
	await failedPanel.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await expect(page.locator(".forge-toast-viewport").getByText("Codex could not complete this turn.")).toBeVisible();
});

test("quota notifications show quota details with a guarded reassignment or a view ticket fallback", async ({
	page,
}) => {
	const state = await setupNotifications(page, []);
	const agentId = "123e4567-e89b-42d3-a456-426614174020";
	const threadId = "123e4567-e89b-42d3-a456-426614174010";
	const quotaWait = quotaWaitFixture(threadId);
	const quota = (id: string, candidate?: { agentId: string; name: string }): TicketNotification => {
		const base = notificationFixture(id);
		return {
			...base,
			request: undefined,
			kind: "quota",
			workflow: {
				...base.workflow,
				state: "quota-wait",
				phase: "implementation",
				implementerId: base.agentId,
				quotaWait,
			},
			quotaReassignment: candidate,
		};
	};
	const posts: Record<string, unknown>[] = [];
	let stale = false;
	await page.route("**/api/tickets/TASK-1/reassign-quota", async (route) => {
		posts.push(route.request().postDataJSON() as Record<string, unknown>);
		if (stale) return route.fulfill({ status: 409, json: { error: "ticket-conflict" } });
		state.items = [];
		return route.fulfill({
			json: { ticketId: "TASK-1", phase: "implementation", state: "queued", mergeAttempts: 0 },
		});
	});
	state.items = [quota("quota-candidate", { agentId, name: "local" })];
	await state.publish("board");
	await page.getByRole("link", { name: "Notifications (1)", exact: true }).click();
	const card = page.locator('[data-notification="quota-candidate"]');
	await expect(card.getByText("OpenAI usage limit reached.")).toBeVisible();
	await expect(card).toContainText(expectedQuotaText);
	await expect(card.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
	stale = true;
	await card.getByRole("button", { name: "Reassign to local" }).click();
	await expect(card.getByRole("alert")).toBeVisible();
	stale = false;
	await card.getByRole("button", { name: "Reassign to local" }).click();
	await expect(card).toHaveCount(0);
	expect(posts).toHaveLength(2);
	expect(posts[0]).toEqual({ agentId, expectedThreadId: threadId, expectedTurnId: "turn-quota" });
	expect(posts[1]).toEqual(posts[0]);
	await expect(page.getByRole("heading", { name: "No pending notifications" })).toBeVisible();
	// Without a qualified candidate the owner gets View ticket, which opens that ticket's Chat.
	state.fixture.setWorkflow({
		ticketId: "TASK-1",
		phase: "implementation",
		state: "quota-wait",
		implementerId: threadId,
		quotaWait,
	});
	state.items = [quota("quota-nocandidate")];
	await state.publish("board");
	const fallback = page.locator('[data-notification="quota-nocandidate"]');
	await expect(fallback.getByRole("button", { name: "View ticket" })).toBeVisible();
	await expect(fallback.getByRole("button", { name: /reassign/i })).toHaveCount(0);
	await expect(fallback.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
	await fallback.getByRole("button", { name: "View ticket" }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByRole("alert").filter({ hasText: "OpenAI usage limit reached." })).toHaveText(
		expectedQuotaText,
	);
});

for (const size of [
	{ width: 1280, height: 900 },
	{ width: 820, height: 820 },
	{ width: 390, height: 844 },
]) {
	test(`ticket chat is separate from scope and fits the keyboard viewport at ${size.width}px`, async ({ page }) => {
		await page.setViewportSize(size);
		const fixture = await setup(page, false, true);
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const panel = page.getByRole("dialog");
		await panel.getByRole("tab", { name: "Chat", exact: true }).click();
		await panel.getByRole("button", { name: "Attempt 1", exact: true }).click();
		const message = panel.getByLabel("Message", { exact: true });
		await expect(message).toBeVisible();
		const visibleLines = await message.evaluate((element) => {
			const { height, lineHeight } = getComputedStyle(element);
			return Number.parseFloat(height) / Number.parseFloat(lineHeight);
		});
		expect(visibleLines).toBeCloseTo(1);
		if (size.width === 390) {
			const timeline = await panel.locator(".agent-messages").boundingBox();
			const composerTop = (await panel.locator(".agent-composer").boundingBox())!.y;
			const panelTop = (await panel.boundingBox())!.y;
			expect(timeline!.height / (composerTop - panelTop)).toBeGreaterThanOrEqual(0.6);
		}
		await expect(
			panel.getByText("Planning message 0: implement search with tests.", { exact: true }),
		).toBeAttached();
		await panel.getByLabel("Message", { exact: true }).fill("Include filtering");
		await panel.getByRole("button", { name: "Send message", exact: true }).click();
		await expect.poll(fixture.messages).toBe(1);
		await panel.getByRole("tab", { name: "Details", exact: true }).click();
		await expect(panel.getByRole("group", { name: "Description" })).toHaveText("DescriptionScope");
		await panel.getByRole("tab", { name: "Chat", exact: true }).click();
		await page.evaluate(() => {
			Object.defineProperty(window.visualViewport!, "height", { configurable: true, value: 440 });
			window.visualViewport!.dispatchEvent(new Event("resize"));
		});
		await expect
			.poll(async () => (await panel.boundingBox())!.y + (await panel.boundingBox())!.height)
			.toBeLessThanOrEqual(441);
		const composer = panel.getByRole("button", { name: "Send message", exact: true });
		expect((await composer.boundingBox())!.y + (await composer.boundingBox())!.height).toBeLessThanOrEqual(440);
		const bounds = (await panel.boundingBox())!;
		if (size.width >= 1024) expect(bounds.x).toBeGreaterThan(0);
		else expect(bounds.width).toBe(size.width);
		expect(await page.evaluate(() => scrollY === 0 && document.documentElement.scrollHeight <= innerHeight)).toBe(
			true,
		);
		await page.screenshot({ path: `../../artifacts/forge-browser/ticket-chat-${size.width}.png` });
	});
}

test("ticket message drafts survive closing and reopening", async ({ page }) => {
	await setup(page, false, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await page.getByRole("tab", { name: "Chat", exact: true }).click();
	await page.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await page.getByLabel("Message", { exact: true }).fill("Keep this feedback");
	await page.getByRole("button", { name: "Close ticket", exact: true }).click();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await page.getByRole("tab", { name: "Chat", exact: true }).click();
	await page.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await expect(page.getByLabel("Message", { exact: true })).toHaveValue("Keep this feedback");
});

test("combined chat has one set of live execution controls", async ({ page }) => {
	await setup(page, false, true, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const chat = page.getByRole("tabpanel", { name: "Chat", exact: true });
	await chat.getByRole("button", { name: "Attempt 1", exact: true }).click();
	const interrupt = chat.getByRole("button", { name: "Interrupt", exact: true });
	await expect(interrupt).toBeEnabled();
	await expect(chat.locator(".agent-composer").getByRole("button", { name: "Interrupt", exact: true })).toBeVisible();
	for (const text of ["Applies to next turn", "waiting", "Some history or output was omitted."])
		await expect(chat.getByText(text, { exact: true })).toHaveCount(0);
	await expect(page.getByRole("tab", { name: "Planning history", exact: true })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Allow once", exact: true })).toHaveCount(1);
	await expect(page.getByLabel("Message", { exact: true })).toHaveCount(1);
	await chat.getByLabel("Message", { exact: true }).fill("  \n ");
	const request = page.waitForRequest(
		(request) => request.url().endsWith("/interrupt") && request.method() === "POST",
	);
	await interrupt.click();
	expect((await request).postDataJSON()).toEqual({});
});

test("ticket thread navigation isolates history, preserves drafts and follows selected execution", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	await setup(page, false, true);
	const planner = "123e4567-e89b-42d3-a456-426614174010";
	const implementer = "123e4567-e89b-42d3-a456-426614174011";
	const previous = "123e4567-e89b-42d3-a456-426614174012";
	const reviewer = "123e4567-e89b-42d3-a456-426614174013";
	const priorPlanner = "123e4567-e89b-42d3-a456-426614174014";
	let phase = "planning";
	let state = "idle";
	let revision = 1;
	let started = false;
	let done = false;
	let uncertain = false;
	let resumes = 0;
	let reject = false;
	let rejectEarlier = true;
	let reviewText = "Review started";
	const previousRequests: string[] = [];
	let releaseFeedback: (() => void) | undefined;
	const feedbackHeld = new Promise<void>((resolve) => {
		releaseFeedback = resolve;
	});
	const submissions: unknown[] = [];
	const plans = [{ id: "plan-1", role: "assistant", kind: "plan", text: "# Initial plan\n\nAdd **search**." }];
	const structured = {
		title: "Revised plan",
		goals: "Search goals",
		scope: "Search scope",
		decisions: "Search decisions",
		acceptanceCriteria: "Search criteria",
		tests: "Search tests",
		subtasks: [
			{
				number: 1,
				title: "Search",
				files: "search.ts",
				dependencies: "None",
				expectedChanges: "Add search",
				exclusions: "No delete",
				completionCriteria: "Search works",
			},
			{
				number: 2,
				title: "Filter",
				files: "filter.ts",
				dependencies: "1",
				expectedChanges: "Add filter",
				exclusions: "No sorting",
				completionCriteria: "Filter works",
			},
		],
	};
	const activity: { id: string; role: string; text: string }[] = [];
	const workflow = () => ({
		ticketId: "TASK-1",
		plannerId: planner,
		...(started ? { implementerId: implementer, previousImplementerIds: [previous] } : {}),
		...(phase === "code-review" ? { reviewerId: reviewer } : {}),
		phase,
		state,
		mergeAttempts: 0,
		plan: {
			revision,
			sourceThreadId: planner,
			text: plans[revision - 1]!.text,
			...(revision === 2 ? { structured } : {}),
		},
		...(phase !== "planning" ? { approvedRevision: revision } : {}),
	});
	await page.route("**/api/tickets/TASK-1/chat-threads?preview=true", (route) => {
		const subtask = { revision: 2, number: 1, title: "Search" };
		return route.fulfill({
			json: [
				{ id: priorPlanner, phase: "planning", createdAt: "2024-01-01T00:00:00Z", status: "completed" },
				{ id: planner, phase: "planning", createdAt },
				...(started
					? [
							{ id: previous, phase: "implementation", createdAt, subtask, status: "failed" },
							{
								id: implementer,
								phase: "implementation",
								createdAt: "2026-11-04T00:00:00.000Z",
								subtask,
								predecessorId: previous,
								status: done ? "completed" : "running",
								model: "test-model",
								providerName: "Test provider",
								preview: [
									{ role: "user", text: "Add filtering" },
									{ role: "assistant", text: "Implementing filtering" },
								],
							},
						]
					: []),
				...(phase === "code-review" ? [{ id: reviewer, phase: "code-review", createdAt }] : []),
			],
		});
	});
	await page.route("**/api/tickets/TASK-1/{workflow,messages,approve}", async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.endsWith("/approve")) {
			expect(route.request().postDataJSON()).toEqual({ revision: 2 });
			phase = "implementation";
			state = "queued";
		}
		if (path.endsWith("/messages")) {
			const input = route.request().postDataJSON();
			submissions.push(input);
			if (reject) return route.fulfill({ status: 409, json: { error: "ticket-conflict" } });
			if (phase === "planning") {
				await feedbackHeld;
				state = "queued";
			} else activity.push({ id: `steer-${submissions.length}`, role: "user", text: input.text });
		}
		return route.fulfill({ json: workflow() });
	});
	await page.route("**/api/agents/**", async (route) => {
		const path = new URL(route.request().url()).pathname;
		if (path.includes(previous)) {
			previousRequests.push(path);
			if (path.endsWith("/resume")) {
				if (rejectEarlier) return route.fulfill({ status: 503, json: {} });
			}
		}
		if (path.endsWith("/events"))
			return route.fulfill({ contentType: "text/event-stream", body: "data: changed\n\n" });
		if (path.includes(reviewer) || path.includes(priorPlanner)) {
			const isReview = path.includes(reviewer);
			const view = {
				thread: {
					id: isReview ? reviewer : priorPlanner,
					projectId,
					workspaceId: planner,
					title: "Ticket",
					createdAt,
					status: isReview && !done ? "running" : "completed",
				},
				items: [{ id: "note", role: "assistant", text: isReview ? reviewText : "Old planning transcript" }],
				requests: [],
				truncated: false,
			};
			return route.fulfill({ json: path.endsWith("/updates") ? { kind: "snapshot", cursor: null, view } : view });
		}
		const planning = path.includes(planner);
		const historical = planning || path.includes(previous);
		if (!historical && path.endsWith("/resume")) {
			uncertain = false;
			resumes++;
		}
		const body = {
			thread: {
				id: planning ? planner : historical ? previous : implementer,
				projectId,
				workspaceId: planner,
				title: "Ticket",
				createdAt,
				status: historical
					? planning && phase === "planning" && state === "running"
						? "running"
						: "completed"
					: uncertain
						? "uncertain"
						: done
							? "completed"
							: "running",
				turnId: historical ? "plan-turn" : "implementation-turn",
			},
			items: planning
				? [
						...Array.from({ length: 25 }, (_, i) => ({
							id: `old-${i}`,
							role: "assistant",
							text: `Retained planning message ${i}`,
						})),
						...(revision === 2 && phase === "planning" ? plans.slice(0, 1) : plans),
					]
				: historical
					? [
							{ id: "previous", role: "assistant", text: "Previous implementation transcript" },
							{
								id: "previous-json",
								role: "assistant",
								text: '{"result":{"count":2}}',
								finalAnswer: true,
							},
						]
					: activity,
			// A stale request in an older transcript stays observational.
			requests:
				historical && phase !== "planning"
					? [{ id: "historical-request", kind: "command", description: "Old approval", questions: [] }]
					: [],
			truncated: historical,
		};
		// The chat reads its transcript from the updates endpoint, which serves a snapshot envelope.
		return route.fulfill({
			json: path.endsWith("/updates") ? { kind: "snapshot", cursor: null, view: body } : body,
		});
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const modal = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const message = modal.getByLabel("Message", { exact: true });
	const send = modal.getByRole("button", { name: "Send message", exact: true });
	const interrupt = modal.getByRole("button", { name: "Interrupt", exact: true });
	await expect(modal.getByRole("tab")).toHaveCount(5);
	await expect(modal.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
	const chat = modal.getByRole("tabpanel", { name: "Chat" });
	const back = chat.getByRole("button", { name: "Back to threads" });
	const planningRows = chat.getByRole("button", { name: /^Attempt/ });
	await expect(chat.getByRole("heading")).toHaveText(["Planner"]);
	await planningRows.first().press("Enter");
	await expect(back).toBeFocused();
	await expect(chat.getByText("Old planning transcript")).toBeVisible();
	await expect(chat.getByRole("button", { name: "Approve plan" })).toHaveCount(0);
	await expect(message).toHaveCount(0);
	await back.press("Enter");
	await expect(planningRows.first()).toBeFocused();
	await planningRows.nth(1).press("Enter");
	await expect(modal.getByRole("heading", { name: "Initial plan" })).toBeVisible();
	await message.fill("Include filtering");
	await message.press("Enter");
	await expect.poll(() => submissions.length).toBe(1);
	await expect(modal.getByRole("button", { name: "Approve plan" })).toHaveCount(0);
	await modal.getByRole("tab", { name: "Details", exact: true }).click();
	await expect(modal.getByRole("button", { name: "Approve plan" })).toHaveCount(0);
	await modal.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect(message).toBeVisible();
	releaseFeedback!();
	await expect.poll(() => state).toBe("queued");
	state = "running";
	await publish("workflow");
	await expect(interrupt).toBeEnabled();
	await expect(modal.getByText("Messages unavailable while running.", { exact: true })).toHaveCount(0);
	plans.push({ id: "plan-2", role: "assistant", kind: "plan", text: "# Streaming revision\n\nAdd **filtering**." });
	await expect(modal.getByRole("heading", { name: "Streaming revision" })).toBeAttached();
	await expect(modal.getByRole("button", { name: "Approve plan" })).toHaveCount(0);
	revision = 2;
	plans[1]!.text = "# Revised plan\n\nAdd **filtering**.";
	state = "idle";
	await publish("workflow");
	await expect(modal.getByRole("button", { name: "Approve plan" })).toBeVisible();
	await expect(modal.locator(".agent-message").getByText("Filter works", { exact: false })).toBeVisible();
	await expect(modal.getByRole("heading", { name: "Initial plan" })).toBeAttached();
	await message.fill("Retain this draft across approval");
	const history = modal.getByLabel("Conversation history", { exact: true });
	await history.evaluate((element) => {
		element.scrollTop = 80;
	});
	await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(80);
	const latest = modal.getByRole("button", { name: "Scroll to latest", exact: true });
	await expect(latest).toBeVisible();
	await expect(latest).not.toHaveClass(/agent-scroll-unseen/);
	await page.waitForTimeout(1200);
	await expect(latest).not.toHaveClass(/agent-scroll-unseen/);
	expect(await history.evaluate((element) => element.scrollTop)).toBe(80);
	await modal.getByRole("tab", { name: "Details", exact: true }).click();
	await modal.getByRole("group", { name: "Plan", exact: true }).getByRole("button", { name: "Show more" }).click();
	await expect(modal.locator(".ticket-plan-markdown").getByText("Filter works", { exact: false })).toBeVisible();
	await modal.getByRole("tab", { name: "Chat", exact: true }).click();
	await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(80);
	await modal.getByRole("button", { name: "Approve plan" }).click();
	await expect(modal.getByRole("separator", { name: "Plan approved · Implementation" })).toHaveCount(1);
	await expect(modal.getByText("Implementation: queued", { exact: true })).toBeVisible();
	await expect(message).toHaveCount(0);
	started = true;
	state = "running";
	activity.push({ id: "working", role: "assistant", text: "Implementing filtering" });
	for (let i = 0; i < 25; i++) activity.push({ id: `current-${i}`, role: "assistant", text: `Current message ${i}` });
	await publish("workflow");
	await expect(chat.getByRole("heading", { name: "Revised plan" })).toBeAttached();
	await expect(chat.getByText("Implementing filtering", { exact: true })).toHaveCount(0);
	expect(previousRequests).toEqual([]);

	await back.click();
	await expect(chat.getByRole("heading")).toHaveText(["Planner", "Implementer", "Subtask 1 · Search"]);
	const previousRow = chat.locator(`[data-thread-id="${previous}"]`);
	const handoff = chat.getByRole("button", { name: "Attempt 2 · Handoff" });
	await expect(handoff.locator("..")).toHaveClass("ticket-thread-handoff");
	await expect(handoff.getByText("In progress", { exact: true })).toBeVisible();
	await expect(handoff.locator(".loading-spinner")).toBeVisible();
	await expect(handoff.getByText("Test provider · test-model")).toBeVisible();
	await expect(handoff.locator("time")).toHaveAttribute("datetime", "2026-11-04T00:00:00.000Z");
	await expect(handoff.locator(".ticket-thread-preview-line")).toHaveText([
		"PromptAdd filtering",
		"ImplementerImplementing filtering",
	]);
	await expect(previousRow.getByText("Failed", { exact: true })).toBeVisible();
	await expect(
		chat.locator(`[data-thread-id="${priorPlanner}"]`).getByText("Completed", { exact: true }),
	).toBeVisible();
	expect(previousRequests).toEqual([]);
	await previousRow.press("Enter");
	await expect(back).toBeFocused();
	await expect(chat.getByText("Conversation history is unavailable.")).toBeVisible();
	rejectEarlier = false;
	await chat.getByRole("button", { name: "Retry loading history" }).click();
	await expect(chat.getByText("Previous implementation transcript", { exact: true })).toBeAttached();
	await expect(chat.getByText("Implementing filtering", { exact: true })).toHaveCount(0);
	await expect(chat.getByText("Retained planning message 0", { exact: true })).toHaveCount(0);
	await expect(chat.getByRole("button", { name: "Allow once" })).toHaveCount(0);
	await expect(message).toHaveCount(0);
	await back.press("Enter");
	await expect(previousRow).toBeFocused();
	await handoff.click();
	await expect(send).toBeEnabled();
	await expect(chat.getByText("Current message 24", { exact: true })).toBeInViewport();
	await expect(message).toHaveValue("Retain this draft across approval");
	await expect(chat.getByRole("separator")).toHaveCount(0);
	await history.evaluate((element) => (element.scrollTop = 60));
	await expect(latest).toBeVisible();
	await back.click();
	await chat.locator(`[data-thread-id="${planner}"]`).click();
	await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(80);
	await expect(chat.getByRole("separator", { name: "Plan approved · Implementation" })).toHaveCount(1);
	await back.click();
	await handoff.click();
	await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(60);

	reject = true;
	await send.click();
	await expect(page.getByRole("alert")).toBeVisible();
	await expect(message).toHaveValue("Retain this draft across approval");
	reject = false;
	await send.click();
	await expect(message).toHaveValue("");
	await expect(interrupt).toBeEnabled();
	expect(submissions.at(-1)).toEqual({
		text: "Retain this draft across approval",
		expectedTurnId: "implementation-turn",
		expectedThreadId: implementer,
	});
	const submitted = submissions.length;
	const recovered = resumes;
	await message.fill("Keep this draft through recovery");
	uncertain = true;
	await expect.poll(() => resumes).toBeGreaterThan(recovered);
	await expect(message).toHaveValue("Keep this draft through recovery");
	expect(submissions).toHaveLength(submitted);

	phase = "code-review";
	await publish("workflow");
	await expect(message).toHaveCount(0);
	await expect(chat.getByText("Implementing filtering", { exact: true })).toBeAttached();
	await back.click();
	await expect(chat.getByRole("heading")).toHaveText(["Planner", "Implementer", "Subtask 1 · Search", "Reviewer"]);
	await chat.locator(`[data-thread-id="${reviewer}"]`).click();
	await expect(chat.getByText("Review started")).toBeVisible();
	reviewText = "Review approved";
	await expect(chat.getByText("Review approved")).toBeVisible();
	await expect(interrupt).toHaveCount(0);
	await expect(message).toHaveCount(0);
	done = true;
	state = "idle";
	await page.route("**/api/tickets/TASK-1", (route) =>
		route.fulfill({
			json: { id: "TASK-1", projectId, title: "First task", description: "Scope", status: "done", createdAt },
		}),
	);
	await modal.getByRole("button", { name: "Close ticket" }).click();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await expect(back).toHaveCount(0);
	await chat.locator(`[data-thread-id="${reviewer}"]`).click();
	await expect(chat.getByText("Review approved")).toBeVisible();
	await expect(message).toHaveCount(0);
});

test("ticket input drafts survive closing and reopening", async ({ page }) => {
	await setup(page, false, true, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await page.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await page.getByLabel("Which files?", { exact: true }).fill("Only search files");
	await page.getByRole("button", { name: "Close ticket", exact: true }).click();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await page.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await expect(page.getByLabel("Which files?", { exact: true })).toHaveValue("Only search files");
});

test("board writes wait for an in-flight refresh", async ({ page }) => {
	const publish = await mockLiveUpdates(page);
	const f = await setup(page, false, true);
	await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	f.blockReads();
	await publish("board");
	await expect.poll(f.held).toBeGreaterThan(0);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await confirmReturn(page);
	// Give the request transport time to expose an incorrectly concurrent write.
	await page.waitForTimeout(100);
	f.releaseReads();
	await expect.poll(() => f.operations.includes("move")).toBe(true);
	expect(f.operations[0]).toBe("read");
});

for (const size of [
	{ width: 1280, height: 900 },
	{ width: 448, height: 960 },
	{ width: 820, height: 820 },
]) {
	test(`task columns scroll independently with fixed headings at ${size.width}px`, async ({ page }) => {
		await page.setViewportSize(size);
		await setup(page, true);
		await expect(page.getByRole("button", { name: "TASK-30 Task 30", exact: true })).toHaveCount(1);
		const check = async (height: number) => {
			const board = page.locator(".kanban-columns");
			await expect
				.poll(() => board.evaluate((el) => el.getBoundingClientRect().bottom))
				.toBeLessThanOrEqual(height);
			const rect = (await board.boundingBox())!;
			expect(rect.y + rect.height).toBeGreaterThan(height - 40);
			const draft = page.locator('[data-drop-status="backlog"]');
			const heading = draft.locator(".kanban-column-heading");
			const top = (await heading.boundingBox())!.y;
			await draft.evaluate((el) => {
				el.scrollTop = el.scrollHeight;
			});
			expect((await heading.boundingBox())!.y).toBeCloseTo(top, 0);
			await expect(draft.getByRole("button", { name: "TASK-30 Task 30", exact: true })).toBeInViewport();
			expect(await page.locator('[data-drop-status="todo"]').evaluate((el) => el.scrollTop)).toBe(0);
			expect(
				await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight && scrollY === 0),
			).toBe(true);
		};
		await check(size.height);
		if (size.width < 1000) {
			await page.evaluate(() => {
				Object.defineProperty(window.visualViewport!, "height", { configurable: true, value: 480 });
				window.visualViewport!.dispatchEvent(new Event("resize"));
			});
			await check(480);
			await page.getByRole("button", { name: "Create ticket", exact: true }).click();
			const dialog = page.getByRole("dialog");
			await dialog.getByLabel("Title", { exact: true }).fill("Keyboard draft");
			const bounds = (await dialog.boundingBox())!;
			expect(bounds.y).toBeGreaterThanOrEqual(0);
			expect(bounds.y + bounds.height).toBeLessThanOrEqual(480);
			await dialog.evaluate((el) => {
				el.scrollTop = el.scrollHeight;
			});
			const create = (await dialog.getByRole("button", { name: "Create", exact: true }).boundingBox())!;
			expect(create.y + create.height).toBeLessThanOrEqual(480);
		}
	});
}

test("create and edit tickets; board dragging queues planning and survives reopening", async ({ page }) => {
	await setup(page);
	const boardUrl = page.url();
	const historyLength = await page.evaluate(() => history.length);
	await page.getByRole("button", { name: "Create ticket", exact: true }).click();
	const dialog = page.getByRole("dialog");
	await expect(page).toHaveURL(boardUrl);
	expect(await page.evaluate(() => history.length)).toBe(historyLength + 1);
	await dialog.getByLabel("Title", { exact: true }).fill("New task");
	await dialog.getByLabel("Description", { exact: true }).fill("Simple scope");
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	await expect(page.getByRole("button", { name: "TASK-3 New task", exact: true })).toBeVisible();
	await page.getByRole("button", { name: "TASK-3 New task", exact: true }).click();
	await dialog.getByRole("button", { name: /^Edit title:/ }).click();
	await dialog.getByLabel("Title", { exact: true }).fill("Updated task");
	await dialog.getByRole("button", { name: "Save title" }).click();
	await expect(dialog.getByRole("button", { name: /^Edit title:/ })).toHaveText("Updated task");
	await dragToReady(page, "TASK-3");
	await expect(dialog.getByLabel("Status", { exact: true })).toHaveText("Ready for development");
	await dialog.getByRole("button", { name: "Close ticket", exact: true }).click();
	await expect(
		page.getByRole("region", { name: "Ready for development", exact: true }).getByText("Updated task"),
	).toBeAttached();
	await page.reload();
	await expect(page).toHaveURL(boardPath);
	await expect(
		page.getByRole("region", { name: "Ready for development", exact: true }).getByText("Updated task"),
	).toBeAttached();
});

test("desktop drop zones reorder cards and move to an empty column; failures preserve the board", async ({ page }) => {
	const fixture = await setup(page);
	await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	await page.screenshot({ path: "../../artifacts/forge-browser/tasks-desktop.png" });
	const handle = page.getByRole("button", { name: "Drag TASK-2", exact: true });
	const first = page.getByRole("button", { name: "TASK-1 First task", exact: true });
	await handle.hover();
	await page.mouse.down();
	const rect = (await first.boundingBox())!;
	await page.mouse.move(rect.x + 80, rect.y + 4, { steps: 8 });
	await expect(page.locator(".ticket-drop-placeholder")).toBeVisible();
	await page.mouse.up();
	await expect(
		page.getByRole("region", { name: "Backlog", exact: true }).locator(".ticket-card").first(),
	).toContainText("TASK-2");
	await page.reload();
	await expect(
		page.getByRole("region", { name: "Backlog", exact: true }).locator(".ticket-card").first(),
	).toContainText("TASK-2");
	const ready = page.getByRole("region", { name: "Ready for development", exact: true });
	await handle.hover();
	await page.mouse.down();
	const target = (await ready.boundingBox())!;
	await page.mouse.move(target.x + 100, target.y + 120, { steps: 8 });
	await page.mouse.up();
	await expect(ready.getByText("Second task")).toBeVisible();
	fixture.failMoves();
	await page.getByRole("button", { name: "Drag TASK-1", exact: true }).hover();
	await page.mouse.down();
	const failedTarget = (await ready.boundingBox())!;
	await page.mouse.move(failedTarget.x + 100, failedTarget.y + 100, { steps: 8 });
	await page.mouse.up();
	await expect(page.getByRole("alert")).toBeVisible();
	await expect(page.getByRole("region", { name: "Backlog", exact: true }).getByText("First task")).toBeVisible();
});

test("the Done column keeps the past seven days newest first", async ({ page }) => {
	const now = Date.parse(createdAt);
	const completedDaysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
	await page.clock.install({ time: now });
	const live = await mockLiveUpdates(page);
	const fixture = await setup(page);
	const tickets = fixture.tickets();
	const first = tickets.at(0)!;
	const second = tickets.at(1)!;
	Object.assign(first, { status: "in-progress" });
	Object.assign(second, { status: "done", completedAt: completedDaysAgo(1) });
	tickets.push(
		{ ...second, id: "TASK-3", title: "Exact cutoff", completedAt: completedDaysAgo(7) },
		{ ...second, id: "TASK-4", title: "Older completion", completedAt: completedDaysAgo(8) },
		{ ...second, id: "TASK-5", title: "Unknown completion", completedAt: undefined },
		{
			...second,
			id: "TASK-6",
			title: "Future completion",
			completedAt: new Date(now + 86_400_000).toISOString(),
		},
		{ ...second, id: "TASK-7", title: "Simultaneous first", completedAt: completedDaysAgo(2) },
		{ ...second, id: "TASK-8", title: "Simultaneous second", completedAt: completedDaysAgo(2) },
	);
	const completedHoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
	tickets.push(
		{ ...second, id: "TASK-9", title: "Filler 1", completedAt: completedHoursAgo(12) },
		{ ...second, id: "TASK-10", title: "Filler 2", completedAt: completedHoursAgo(36) },
		{ ...second, id: "TASK-11", title: "Filler 3", completedAt: completedHoursAgo(60) },
		{ ...second, id: "TASK-12", title: "Filler 4", completedAt: completedHoursAgo(72) },
		{ ...second, id: "TASK-13", title: "Filler 5", completedAt: completedHoursAgo(84) },
		{ ...second, id: "TASK-14", title: "Filler 6", completedAt: completedHoursAgo(96) },
		{ ...second, id: "TASK-15", title: "Filler 7", completedAt: completedHoursAgo(108) },
		{ ...second, id: "TASK-16", title: "Filler 8", completedAt: completedHoursAgo(120) },
		{ ...second, id: "TASK-17", title: "Filler 9", completedAt: completedHoursAgo(132) },
		{ ...second, id: "TASK-18", title: "Filler 10", completedAt: completedHoursAgo(144) },
	);
	const done = page.getByRole("region", { name: "Done", exact: true });
	const cards = done.locator(".ticket-title");
	// The project Board has no cap and keeps every eligible completion newest first.
	await live("board");
	await expect(cards).toHaveText([
		"Filler 1",
		"Second task",
		"Filler 2",
		"Simultaneous first",
		"Simultaneous second",
		"Filler 3",
		"Filler 4",
		"Filler 5",
		"Filler 6",
		"Filler 7",
		"Filler 8",
		"Filler 9",
		"Filler 10",
	]);
	await expect(done.locator(".kanban-count")).toHaveText("13");
	await expect(done.getByRole("button", { name: /^Drag / })).toHaveCount(0);
	Object.assign(first, { status: "done", completedAt: new Date(now).toISOString() });
	await live("board");
	await expect(cards).toHaveText([
		"First task",
		"Filler 1",
		"Second task",
		"Filler 2",
		"Simultaneous first",
		"Simultaneous second",
		"Filler 3",
		"Filler 4",
		"Filler 5",
		"Filler 6",
		"Filler 7",
		"Filler 8",
		"Filler 9",
		"Filler 10",
	]);
	await expect(done.locator(".kanban-count")).toHaveText("14");
});

test("a Done card ages out of the open board without a reload", async ({ page }) => {
	const now = Date.parse(createdAt);
	await page.clock.install({ time: now });
	const fixture = await setup(page);
	Object.assign(fixture.tickets()[1]!, {
		status: "done",
		completedAt: new Date(now - 604_800_000 + 60_000).toISOString(),
	});
	const done = page.getByRole("region", { name: "Done", exact: true });
	const cards = done.locator(".ticket-title");
	await expect(cards).toHaveText(["Second task"]);
	await expect(done.locator(".kanban-count")).toHaveText("1");
	await page.getByRole("button", { name: "TASK-2 Second task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-2", exact: true });
	await expect(dialog).toBeVisible();
	await page.clock.fastForward(60_000);
	await expect(cards).toHaveCount(0);
	await expect(done.locator(".kanban-count")).toHaveText("0");
	await expect(done.locator(".kanban-empty")).toHaveText("No tickets");
	await expect(dialog).toBeVisible();
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(page).toHaveURL(backlogPath);
	const rows = page.locator(".backlog-open");
	await expect(rows).toHaveCount(1);
	await page.getByRole("button", { name: "Filters", exact: true }).click();
	await page.getByRole("checkbox", { name: "Show done", exact: true }).check();
	await expect(rows.filter({ hasText: "TASK-2" })).toHaveCount(1);
});

test("drag edge scrolling and cancellation preserve ticket state", async ({ page }) => {
	await page.setViewportSize({ width: 820, height: 820 });
	await setup(page);
	const handle = page.getByRole("button", { name: "Drag TASK-1", exact: true });
	await handle.hover();
	await page.mouse.down();
	const bounds = (await page.locator(".kanban-columns").boundingBox())!;
	await page.mouse.move(bounds.x + bounds.width - 5, bounds.y + 120);
	await expect
		.poll(() => page.locator(".kanban-columns").evaluate((element) => element.scrollLeft))
		.toBeGreaterThan(100);
	await page.keyboard.press("Escape");
	await page.mouse.up();
	await expect(page.locator(".ticket-drag-preview")).toHaveCount(0);
	await expect(page.locator(".ticket-drop-placeholder")).toHaveCount(0);
	await expect(page.getByRole("region", { name: "Backlog", exact: true }).getByText("First task")).toBeAttached();
	await handle.scrollIntoViewIfNeeded();
	await handle.hover();
	await page.mouse.down();
	await page.mouse.move(5, 5);
	await page.mouse.up();
	await expect(page.getByRole("region", { name: "Backlog", exact: true }).getByText("First task")).toBeAttached();
});

test("mobile touch drag and read-only status work without widening the page", async ({ browser }) => {
	const context = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
	const page = await context.newPage();
	await setup(page);
	const handle = (await page.getByRole("button", { name: "Drag TASK-1", exact: true }).boundingBox())!;
	const ready = (await page.getByRole("region", { name: "Ready for development", exact: true }).boundingBox())!;
	const client = await context.newCDPSession(page);
	const x = handle.x + handle.width / 2;
	const y = handle.y + handle.height / 2;
	await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
	await client.send("Input.dispatchTouchEvent", {
		type: "touchMove",
		touchPoints: [{ x: Math.min(ready.x + 40, 370), y: ready.y + 130 }],
	});
	await expect(page.locator(".ticket-drop-placeholder")).toBeVisible();
	await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await expect(
		page.getByRole("region", { name: "Ready for development", exact: true }).getByText("First task"),
	).toBeAttached();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await expect(page.getByLabel("Status", { exact: true })).toHaveText("Ready for development");
	await page.screenshot({ path: "../../artifacts/forge-browser/tasks-mobile.png" });
	await page.getByRole("button", { name: "Close ticket", exact: true }).click();
	await page.screenshot({ path: "../../artifacts/forge-browser/tasks-mobile-board.png" });
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	await context.close();
});

test("plan subtasks follow workflow progress in Details", async ({ page, context }) => {
	const publish = await mockLiveUpdates(page);
	await page.setViewportSize({ width: 390, height: 800 });
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	const f = await setup(page, false, true);
	const task = (number: number, title: string) => ({
		number,
		title,
		files: "file.ts",
		dependencies: "None",
		expectedChanges: "Change",
		exclusions: "None",
		completionCriteria: "Works",
	});
	const structured = {
		goals: "Goals",
		scope: "Scope",
		decisions: "Decisions",
		acceptanceCriteria: "Criteria",
		tests: "Tests",
		subtasks: [task(1, "First"), task(2, "Second"), task(3, "Third")],
	};
	const plan = { revision: 1, text: "Plan", structured };
	f.setWorkflow({ phase: "planning", state: "idle", plan });
	await page.goto(`${boardPath}?ticket=TASK-1&tab=details`);
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const legends = dialog.locator("fieldset > legend");
	await expect(legends).toHaveCount(5);
	await expect(legends.nth(0)).toHaveText("Description");
	await expect(legends.nth(1)).toHaveText("Plan");
	await expect(legends.nth(2)).toHaveText("Subtasks");
	await expect(legends.nth(3)).toHaveText("Fields");
	await expect(legends.nth(4)).toHaveText("Agent Settings");
	const subtasksGroup = dialog.getByRole("group", { name: "Subtasks", exact: true });
	const planGroup = dialog.getByRole("group", { name: "Plan", exact: true });
	const table = subtasksGroup.getByRole("table", { name: "Subtasks" });
	const rows = table.getByRole("row");
	await expect(rows).toHaveCount(3);
	await expect(rows.nth(0)).toHaveText(/1\s*First\s*Pending/);
	await expect(rows.nth(1)).toHaveText(/2\s*Second\s*Pending/);
	await expect(rows.nth(2)).toHaveText(/3\s*Third\s*Pending/);
	await expect(table.getByRole("button")).toHaveCount(0);
	await expect(table.getByRole("link")).toHaveCount(0);
	await dialog.getByRole("button", { name: "Copy plan" }).click();
	await expect
		.poll(() => page.evaluate(() => navigator.clipboard.readText()))
		.toContain("- Completion criteria: Works");
	for (const [state, label, icon] of [
		["queued", "Queued", "Agent queued"],
		["running", "In progress", "Agent working"],
		["failed", "Failed", "Agent failed"],
		["uncertain", "Action required", "Action required"],
	] as const) {
		f.setWorkflow({ plan, approvedRevision: 1, phase: "implementation", state, completedSubtaskCount: 1 });
		await publish("workflow");
		await expect(rows.nth(0)).toContainText("Done");
		await expect(rows.nth(1)).toContainText(label);
		await expect(rows.nth(1).getByRole("img", { name: icon })).toBeVisible();
		await expect(rows.nth(2)).toContainText("Pending");
	}
	f.setWorkflow({ plan, approvedRevision: 1, phase: "rebase", state: "running", completedSubtaskCount: 3 });
	await publish("workflow");
	await expect(rows.filter({ hasText: "Done" })).toHaveCount(3);
	await expect(table.locator(".is-working")).toHaveCount(0);
	f.setWorkflow({ plan, phase: "planning", state: "idle", completedSubtaskCount: 0 });
	await publish("workflow");
	await expect(rows.filter({ hasText: "Pending" })).toHaveCount(3);
	await expect(planGroup.getByRole("table", { name: "Subtasks" })).toHaveCount(0);
	f.setWorkflow({ plan: { revision: 1, text: "Legacy" } });
	await publish("workflow");
	await expect(table).toHaveCount(0);
	await expect(subtasksGroup).toHaveCount(0);
	f.setWorkflow({ plan: { ...plan, structured: { ...structured, subtasks: [] } } });
	await publish("workflow");
	await expect(table).toHaveCount(0);
	await expect(subtasksGroup).toHaveCount(0);
	f.setWorkflow({ phase: "planning", state: "idle" });
	await publish("workflow");
	await expect(subtasksGroup).toHaveCount(0);
});

test("ticket details preview Markdown, edit source and copy the full plan", async ({ page }) => {
	const f = await setup(page, false, true);
	const description = "Review the behavior and document the outcome for each supported workflow. ".repeat(3).trim();
	const plan = [
		"- **First step**",
		"",
		"[Visible link](#visible)  ",
		"Third line",
		"",
		"# Fourth line",
		"",
		"[Clipped link](#clipped)",
	].join("\n");
	f.tickets()[0]!.description = description;
	f.tickets()[0]!.status = "backlog";
	f.setWorkflow({ plan: { revision: 1, text: plan } });
	await page.goto(`${boardPath}?ticket=TASK-1&tab=details`);
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const descriptionGroup = dialog.getByRole("group", { name: "Description", exact: true });
	const planGroup = dialog.getByRole("group", { name: "Plan", exact: true });
	const copyPlan = planGroup.getByRole("button", { name: "Copy plan" });
	const checkCopyLayout = async () => {
		const layout = await copyPlan.evaluate((button) => {
			const box = button.closest(".ticket-plan-box")!;
			const legend = box.querySelector("legend")!.getBoundingClientRect();
			const preview = box.querySelector(".ticket-plan-markdown")!.getBoundingClientRect();
			const clear = [...box.querySelectorAll("button")]
				.find((item) => item.textContent === "Clear plan")
				?.getBoundingClientRect();
			const rect = button.getBoundingClientRect();
			const outer = box.getBoundingClientRect();
			const style = getComputedStyle(button);
			const result = {
				position: style.position,
				background: style.backgroundColor,
				border: style.borderTopWidth,
				right: outer.right - rect.right,
				top: rect.top - outer.top,
				afterLegend: rect.left >= legend.right,
				abovePreview: rect.bottom <= preview.top,
				aboveClear: !clear || rect.bottom <= clear.top,
				previewTop: preview.top,
			};
			const original = button.getAttribute("style");
			(button as HTMLElement).style.display = "none";
			const hiddenTop = box.querySelector(".ticket-plan-markdown")!.getBoundingClientRect().top;
			if (original === null) button.removeAttribute("style");
			else button.setAttribute("style", original);
			return { ...result, hiddenTop };
		});
		expect(layout).toMatchObject({
			position: "absolute",
			background: "rgba(0, 0, 0, 0)",
			border: "0px",
			afterLegend: true,
			abovePreview: true,
			aboveClear: true,
		});
		expect(Math.abs(layout.right - 6)).toBeLessThanOrEqual(1);
		expect(Math.abs(layout.top)).toBeLessThanOrEqual(1);
		expect(Math.abs(layout.previewTop - layout.hiddenTop)).toBeLessThanOrEqual(1);
	};
	await page.evaluate(() =>
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: (text: string) => {
					(window as unknown as { copied: string }).copied = text;
					return Promise.resolve();
				},
			},
		}),
	);
	await checkCopyLayout();
	const descriptionMore = descriptionGroup.getByRole("button", { name: "Show more" });
	const planMore = planGroup.getByRole("button", { name: "Show more" });
	const clippedLink = planGroup.getByRole("link", { name: "Clipped link" });
	const expectLines = async (group: Locator, visible: number | "all", total?: number) => {
		await expect
			.poll(() =>
				group.locator(".ticket-text-preview").evaluate((preview, visible) => {
					const walker = document.createTreeWalker(preview, NodeFilter.SHOW_TEXT);
					const range = document.createRange();
					const fragments: DOMRect[] = [];
					while (walker.nextNode()) {
						if (!walker.currentNode.textContent?.trim()) continue;
						range.selectNodeContents(walker.currentNode);
						for (const rect of range.getClientRects()) {
							if (rect.width && rect.height) fragments.push(rect);
						}
					}
					const bottom = preview.getBoundingClientRect().bottom;
					const bottoms = new Set(fragments.map((rect) => rect.bottom));
					const fullyVisible = [...bottoms].filter((line) => line <= bottom + 0.02).length;
					return {
						partial: fragments.some((rect) => rect.top < bottom && rect.bottom > bottom + 0.02),
						visible: fullyVisible === bottoms.size && visible === "all" ? "all" : fullyVisible,
						total: bottoms.size,
					};
				}, visible),
			)
			.toMatchObject({ visible, partial: false, ...(total === undefined ? {} : { total }) });
	};
	await expect(planGroup.getByRole("heading", { name: "Fourth line" })).toBeVisible();
	await expect(planGroup.getByRole("listitem")).toContainText("First step");
	await expectLines(planGroup, 4, 5);
	await expectLines(descriptionGroup, "all");
	await expect(descriptionMore).toHaveCount(0);
	await expect(planMore).toHaveAttribute("aria-expanded", "false");
	await expect(clippedLink).toHaveJSProperty("inert", true);
	await planGroup.getByRole("link", { name: "Visible link" }).focus();
	await page.keyboard.press("Tab");
	await expect(planMore).toBeFocused();
	await page.keyboard.press("Enter");
	await expect(planGroup.getByRole("button", { name: "Show less" })).toHaveAttribute("aria-expanded", "true");
	await expectLines(planGroup, 5, 5);
	await planGroup.getByRole("link", { name: "Visible link" }).focus();
	await page.keyboard.press("Tab");
	await expect(clippedLink).toBeFocused();
	await page.setViewportSize({ width: 390, height: 844 });
	await checkCopyLayout();
	await expect(descriptionMore).toBeVisible();
	await expectLines(descriptionGroup, 4);
	await expectLines(planGroup, 5, 5);
	await planGroup.getByRole("button", { name: "Show less" }).click();
	await expectLines(planGroup, 4, 5);
	await copyPlan.focus();
	await page.keyboard.press("Enter");
	expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe(plan);
	await planGroup.getByRole("link", { name: "Visible link" }).focus();
	await page.keyboard.press("Tab");
	await expect(planMore).toBeFocused();
	await descriptionMore.click();
	const descriptionLess = descriptionGroup.getByRole("button", { name: "Show less" });
	await expect(descriptionLess).toHaveAttribute("aria-expanded", "true");
	await expectLines(descriptionGroup, "all");
	await expectLines(planGroup, 4, 5);
	await descriptionLess.click();
	await expectLines(descriptionGroup, 4);
	await descriptionGroup.getByRole("group", { name: "Edit description" }).click();
	await expect(dialog.getByLabel("Description", { exact: true })).toHaveValue(description);
	await dialog.getByRole("button", { name: "Discard description changes" }).click();
	await expect(descriptionMore).toBeVisible();
	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(descriptionMore).toHaveCount(0);
	await expectLines(descriptionGroup, "all");
	await page.evaluate(() =>
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: {
				writeText: (text: string) => {
					(window as unknown as { copied: string }).copied = text;
					return Promise.resolve();
				},
			},
		}),
	);
	await planGroup.getByRole("button", { name: "Copy plan" }).click();
	expect(await page.evaluate(() => (window as unknown as { copied: string }).copied)).toBe(plan);
	await expect(page.getByText("Plan copied.")).toBeVisible();
});

test("archived ticket plans remain copyable and report clipboard failure", async ({ page }) => {
	const f = await setup(page, false, true);
	f.tickets()[0]!.archivedAt = createdAt;
	await page.goto(`${boardPath}?ticket=TASK-1&tab=details`);
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(dialog.getByRole("group", { name: "Edit description" })).toHaveCount(0);
	const planGroup = dialog.getByRole("group", { name: "Plan", exact: true });
	await expect(planGroup.getByRole("button", { name: "Clear plan" })).toHaveCount(0);
	const copyBox = await planGroup.getByRole("button", { name: "Copy plan" }).boundingBox();
	const markdownBox = await planGroup.locator(".ticket-plan-markdown").boundingBox();
	expect(copyBox!.y + copyBox!.height).toBeLessThanOrEqual(markdownBox!.y);
	await page.evaluate(() =>
		Object.defineProperty(navigator, "clipboard", {
			configurable: true,
			value: { writeText: () => Promise.reject(new Error("Denied")) },
		}),
	);
	await dialog.getByRole("button", { name: "Copy plan" }).click();
	await expect(page.getByText("Could not copy plan.")).toBeVisible();
});

test("a plan needs attention on the four-column board and approval submits the displayed revision", async ({
	page,
}) => {
	const f = await setup(page, false, true);
	await expect(page.locator(".kanban-column h3")).toHaveText([
		"Backlog",
		"Ready for development",
		"In progress",
		"Done",
	]);
	const card = page.locator('[data-ticket-id="TASK-1"]');
	const dot = card.getByRole("img", { name: "Action required" });
	await expect(dot).toBeVisible();
	await card.getByRole("button", { name: "TASK-1 First task" }).click();
	await page.getByRole("button", { name: "Close ticket" }).click();
	await expect(dot).toBeVisible();
	await card.getByRole("button", { name: "TASK-1 First task" }).click();
	const panel = page.getByRole("dialog");
	const details = panel.getByRole("tab", { name: "Details", exact: true });
	const chat = panel.getByRole("tab", { name: "Chat", exact: true });
	await details.click();
	const plan = panel.getByRole("group", { name: "Plan", exact: true });
	await expect(plan.getByRole("heading", { name: "Search plan" })).toBeVisible();
	await expect(plan.getByRole("listitem")).toHaveText("Add filtering.");
	await expect(plan.getByText("unsafe")).toHaveCount(0);
	await plan.getByRole("button", { name: "Request changes", exact: true }).click();
	await expect(chat).toHaveAttribute("aria-selected", "true");
	await expect(panel.getByLabel("Message", { exact: true })).toHaveValue("");
	expect(f.approvals).toEqual([]);
	await details.click();
	await plan.getByRole("button", { name: "Approve plan", exact: true }).click();
	await expect.poll(() => f.approvals).toEqual([{ revision: 1 }]);
	await expect(plan.getByRole("button", { name: "Approve plan" })).toHaveCount(0);
	await expect(plan.getByRole("button", { name: "Copy plan" })).toBeVisible();
	await expect(plan.getByRole("heading", { name: "Search plan" })).toBeVisible();
	await panel.getByRole("button", { name: "Close ticket" }).click();
	await expect(dot).toHaveCount(0);
	await expect(card.getByRole("img", { name: "Agent queued" })).toBeVisible();
	await expect(card).not.toHaveClass(/needs-attention/);
});

for (const width of [390, 690, 820, 1023, 1024, 1280]) {
	for (const view of ["board", "backlog", "notifications", "agents"]) {
		test(`responsive ticket geometry on ${view} at ${width}px`, async ({ page }) => {
			await page.setViewportSize({ width, height: 900 });
			await setup(page);
			if (view === "notifications" && width >= 1024) {
				await page.route("**/api/tickets/notifications", (route) =>
					route.fulfill({ json: [notificationFixture("spacing")] }),
				);
			}
			const destination =
				view === "board"
					? boardPath
					: view === "backlog"
						? backlogPath
						: view === "agents"
							? "/settings"
							: "/notifications";
			const query = new URLSearchParams({ ticket: "TASK-1", tab: "details" });
			if (view === "agents") query.set("view", view);
			await page.goto(`${destination}?${query}`);
			const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
			await expect(ticket).toBeVisible();
			await page
				.locator("main")
				.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
			const rect = (await ticket.boundingBox())!;
			if (width < 1024) {
				expect(rect).toMatchObject({ x: 0, y: 0, width, height: 900 });
				expect(await ticket.evaluate((element) => element.matches(":modal"))).toBe(true);
			} else if (view === "agents") {
				expect(rect.width).toBe(580);
				await expect(ticket).toHaveClass(/ticket-centred/);
			} else {
				expect(rect.width).toBe(580);
				const header = (await page.locator(".shell > header").boundingBox())!;
				expect(rect.y).toBe(header.y + header.height);
				expect(rect.x).toBe(width - 580);
				expect(await ticket.evaluate((element) => element.matches(":modal"))).toBe(false);
				const tasks = (await page
					.locator(view === "notifications" ? ".tasks-view" : ".project-view")
					.boundingBox())!;
				expect(tasks.x + tasks.width).toBeLessThanOrEqual(rect.x);
				const contentSelector = {
					board: undefined,
					backlog: ".backlog-section",
					notifications: ".notification-card",
					agents: ".task-agent-catalog",
				}[view];
				if (contentSelector) {
					const content = page.locator(contentSelector).first();
					await expect(content).toBeVisible();
					const bounds = (await content.boundingBox())!;
					expect(bounds.x - tasks.x).toBe(16);
					expect(rect.x - (bounds.x + bounds.width)).toBe(16);
				}
			}
			await ticket.getByRole("button", { name: "Close ticket", exact: true }).click();
			await expect(ticket).toHaveCount(0);
		});
	}
}

for (const pathname of [
	"/settings",
	"/projects",
	"/projects/forge/code",
	"/projects/forge/pipelines",
	"/projects/forge/terminals",
]) {
	test(`site-wide ticket links retain the parent on ${pathname}`, async ({ page }) => {
		await setup(page);
		await page.goto(`${pathname}?filter=kept&ticket=TASK-1&tab=details#reading`);
		const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await expect(ticket).toBeVisible();
		const rect = (await ticket.boundingBox())!;
		expect(rect).toMatchObject({ x: 350, y: 16, width: 580, height: 868 });
		await ticket.getByRole("tab", { name: "Chat", exact: true }).click();
		await expect(page).toHaveURL(`${pathname}?filter=kept&ticket=TASK-1&tab=chat#reading`);
		await page.reload();
		await expect(ticket).toBeVisible();
		await page.keyboard.press("Escape");
		await expect(page).toHaveURL(`${pathname}?filter=kept#reading`);
		await page.goForward();
		await expect(ticket).toBeVisible();
	});
}

test("a UUID ticket link dismisses to the canonical project URL", async ({ page }) => {
	await setup(page);
	await page.goto(`/projects/${projectId}/backlog?filter=kept&ticket=TASK-1&tab=details#reading`);
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(ticket).toBeVisible();
	await expect(page).toHaveURL(`${backlogPath}?filter=kept&ticket=TASK-1&tab=details#reading`);
	await ticket.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL(`${backlogPath}?filter=kept#reading`);
	await expect(ticket).toBeHidden();
});

test("docked ticket switching guards drafts, retains one owner and restores the original parent", async ({ page }) => {
	await setup(page);
	const first = page.getByRole("button", { name: "TASK-1 First task", exact: true });
	const second = page.getByRole("button", { name: "TASK-2 Second task", exact: true });
	await first.click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(ticket).toBeVisible();
	await ticket.getByRole("group", { name: "Edit description" }).click();
	await ticket.getByRole("textbox", { name: "Description", exact: true }).fill("Keep draft");
	await second.click();
	const guard = page.getByRole("dialog", { name: "Unsaved changes" });
	await expect(guard).toBeVisible();
	await guard.getByRole("button", { name: "Keep editing" }).click();
	await expect(ticket.getByRole("textbox", { name: "Description", exact: true })).toHaveValue("Keep draft");
	await second.click();
	await guard.getByRole("button", { name: "Discard changes" }).click();
	await expect(page.getByRole("dialog", { name: "TASK-2", exact: true })).toBeVisible();
	await page.goBack();
	await expect(ticket).toBeVisible();
	await page.goForward();
	await expect(page.getByRole("dialog", { name: "TASK-2", exact: true })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(page).toHaveURL(boardPath);
	await expect(first).toBeFocused();
});

test("the ticket Project dropdown opens a listbox and saves a keyboard selection", async ({ page }) => {
	await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await ticket.getByRole("tab", { name: "Details" }).click();
	const project = ticket.getByRole("combobox", { name: "Project", exact: true });
	await expect(project).toBeEnabled();
	await project.press("Enter");
	const options = ticket.getByRole("listbox", { name: "Project", exact: true });
	await expect(options).toBeVisible();
	await expect(options.getByRole("option", { name: "Forge" })).toHaveAttribute("aria-selected", "true");
	await project.press("Escape");
	await expect(options).toBeHidden();
	await expect(ticket).toBeVisible();
	await expect(project).toBeFocused();
	const save = page.waitForRequest(
		(request) => new URL(request.url()).pathname === "/api/tickets/TASK-1" && request.method() === "PATCH",
	);
	await project.press("Enter");
	await project.press("ArrowDown");
	await project.press("Enter");
	expect((await save).postDataJSON()).toMatchObject({ projectId: "123e4567-e89b-42d3-a456-426614174001" });
	await expect(project).toHaveText("Reference repo");
});

test("the docked board shifts only enough to fit beside the ticket panel", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await setup(page);
	const board = page.getByRole("tabpanel", { name: "Board", exact: true });
	for (const width of [3152, 2100, 1280]) {
		await page.setViewportSize({ width, height: 900 });
		const before = (await board.boundingBox())!;
		await board.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await expect(ticket).toBeVisible();
		const panel = (await ticket.boundingBox())!;
		const after = (await board.boundingBox())!;
		if (width === 1280) {
			expect(after.x).toBeLessThan(before.x);
			expect(after.width).toBeLessThan(before.width);
		} else {
			expect(after.width).toBeCloseTo(before.width);
			expect(after.x).toBeCloseTo(Math.min(before.x, panel.x - before.width - 16));
		}
		expect(after.x + after.width).toBeLessThanOrEqual(panel.x);
		await ticket.getByRole("button", { name: "Close ticket" }).click();
		await expect(ticket).toBeHidden();
	}
});

test("closing a docked ticket keeps the wide project board still throughout the transition", async ({ page }) => {
	await page.setViewportSize({ width: 3152, height: 900 });
	await setup(page);
	const board = page.getByRole("tabpanel", { name: "Board", exact: true });
	await board.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(ticket).toBeVisible();
	await board.evaluate(async (element) => {
		const layout = element.closest("main")!;
		await Promise.all(layout.getAnimations().map((animation) => animation.finished));
		const start = element.getBoundingClientRect().x;
		let movement = 0;
		const sample = () => {
			movement = Math.max(movement, Math.abs(element.getBoundingClientRect().x - start));
			if (layout.getAnimations().length) requestAnimationFrame(sample);
			else layout.dataset["boardMovement"] = String(movement);
		};
		const observer = new MutationObserver(() => {
			if (layout.classList.contains("ticket-docked-layout")) return;
			observer.disconnect();
			sample();
		});
		observer.observe(layout, { attributeFilter: ["class"] });
	});
	await ticket.getByRole("button", { name: "Close ticket" }).click();
	await expect(ticket).toBeHidden();
	await expect
		.poll(async () => Number((await page.locator("main").getAttribute("data-board-movement")) ?? "Infinity"))
		.toBeLessThanOrEqual(1);
});

test("the desktop ticket panel slides in once when switching between tickets", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	await setup(page);
	const layout = page.locator("main");
	await layout.evaluate((element) => {
		element.addEventListener("transitionend", (event) => {
			if (
				event instanceof TransitionEvent
				&& event.target === element
				&& event.propertyName === "grid-template-columns"
			)
				element.dataset["dockTransitions"] = String(Number(element.dataset["dockTransitions"] ?? 0) + 1);
		});
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await expect(page.getByRole("dialog", { name: "TASK-1", exact: true })).toBeVisible();
	await expect(layout).toHaveAttribute("data-dock-transitions", "1");
	await page.getByRole("button", { name: "TASK-2 Second task", exact: true }).click();
	const second = page.getByRole("dialog", { name: "TASK-2", exact: true });
	await expect(second).toBeVisible();
	await expect(second).toHaveCSS("animation-name", "none");
	await expect(layout).toHaveAttribute("data-dock-transitions", "1");
});

test("reduced motion disables the desktop ticket opening transition", async ({ page }) => {
	await page.emulateMedia({ reducedMotion: "reduce" });
	await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(ticket).toBeVisible();
	await expect(ticket).toHaveCSS("animation-name", "none");
	await expect(page.locator("main")).toHaveCSS("transition-duration", "0s");
});

test("opening a docked ticket reveals its column with a gap beside the panel", async ({ page }) => {
	await page.setViewportSize({ width: 1280, height: 900 });
	const fixture = await setup(page);
	Object.assign(fixture.tickets()[1]!, { status: "done", completedAt: new Date().toISOString() });
	await page.reload();
	const board = page.locator(".kanban-columns");
	for (const [id, title] of [
		["TASK-2", "Second task"],
		["TASK-1", "First task"],
	]) {
		if (id === "TASK-1")
			await board.evaluate((element) => {
				element.scrollLeft = 80;
			});
		await page.getByRole("button", { name: `${id} ${title}`, exact: true }).click();
		await expect(board.locator(".ticket-card.is-selected")).toHaveAttribute("data-ticket-id", id!);
		await page
			.locator("main")
			.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
		await expect
			.poll(async () => {
				const bounds = (await board.boundingBox())!;
				const column = (await board
					.locator(".kanban-column")
					.filter({ has: page.locator(`[data-ticket-id="${id}"]`) })
					.boundingBox())!;
				return column.x >= bounds.x - 1 && column.x + column.width <= bounds.x + bounds.width - 11;
			})
			.toBe(true);
		await page.getByRole("button", { name: "Close ticket", exact: true }).click();
		await expect(board.locator(".ticket-card.is-selected")).toHaveCount(0);
		await page
			.locator("main")
			.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
	}
});

test("docked tickets leave board scrolling and keyboard navigation usable, with dropdown dismissal priority", async ({
	page,
}) => {
	await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(ticket).toBeVisible();
	await expect.poll(() => ticket.evaluate((element) => element.contains(document.activeElement))).toBe(true);
	const columns = page.locator(".kanban-columns");
	await page
		.locator("main")
		.evaluate((element) => Promise.all(element.getAnimations().map((animation) => animation.finished)));
	await columns.evaluate((element) => {
		element.scrollLeft = element.scrollWidth;
	});
	await expect.poll(() => columns.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
	await page.getByRole("tab", { name: "Code", exact: true }).focus();
	for (const name of ["Chats", "Board", "Backlog", "Pipelines", "Terminals"]) {
		await page.keyboard.press("Tab");
		await expect(page.getByRole("tab", { name, exact: true })).toBeFocused();
	}
	await page.keyboard.press("Tab");
	await expect(page.getByRole("button", { name: "Board settings", exact: true })).toBeFocused();
	await ticket.getByRole("combobox", { name: "Add epic", exact: true }).click();
	await page.keyboard.press("Escape");
	await expect(ticket).toBeVisible();
	await expect(ticket.getByRole("combobox", { name: "Add epic", exact: true })).toHaveAttribute(
		"aria-expanded",
		"false",
	);
	await page.getByRole("tab", { name: "Board", exact: true }).click();
	await expect(ticket).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(ticket).toHaveCount(0);
});

test("confirmations and their toast host remain above tickets across responsive modes", async ({ page }) => {
	const fixture = await setup(page);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await ticket.getByRole("button", { name: "Ticket actions" }).click();
	await ticket.getByRole("button", { name: "Archive ticket", exact: true }).click();
	const confirmation = page.getByRole("dialog", { name: "Archive TASK-1?", exact: true });
	await expect(confirmation).toBeVisible();
	await page.setViewportSize({ width: 690, height: 900 });
	await expect
		.poll(() =>
			confirmation.evaluate((element) => element.matches(":modal") && element.contains(document.activeElement)),
		)
		.toBe(true);
	fixture.setArchiveFailure(true);
	await confirmation.getByRole("button", { name: "Archive", exact: true }).click();
	await expect(confirmation.getByRole("alert")).toBeVisible();
	await page.setViewportSize({ width: 1024, height: 900 });
	await expect(confirmation.getByRole("alert")).toBeVisible();
	await confirmation.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(ticket).toBeVisible();
	await expect
		.poll(() =>
			page
				.locator(".forge-toast-viewport:popover-open")
				.evaluate((element) => element.closest("dialog") === null),
		)
		.toBe(true);
	await ticket.getByRole("group", { name: "Edit description" }).click();
	await ticket.getByRole("textbox", { name: "Description", exact: true }).fill("Keep responsive draft");
	await ticket.getByRole("button", { name: "Close ticket", exact: true }).click();
	const guard = page.getByRole("dialog", { name: "Unsaved changes", exact: true });
	await expect(guard).toBeVisible();
	await page.setViewportSize({ width: 390, height: 900 });
	await expect
		.poll(() => guard.evaluate((element) => element.matches(":modal") && element.contains(document.activeElement)))
		.toBe(true);
	await guard.getByRole("button", { name: "Keep editing" }).click();
	await expect(ticket.getByRole("textbox", { name: "Description", exact: true })).toHaveValue(
		"Keep responsive draft",
	);
});

test("assistant Markdown tables survive streaming and reopening ticket Chat", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 900 });
	await setup(page, false, true);
	const threadId = "123e4567-e89b-42d3-a456-426614174010";
	const updates = await serveChatTableUpdates(
		page,
		{
			thread: {
				id: threadId,
				projectId,
				workspaceId: threadId,
				title: "Planning",
				createdAt,
				status: "running",
				turnId: "table-turn",
			},
			requests: [],
			truncated: false,
		},
		[
			{
				id: "table-plan",
				role: "assistant",
				kind: "plan",
				text: "| Plan step | Owner |\n| --- | --- |\n| Verify | Codex |",
			},
		],
	);
	await page.goto(`${boardPath}?ticket=TASK-1&tab=chat`);
	const chat = page.getByRole("dialog", { name: "TASK-1", exact: true }).getByRole("tabpanel", { name: "Chat" });
	await chat.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await updates.complete(chat.getByLabel("Conversation history", { exact: true }));
	await expectChatTable(page, chat);
	const planCells = chat.getByRole("table").filter({ hasText: "Plan step" }).locator("tbody td");
	await expect(planCells).toHaveText(["Verify", "Codex"]);
	await updates.reload();
	await expectChatTable(page, chat);
	await expect(planCells).toHaveText(["Verify", "Codex"]);
});

test("closing a linked ticket restores the source ticket chat", async ({ page }) => {
	await setup(page, false, true);
	const threadId = "123e4567-e89b-42d3-a456-426614174010";
	await page.route(`**/api/agents/${threadId}{,/updates}`, (route) =>
		route.fulfill({
			json: new URL(route.request().url()).pathname.endsWith("/updates")
				? {
						kind: "snapshot",
						cursor: null,
						view: {
							thread: {
								id: threadId,
								projectId,
								workspaceId: threadId,
								title: "Planning",
								createdAt,
								status: "running",
							},
							items: Array.from({ length: 40 }, (_, index) => ({
								id: `message-${index}`,
								role: "assistant",
								text: index === 3 ? "Review TASK-2." : `Planning message ${index}`,
							})),
							requests: [],
							truncated: false,
						},
					}
				: {
						thread: {
							id: threadId,
							projectId,
							workspaceId: threadId,
							title: "Planning",
							createdAt,
							status: "running",
						},
						items: Array.from({ length: 40 }, (_, index) => ({
							id: `message-${index}`,
							role: "assistant",
							text: index === 3 ? "Review TASK-2." : `Planning message ${index}`,
						})),
						requests: [],
						truncated: false,
					},
		}),
	);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const source = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await source.getByRole("tab", { name: "Chat", exact: true }).click();
	await source.getByRole("button", { name: "Attempt 1", exact: true }).click();
	const draft = source.getByRole("textbox", { name: "Message", exact: true });
	await draft.fill("Keep ticket chat draft");
	const history = source.getByLabel("Conversation history");
	await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBeGreaterThan(80);
	await history.evaluate((element) => (element.scrollTop = 40));
	await expect(source.getByRole("button", { name: "Scroll to latest" })).toBeVisible();
	await source.getByRole("link", { name: "TASK-2", exact: true }).click();
	const target = page.getByRole("dialog", { name: "TASK-2", exact: true });
	await expect(target).toBeVisible();
	await target.getByRole("button", { name: "Close ticket" }).click();
	await expect(source.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
	await expect(draft).toHaveValue("Keep ticket chat draft");
	await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(40);
});

test("resizing retains mounted ticket drafts, active section and chat reading state", async ({ page }) => {
	await setup(page, false, true);
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await ticket.getByRole("tab", { name: "Chat", exact: true }).click();
	await ticket.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await ticket.getByRole("textbox", { name: "Message", exact: true }).fill("Keep chat draft");
	const messages = ticket.getByLabel("Conversation history", { exact: true });
	await expect.poll(() => messages.evaluate((element) => element.scrollTop)).toBeGreaterThan(80);
	await messages.evaluate((element) => {
		element.scrollTop = 40;
	});
	await expect(ticket.getByRole("button", { name: "Scroll to latest" })).toBeVisible();
	await ticket.evaluate((element) => {
		element.setAttribute("data-resize-marker", "same-node");
	});
	for (const width of [1023, 390, 690, 1024, 1280]) {
		await page.setViewportSize({ width, height: 900 });
		await expect(ticket).toHaveAttribute("data-resize-marker", "same-node");
		await expect(ticket.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("Keep chat draft");
		await expect(ticket.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
		await expect.poll(() => messages.evaluate((element) => element.scrollTop)).toBe(40);
	}
	await page.setViewportSize({ width: 690, height: 900 });
	await page.evaluate(() => {
		Object.defineProperties(window.visualViewport, {
			height: { configurable: true, value: 400 },
			offsetTop: { configurable: true, value: 100 },
		});
		window.visualViewport!.dispatchEvent(new Event("resize"));
	});
	await expect.poll(() => ticket.boundingBox()).toMatchObject({ x: 0, y: 100, width: 690, height: 400 });
	await expect(ticket.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("Keep chat draft");
});

test("unavailable and loading tickets use a closable surface on every presentation", async ({ page }) => {
	await setup(page);
	let release = () => {};
	const held = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/api/tickets/TASK-999", async (route) => {
		await held;
		await route.fulfill({ status: 404, json: {} });
	});
	await page.goto("/settings?ticket=TASK-999");
	const ticket = page.getByRole("dialog", { name: "Ticket", exact: true });
	await expect(ticket.getByRole("tabpanel", { name: "Details" }).getByRole("status")).toHaveAccessibleName(
		"Loading ticket",
	);
	release();
	await expect(ticket.getByRole("status")).toHaveText("Ticket unavailable.");
	await page.setViewportSize({ width: 690, height: 900 });
	await expect(ticket).toHaveClass(/ticket-full-screen/);
	await ticket.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL("/settings");
});

test("ticket chat loading keeps the header controls and shows a composer skeleton below the empty transcript", async ({
	page,
}) => {
	await page.setViewportSize({ width: 390, height: 900 });
	await setup(page, false, true);
	const ticketResponse = Promise.withResolvers<void>();
	const workflowResponse = Promise.withResolvers<void>();
	const historyResponse = Promise.withResolvers<void>();
	await page.route("**/api/tickets/TASK-1", async (route) => {
		await ticketResponse.promise;
		await route.fallback();
	});
	await page.route("**/api/tickets/TASK-1/workflow", async (route) => {
		await workflowResponse.promise;
		await route.fallback();
	});
	await page.route("**/api/agents/123e4567-e89b-42d3-a456-426614174010{,/updates}", async (route) => {
		await historyResponse.promise;
		await route.fallback();
	});
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const pending = page.getByRole("dialog", { name: "Ticket", exact: true });
	await expect(pending.getByRole("heading", { name: "TASK-1" })).toBeVisible();
	await expect(pending.locator(".ticket-title-placeholder")).toBeVisible();
	await expect(pending.getByRole("button", { name: "Close ticket" })).toBeEnabled();
	await expect(pending.getByRole("button", { name: "Ticket actions" })).toBeDisabled();
	await expect(pending.getByRole("tab")).toHaveText(["Details", "Diff", "Chat", "History", "Cost"]);
	await pending.getByRole("tab", { name: "Details" }).press("End");
	await expect(pending.getByRole("tabpanel", { name: "Cost" })).toBeVisible();
	await pending.getByRole("tab", { name: "Chat" }).click();
	const pendingChat = pending.getByRole("tabpanel", { name: "Chat" });
	await expect(pendingChat.getByRole("status")).toHaveText("Loading history…");
	await expect(pendingChat.locator(".composer-skeleton")).toBeVisible();

	ticketResponse.resolve();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	const chat = ticket.getByRole("tabpanel", { name: "Chat" });
	const loadingPill = chat.getByRole("status").filter({ hasText: "Loading history…" });
	const composerSkeleton = chat.locator(".composer-skeleton");
	workflowResponse.resolve();
	await chat.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await expect(loadingPill).toBeVisible();
	await expect(composerSkeleton).toBeVisible();
	const transcript = chat.getByLabel("Conversation history");
	await expect(transcript).toBeVisible();
	await expect(transcript).toHaveText("");
	await expect(transcript.locator(".skeleton-bar")).toHaveCount(0);
	await expect(loadingPill).toBeVisible();
	const input = chat.getByRole("textbox", { name: "Message", exact: true });
	await expect(input).toHaveCount(0);
	for (const [width, presentation] of [
		[390, "ticket-full-screen"],
		[1280, "ticket-docked"],
	] as const) {
		await page.setViewportSize({ width, height: 900 });
		await expect(ticket).toHaveClass(new RegExp(presentation));
		const [log, composer, pill] = await Promise.all([
			transcript.boundingBox(),
			composerSkeleton.boundingBox(),
			loadingPill.boundingBox(),
		]);
		expect(pill!.y - log!.y).toBeLessThan(24);
		expect(composer!.y).toBeGreaterThanOrEqual(log!.y + log!.height - 1);
	}
	historyResponse.resolve();
	await expect(loadingPill).toHaveCount(0);
	await expect(composerSkeleton).toHaveCount(0);
	await expect(input).toBeVisible();
	await expect(
		transcript.getByText("Planning message 29: implement search with tests.", { exact: true }),
	).toBeVisible();
});

test("an unavailable Agents ticket uses the centred surface", async ({ page }) => {
	await page.setViewportSize({ width: 1024, height: 900 });
	await setup(page);
	await page.route("**/api/tickets/TASK-999", (route) => route.fulfill({ status: 404, json: {} }));
	await page.goto("/settings?view=agents&ticket=TASK-999&tab=chat");
	const ticket = page.getByRole("dialog", { name: "Ticket", exact: true });
	await expect(ticket.getByRole("status")).toHaveText("Ticket unavailable.");
	await expect(ticket).toHaveClass(/ticket-centred/);
	await ticket.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL("/settings?view=agents");
});

test("Agents deep links preserve section and history beside the ticket", async ({ page }) => {
	await page.setViewportSize({ width: 1024, height: 900 });
	await setup(page);
	await page.goto("/settings?view=agents&ticket=TASK-1&tab=details");
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(ticket).toBeVisible();
	await expect(page.locator(".task-agent-catalog")).toBeVisible();
	await expect(page.locator(".provider-metrics-grid")).toHaveCount(0);
	await expect(ticket).toHaveClass(/ticket-centred/);
	await ticket.getByRole("tab", { name: "Chat", exact: true }).click();
	await page.reload();
	await expect(ticket.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.goBack();
	await expect(ticket.getByRole("tab", { name: "Details", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.goForward();
	await expect(ticket.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.keyboard.press("Escape");
	await expect(page).toHaveURL("/settings?view=agents");
});

for (const archived of [false, true]) {
	test(`ticket deep links support reload, closing and history (archived: ${archived})`, async ({ page }) => {
		await setup(page);
		const ticket = {
			id: "TASK-9",
			projectId,
			title: "Linked ticket",
			description: "Linked scope",
			status: "backlog",
			createdAt,
			...(archived ? { archivedAt: createdAt } : {}),
		};
		await page.route("**/api/tickets/TASK-9", (route) => route.fulfill({ json: ticket }));
		await page.route("**/api/tickets/TASK-9/workflow", (route) =>
			route.fulfill({ json: { ticketId: ticket.id, phase: "planning", state: "idle", mergeAttempts: 0 } }),
		);
		await page.goto(`${boardPath}?ticket=TASK-9`);
		const modal = page.getByRole("dialog", { name: "TASK-9" });
		await expect(modal).toBeVisible();
		await expect(modal.getByRole("tab", { name: "Details" })).toHaveAttribute("aria-selected", "true");
		if (archived) {
			await expect(modal.getByText("Archived · Read only")).toBeVisible();
			await expect(modal.getByRole("button", { name: /^Edit title:/ })).toHaveCount(0);
			await expect(modal.getByRole("group", { name: "Description" }).getByText("Linked scope")).toBeVisible();
			await expect(modal.getByRole("group", { name: "Edit description" })).toHaveCount(0);
			await expect(modal.getByRole("combobox", { name: "Status", exact: true })).toHaveCount(0);
			await expect(modal.getByRole("button", { name: "Ticket actions" })).toBeDisabled();
			await expect(modal.getByText("Utilities are available for unarchived tickets in progress.")).toHaveCount(0);
			await expect(modal.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
		}
		await page.reload();
		await expect(modal).toBeVisible();
		await modal.getByRole("button", { name: "Close ticket" }).click();
		await expect(page).toHaveURL(boardPath);
		await expect(modal).toHaveCount(0);
		await page.goForward();
		await expect(modal).toBeVisible();
		await page.goBack();
		await expect(modal).toHaveCount(0);
		await page.goto(`${boardPath}?ticket=TASK-9`);
		await expect(modal).toBeVisible();
		await modal.getByRole("button", { name: "Close ticket" }).click();
		await page.route("**/api/tickets/TASK-9", (route) => route.fulfill({ json: { ...ticket, projectId: null } }));
		await expect(page).toHaveURL(boardPath);
		await page.goto(`${boardPath}?ticket=TASK-9`);
		await expect(modal).toBeVisible();
		await modal.getByRole("button", { name: "Close ticket" }).click();
		await expect(page).toHaveURL(boardPath);
		await page.goto(`${boardPath}?ticket=TASK-999`);
		await expect(page.getByRole("alert")).toContainText("Ticket unavailable.");
	});
}

test("archived ticket chat retains history and disables input and execution", async ({ page }) => {
	await setup(page, false, true, false, false, true);
	await page.route("**/api/tickets/TASK-9", (route) =>
		route.fulfill({
			json: {
				id: "TASK-9",
				projectId,
				title: "Archived history",
				description: "Scope",
				status: "in-progress",
				createdAt,
				archivedAt: createdAt,
			},
		}),
	);
	await page.route("**/api/tickets/TASK-9/workflow", (route) =>
		route.fulfill({
			json: {
				ticketId: "TASK-9",
				phase: "planning",
				state: "idle",
				mergeAttempts: 0,
				plannerId: "123e4567-e89b-42d3-a456-426614174010",
				plan: { revision: 1, text: "Plan history" },
			},
		}),
	);
	await page.goto(`${boardPath}?ticket=TASK-9`);
	const modal = page.getByRole("dialog", { name: "TASK-9" });
	await modal.getByRole("button", { name: "Attempt 1", exact: true }).click();
	await expect(modal.getByRole("tab", { name: "Chat", exact: true })).toHaveAttribute("aria-selected", "true");
	await expect(modal.getByText("Planning message 0: implement search with tests.", { exact: true })).toBeAttached();
	await expect(modal.getByLabel("Message", { exact: true })).toHaveCount(0);
	const ring = modal.getByRole("button", { name: "Context window" });
	await ring.focus();
	await expect(modal.getByRole("tooltip")).toContainText("32,000 of 64,000 tokens");
	await expect(modal.getByRole("tooltip")).toContainText("50% used");
	await expect(ring.locator("circle").nth(1)).toHaveAttribute("stroke-dasharray", "50 100");
	const performance = modal.getByRole("button", { name: "Inference speed: 20.0 tokens/s", exact: true });
	await expect(performance).toBeVisible();
	await performance.focus();
	await expect(modal.getByRole("tooltip")).toContainText("Effective rate:20.0 tokens/s");
	await performance.press("Escape");
	await expect(modal).toBeVisible();
	await expect(modal.getByRole("button", { name: "Interrupt", exact: true })).toHaveCount(0);
	await expect(modal.getByRole("button", { name: "Approve plan", exact: true })).toHaveCount(0);
	await modal.getByRole("tab", { name: "Details" }).click();
	for (const select of await modal.getByRole("combobox").all()) {
		const label = await select.getAttribute("aria-label");
		if (label === "Add epic" || label === "Change epic") await expect(select).toBeEnabled();
		else await expect(select).toBeDisabled();
	}
	await modal.getByRole("tab", { name: "Cost" }).click();
	await expect(modal.getByRole("tabpanel", { name: "Cost" })).toBeVisible();
});

for (const width of [390, 820, 1280]) {
	test(`ticket chat toasts follow the complete composer at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const fixture = await setup(page, false, true);
		await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
		await page.getByRole("tab", { name: "Chat", exact: true }).click();
		await page.getByRole("button", { name: "Attempt 1", exact: true }).click();
		void fixture;
		await page.route("**/messages", (route) =>
			route.fulfill({ status: 503, json: { error: "agent-unavailable" } }),
		);
		await page.getByLabel("Message", { exact: true }).fill("Retain this draft");
		await page.getByRole("button", { name: "Send message", exact: true }).click();
		await expect(page.getByRole("alert")).toBeVisible();
		await expectToastPlacement(page, width, 900);
		const grownDraft = "Retain this draft" + "\nMore detail".repeat(6);
		await page.getByLabel("Message", { exact: true }).fill(grownDraft);
		await expectToastPlacement(page, width, 900);
		await page.evaluate(() => {
			Object.defineProperty(window.visualViewport!, "height", { configurable: true, value: 480 });
			window.visualViewport!.dispatchEvent(new Event("resize"));
		});
		await expectToastPlacement(page, width, 480);
		await page.emulateMedia({ reducedMotion: "reduce" });
		await expect(page.locator(".forge-toast-sweep")).toHaveCSS("animation-name", "none");
		await expect(page.getByLabel("Message", { exact: true })).toHaveValue(grownDraft);
	});
}

for (const width of [1440, 2000]) {
	test(`home content keeps the board max width when a ticket docks at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await setup(page);
		await page.goto("/");
		const content = page.locator(".tasks-view.active-tasks-view");
		await expect(content).toBeVisible();
		const closed = (await content.boundingBox())!;
		expect(closed.width).toBeLessThanOrEqual(1376);
		await page.goto("/?ticket=TASK-1");
		const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
		await expect(ticket).toBeVisible();
		const settled = page.locator("main");
		await settled.evaluate((element) =>
			Promise.all(element.getAnimations().map((animation) => animation.finished)),
		);
		const rect = (await ticket.boundingBox())!;
		expect(rect).toMatchObject({ width: 580 });
		expect(rect.x).toBe(width - 580);
		const docked = (await content.boundingBox())!;
		expect(docked.width).toBeLessThanOrEqual(1376);
		expect(docked.width).toBe(Math.min(closed.width, width - 580));
		expect(docked.width).toBeLessThanOrEqual(closed.width);
		if (width - 580 >= 1376) expect(docked.width).toBe(closed.width);
		await ticket.getByRole("button", { name: "Close ticket", exact: true }).click();
		await expect(ticket).toHaveCount(0);
		await settled.evaluate((element) =>
			Promise.all(element.getAnimations().map((animation) => animation.finished)),
		);
		expect((await content.boundingBox())!.width).toBe(closed.width);
	});
}

test("home groups active work by status across projects and keeps the ready queue in scheduler order", async ({
	page,
}) => {
	const now = Date.parse(createdAt);
	await page.clock.install({ time: now });
	const live = await mockLiveUpdates(page);
	const fixture = await setup(page);
	const otherProjectId = "123e4567-e89b-42d3-a456-426614174001";
	const completedDaysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
	fixture.epics.push(
		{ id: "EPIC-1", projectId, title: "Shared epic", description: "", createdAt },
		{ id: "EPIC-2", projectId: otherProjectId, title: "Other epic", description: "", createdAt },
		{ id: "EPIC-3", projectId, title: "Alpha epic", description: "", createdAt },
		{ id: "EPIC-4", projectId, title: "Beta epic", description: "", createdAt },
	);
	const tickets = fixture.tickets();
	tickets[0]!.status = "in-progress";
	tickets[0]!.epicId = "EPIC-1";
	tickets[0]!.needsAttention = true;
	tickets[1]!.status = "in-progress";
	tickets[1]!.epicId = "EPIC-1";
	tickets.push(
		{
			id: "TASK-3",
			projectId: otherProjectId,
			title: "Unassigned work",
			description: "",
			status: "in-progress",
			agentStatus: "working",
			createdAt,
		},
		{ id: "TASK-4", projectId, epicId: "EPIC-3", title: "A1 ready", description: "", status: "todo", createdAt },
		{ id: "TASK-5", projectId, epicId: "EPIC-4", title: "B1 ready", description: "", status: "todo", createdAt },
		{ id: "TASK-6", projectId, epicId: "EPIC-3", title: "A2 ready", description: "", status: "todo", createdAt },
		{ id: "TASK-7", projectId, title: "Backlog work", description: "", status: "backlog", createdAt },
		{ id: "TASK-8", projectId, title: "Done work", description: "", status: "done", createdAt },
		{
			id: "TASK-9",
			projectId,
			epicId: "EPIC-3",
			title: "Archived work",
			description: "",
			status: "in-progress",
			createdAt,
			archivedAt: createdAt,
		},
		{
			id: "TASK-10",
			projectId: projectId,
			title: "Completed now",
			description: "",
			status: "done",
			createdAt,
			completedAt: createdAt,
		},
		{
			id: "TASK-11",
			projectId: otherProjectId,
			title: "Completed yesterday",
			description: "",
			status: "done",
			createdAt,
			completedAt: completedDaysAgo(1),
		},
		{
			id: "TASK-12",
			projectId: projectId,
			title: "Simultaneous first",
			description: "",
			status: "done",
			createdAt,
			completedAt: completedDaysAgo(2),
		},
		{
			id: "TASK-13",
			projectId: projectId,
			title: "Simultaneous second",
			description: "",
			status: "done",
			createdAt,
			completedAt: completedDaysAgo(2),
		},
		{
			id: "TASK-14",
			projectId: projectId,
			title: "Exact cutoff",
			description: "",
			status: "done",
			createdAt,
			completedAt: completedDaysAgo(7),
		},
		{
			id: "TASK-16",
			projectId: projectId,
			title: "Future completion",
			description: "",
			status: "done",
			createdAt,
			completedAt: new Date(now + 86_400_000).toISOString(),
		},
		{
			id: "TASK-17",
			projectId: projectId,
			title: "Expired completion",
			description: "",
			status: "done",
			createdAt,
			completedAt: completedDaysAgo(8),
		},
		{
			id: "TASK-18",
			projectId: projectId,
			title: "Archived completion",
			description: "",
			status: "done",
			createdAt,
			completedAt: completedDaysAgo(1),
			archivedAt: createdAt,
		},
	);
	await page.goto("/");
	await live("board");
	const inProgress = page.getByRole("region", { name: "In progress", exact: true });
	const ready = page.getByRole("region", { name: "Ready for development", exact: true });
	const done = page.getByRole("region", { name: "Done", exact: true });
	const active = page.getByRole("region", { name: "Active tasks", exact: true });
	await expect(active.getByRole("heading")).toHaveText(["In progress", "Ready for development", "Done"]);
	await expect(active.getByRole("table")).toHaveCount(3);
	await expect(inProgress.getByRole("table", { name: "In progress", exact: true })).toBeVisible();
	await expect(ready.getByRole("table", { name: "Ready for development", exact: true })).toBeVisible();
	await expect(done.getByRole("table", { name: "Done", exact: true })).toBeVisible();
	expect(await rowLabels(inProgress)).toEqual(["TASK-1 First task", "TASK-3 Unassigned work", "TASK-2 Second task"]);
	expect(await rowLabels(ready)).toEqual(["TASK-4 A1 ready", "TASK-5 B1 ready", "TASK-6 A2 ready"]);
	// Done spans projects, lists newest completions first and retains saved order for equal times.
	expect(await rowLabels(done)).toEqual([
		"TASK-10 Completed now",
		"TASK-11 Completed yesterday",
		"TASK-12 Simultaneous first",
		"TASK-13 Simultaneous second",
	]);
	for (const id of ["TASK-7", "TASK-8", "TASK-9", "TASK-14", "TASK-16", "TASK-17", "TASK-18"])
		await expect(page.locator("button.backlog-open", { hasText: id })).toHaveCount(0);
});

test("the home Done section ages a completion out without a reload and keeps its open details", async ({ page }) => {
	const now = Date.parse(createdAt);
	await page.clock.install({ time: now });
	const live = await mockLiveUpdates(page);
	const fixture = await setup(page);
	const tickets = fixture.tickets();
	Object.assign(tickets[0]!, { status: "in-progress" });
	let reads = 0;
	page.on("request", (request) => {
		if (new URL(request.url()).pathname === "/api/tickets") reads++;
	});
	await page.goto("/");
	const done = page.getByRole("region", { name: "Done", exact: true });
	await expect(done.getByRole("table")).toHaveCount(0);
	await expect(done.locator(".kanban-empty")).toHaveText("No tickets completed in the past 7 days.");
	// Forge records the completion and publishes the board update.
	Object.assign(tickets[0]!, {
		status: "done",
		completedAt: new Date(now - 604_800_000 + 60_000).toISOString(),
	});
	await live("board");
	await expect(done.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	await expect(done.locator(".kanban-empty")).toHaveCount(0);
	await done.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(dialog).toBeVisible();
	const before = reads;
	// The completion reaches exactly seven days old while Overview stays open.
	await page.clock.fastForward(60_000);
	await expect(done.getByRole("table")).toHaveCount(0);
	await expect(done.locator(".kanban-empty")).toHaveText("No tickets completed in the past 7 days.");
	await expect(dialog).toBeVisible();
	expect(reads).toBe(before);
});

test("home Overview caps Done at ten newest eligible completions", async ({ page }) => {
	const now = Date.parse(createdAt);
	await page.clock.install({ time: now });
	const live = await mockLiveUpdates(page);
	const fixture = await setup(page);
	const otherProjectId = "123e4567-e89b-42d3-a456-426614174001";
	const completedHoursAgo = (hours: number) => new Date(now - hours * 3_600_000).toISOString();
	const tickets = fixture.tickets();
	const doneTicket = (id: string, title: string, projectId: string, completedAt?: string, archivedAt?: string) => ({
		id,
		projectId,
		title,
		description: "",
		status: "done",
		createdAt,
		completedAt,
		archivedAt,
	});
	// Eligible completions arrive across two projects in nonchronological input order.
	tickets.push(
		doneTicket("TASK-3", "Five hours", otherProjectId, completedHoursAgo(5)),
		doneTicket("TASK-4", "One hour", projectId, completedHoursAgo(1)),
		doneTicket("TASK-5", "Four hours", projectId, completedHoursAgo(4)),
		doneTicket("TASK-6", "Tied first", otherProjectId, completedHoursAgo(10)),
		doneTicket("TASK-7", "Nine hours", projectId, completedHoursAgo(9)),
		doneTicket("TASK-8", "Tied second", projectId, completedHoursAgo(10)),
		doneTicket("TASK-9", "Six hours", otherProjectId, completedHoursAgo(6)),
		doneTicket("TASK-10", "Three hours", projectId, completedHoursAgo(3)),
		doneTicket("TASK-11", "Seven hours", otherProjectId, completedHoursAgo(7)),
		doneTicket("TASK-12", "Two hours", projectId, completedHoursAgo(2)),
		doneTicket("TASK-13", "Eight hours", otherProjectId, completedHoursAgo(8)),
		doneTicket("TASK-14", "Eleven hours", projectId, completedHoursAgo(11)),
		doneTicket("TASK-15", "Exact cutoff", otherProjectId, new Date(now - 604_800_000).toISOString()),
		doneTicket("TASK-16", "Future completion", projectId, new Date(now + 86_400_000).toISOString()),
		doneTicket("TASK-17", "Archived completion", projectId, completedHoursAgo(1), createdAt),
	);
	await page.goto("/");
	await live("board");
	const done = page.getByRole("region", { name: "Done", exact: true });
	// The cap keeps the ten newest completions; the tie at the cutoff keeps input order.
	await expect(await rowLabels(done)).toEqual([
		"TASK-4 One hour",
		"TASK-12 Two hours",
		"TASK-10 Three hours",
		"TASK-5 Four hours",
		"TASK-3 Five hours",
		"TASK-9 Six hours",
		"TASK-11 Seven hours",
		"TASK-13 Eight hours",
		"TASK-7 Nine hours",
		"TASK-6 Tied first",
	]);
	// A newer completion arrives live and displaces the oldest visible row.
	Object.assign(tickets[0]!, { status: "done", completedAt: new Date(now).toISOString() });
	await live("board");
	await expect
		.poll(async () => rowLabels(done))
		.toEqual([
			"TASK-1 First task",
			"TASK-4 One hour",
			"TASK-12 Two hours",
			"TASK-10 Three hours",
			"TASK-5 Four hours",
			"TASK-3 Five hours",
			"TASK-9 Six hours",
			"TASK-11 Seven hours",
			"TASK-13 Eight hours",
			"TASK-7 Nine hours",
		]);
	// The global Board is not capped and shows every eligible completion.
	await page.goto("/board");
	const column = page.getByRole("region", { name: "Done", exact: true });
	await expect(column.locator(".ticket-card")).toHaveCount(13);
	await expect(column.getByText("Tied second", { exact: true })).toBeAttached();
	await expect(column.getByText("Eleven hours", { exact: true })).toBeAttached();
});

test("home Board reorders the global Ready queue across projects within a priority", async ({ page }) => {
	const fixture = await setup(page);
	const otherProject = "123e4567-e89b-42d3-a456-426614174001";
	const tickets = fixture.tickets();
	Object.assign(tickets[0]!, { status: "todo", priority: "P3" });
	Object.assign(tickets[1]!, { status: "todo", priority: "P3", projectId: otherProject });
	tickets.push({
		id: "TASK-3",
		projectId,
		title: "Urgent",
		description: "",
		status: "todo",
		priority: "P1",
		createdAt,
	});
	await page.goto("/");
	await expect(page.getByRole("tab", { name: "Overview", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.getByRole("tab", { name: "Board", exact: true }).click();
	await expect(page).toHaveURL("/board");
	const ready = page.getByRole("region", { name: "Ready for development", exact: true });
	const cards = ready.locator(".ticket-card");
	await expect(cards).toHaveText([/Urgent/, /First task.*Forge/, /Second task.*Reference repo/]);
	const target = (await cards.nth(1).boundingBox())!;
	const moved = page.waitForRequest((request) => request.url().endsWith("/tickets/TASK-2/move"));
	await ready.getByRole("button", { name: "Drag TASK-2", exact: true }).hover();
	await page.mouse.down();
	await page.mouse.move(target.x + 60, target.y + 4, { steps: 8 });
	await expect(ready.locator(".ticket-drop-placeholder")).toBeVisible();
	await page.mouse.up();
	expect((await moved).postDataJSON()).toEqual({ status: "todo", beforeId: "TASK-1", scope: "global" });
	await expect(cards).toHaveText([/Urgent/, /Second task/, /First task/]);
	expect(fixture.tickets().find((ticket) => ticket.id === "TASK-2")?.projectId).toBe(otherProject);
	await page.reload();
	await expect(cards).toHaveText([/Urgent/, /Second task/, /First task/]);
	await cards.nth(1).getByRole("button", { name: "TASK-2 Second task", exact: true }).click();
	const details = page.getByRole("dialog", { name: "TASK-2", exact: true });
	await details.getByRole("button", { name: "Close ticket", exact: true }).click();
	await expect(page).toHaveURL("/board");
	await page.getByRole("tab", { name: "Overview", exact: true }).click();
	await expect(
		page.getByRole("table", { name: "Ready for development", exact: true }).getByRole("button"),
	).toHaveText([/TASK-3/, /TASK-2/, /TASK-1/]);
	await page.goBack();
	await expect(page.getByRole("tab", { name: "Board", exact: true })).toHaveAttribute("aria-selected", "true");
});

test("home shows only parent ticket rows even when tickets have saved subtasks", async ({ page }) => {
	const live = await mockLiveUpdates(page);
	const fixture = await setup(page);
	const tickets = fixture.tickets();
	tickets[0]!.status = "in-progress";
	tickets[0]!.subtaskProgress = {
		titles: ["Read the plan", "Patch the store", "Cover regressions"],
		completedCount: 1,
		currentState: "running",
	};
	tickets[1]!.status = "todo";
	tickets[1]!.subtaskProgress = tickets[0]!.subtaskProgress;
	await page.goto("/");
	await live("board");
	const inProgress = page.getByRole("table", { name: "In progress", exact: true });
	const ready = page.getByRole("table", { name: "Ready for development", exact: true });
	await expect(inProgress.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	await expect(ready.getByRole("button", { name: "TASK-2 Second task", exact: true })).toBeVisible();
	await expect(inProgress.getByRole("row")).toHaveCount(1);
	await expect(ready.getByRole("row")).toHaveCount(1);
});

test("home queue updates live and a failed background read keeps the last successful rows", async ({ page }) => {
	const live = await mockLiveUpdates(page);
	const fixture = await setup(page);
	await page.goto("/");
	const inProgress = page.getByRole("region", { name: "In progress", exact: true });
	await expect(inProgress).toContainText("No tickets in progress.");
	fixture.tickets()[0]!.status = "in-progress";
	await live("board");
	await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	fixture.failLists(true);
	await live("board");
	await expect(page.getByRole("button", { name: "TASK-1 First task", exact: true })).toBeVisible();
	fixture.failLists(false);
	fixture.setTitle("Recovered from the failed read");
	await live("board");
	await expect(
		page.getByRole("button", { name: "TASK-1 Recovered from the failed read", exact: true }),
	).toBeVisible();
});

test("home weekly limit stays in place between tabs on a phone", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 800 });
	await setup(page);
	await page.goto("/");
	const bar = page.locator(".board-weekly-limit").filter({ hasText: "Unavailable" });
	const dimensions = () =>
		bar.evaluate((element) => {
			const { x, width } = element.getBoundingClientRect();
			return { x, width };
		});
	const overview = await dimensions();
	expect(overview.width).toBeGreaterThan(0);
	await page.getByRole("tab", { name: "Board", exact: true }).click();
	await expect.poll(dimensions).toEqual(overview);
});

test("home exposes global board controls and weekly usage", async ({ page }) => {
	await setup(page);
	await page.goto("/");
	const actions = page.getByRole("group", { name: "Board actions", exact: true });
	await expect(actions.getByRole("button", { name: "Board settings", exact: true })).toBeVisible();
	await expect(actions.getByRole("button", { name: "Pause new tickets", exact: true })).toBeVisible();
	await expect(actions.getByRole("button", { name: "Create ticket", exact: true })).toBeVisible();
	await expect(actions.getByRole("button", { name: "Create epic", exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "Filters", exact: true })).toHaveCount(0);
	// Without the costs API the weekly bar reports that usage is unavailable.
	await expect(page.locator(".board-weekly-limit")).toContainText("Unavailable");
	await actions.getByRole("button", { name: "Pause new tickets", exact: true }).click();
	await expect(actions.getByRole("button", { name: "Resume ticket dispatch", exact: true })).toBeVisible();
	// The paused scheduler state carries across routes.
	await page.goto(boardPath);
	await expect(
		page
			.getByRole("group", { name: "Board actions", exact: true })
			.getByRole("button", { name: "Resume ticket dispatch", exact: true }),
	).toBeVisible();
	await page.route("**/api/costs", (route) =>
		route.fulfill({
			json: {
				limits: {
					windows: [
						{ bucketId: "codex", bucket: "openai", usedPercent: 42, minutes: 10080, resetsAt: createdAt },
					],
				},
			},
		}),
	);
	await page.goto("/");
	await expect(page.locator(".board-weekly-limit")).toContainText("58% remaining");
	await page.getByRole("button", { name: "Board settings", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Board settings", exact: true });
	await expect(dialog).toBeVisible();
	await expect(dialog.getByLabel("Required merge check")).toHaveCount(0);
	await expect(dialog.getByRole("button", { name: "Stop all agents", exact: true })).toBeVisible();
	await dialog.getByRole("button", { name: "Close board settings", exact: true }).click();
	await expect(dialog).toBeHidden();
});

for (const homePath of ["/", "/board"]) {
	test(`home ticket creation on ${homePath} requires an explicit project and posts its id`, async ({ page }) => {
		const fixture = await setup(page);
		let ticketPosts = 0;
		await page.route(
			(url) => url.pathname === "/api/tickets",
			async (route) => {
				if (route.request().method() === "POST") ticketPosts++;
				return route.fallback();
			},
		);
		await page.goto(homePath);
		const actions = page.getByRole("group", { name: "Board actions", exact: true });
		await expect(actions.getByRole("button", { name: "Create epic", exact: true })).toBeVisible();
		const create = actions.getByRole("button", { name: "Create ticket", exact: true });
		await expect(create).toBeVisible();
		await create.click();
		const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
		await expect(dialog).toBeVisible();
		const project = dialog.getByRole("combobox", { name: "Project", exact: true });
		const priority = dialog.getByRole("combobox", { name: "Priority", exact: true });
		const epic = dialog.getByRole("combobox", { name: "Epic", exact: true });
		const dependencies = dialog.getByRole("button", { name: "Dependencies", exact: true });
		await expect(dialog.getByText("Project *")).toBeVisible();
		await expect(project).toContainText("Select a project");
		expect((await project.boundingBox())!.y).toBeLessThan((await priority.boundingBox())!.y);
		await expect(epic).toBeDisabled();
		await expect(dependencies).toBeDisabled();
		await dialog.getByLabel("Title", { exact: true }).fill("Home scoped ticket");
		await dialog.getByRole("button", { name: "Create", exact: true }).click();
		await expect(
			page.getByRole("alert").filter({ hasText: "Select a project before creating a ticket." }),
		).toBeVisible();
		expect(ticketPosts).toBe(0);
		await project.press("ArrowDown");
		await project.press("ArrowDown");
		await project.press("Enter");
		await expectDropdownValue(project, referenceProjectId);
		await expect(epic).toBeEnabled();
		await expect(dependencies).toBeEnabled();
		fixture.failSaves(true);
		await dialog.getByRole("button", { name: "Create", exact: true }).click();
		await expect(page.getByRole("alert").filter({ hasText: "Tickets are unavailable" })).toBeVisible();
		await expect(dialog.getByLabel("Title", { exact: true })).toHaveValue("Home scoped ticket");
		fixture.failSaves(false);
		const posted = page.waitForRequest(
			(request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/tickets",
		);
		await dialog.getByRole("button", { name: "Create", exact: true }).click();
		expect((await posted).postDataJSON()).toEqual({
			title: "Home scoped ticket",
			description: "",
			projectId: referenceProjectId,
			epicId: null,
			priority: "P3",
		});
		await expect(dialog).toBeHidden();
		expect(
			fixture.tickets().some((ticket) => ticket.id === "TASK-3" && ticket.projectId === referenceProjectId),
		).toBe(true);
	});
}

test("switching the project in a home ticket draft clears epic and dependency selections", async ({ page }) => {
	const fixture = await setup(page);
	fixture.epics.push({ id: "EPIC-1", projectId, title: "First milestone", description: "", createdAt });
	await page.goto("/");
	await page
		.getByRole("group", { name: "Board actions", exact: true })
		.getByRole("button", { name: "Create ticket", exact: true })
		.click();
	const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
	const project = dialog.getByRole("combobox", { name: "Project", exact: true });
	const epic = dialog.getByRole("combobox", { name: "Epic", exact: true });
	const dependencies = dialog.getByRole("button", { name: "Dependencies", exact: true });
	await expect(project).toBeEnabled();
	await project.press("ArrowDown");
	await project.press("Enter");
	await expectDropdownValue(project, projectId);
	await expect(epic).toBeEnabled();
	await chooseDropdown(epic, "EPIC-1");
	await expectDropdownValue(epic, "EPIC-1");
	await dependencies.press("Enter");
	const task1 = dialog.getByRole("checkbox", { name: /^TASK-1 ·/ });
	await expect(task1).toBeVisible();
	await task1.check();
	await expect(dependencies).toContainText("TASK-1");
	await dialog.getByLabel("Title", { exact: true }).fill("Switched draft");
	await project.press("ArrowDown");
	await project.press("ArrowDown");
	await project.press("Enter");
	await expectDropdownValue(project, referenceProjectId);
	await expect(epic).toHaveText("No epic");
	await expect(dependencies).toContainText("Select dependencies");
	const posted = page.waitForRequest(
		(request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/tickets",
	);
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	const body = (await posted).postDataJSON();
	expect(body.title).toBe("Switched draft");
	expect(body.projectId).toBe(referenceProjectId);
	expect(body.epicId).toBeNull();
	expect(body).not.toHaveProperty("dependencyIds");
	await expect(dialog).toBeHidden();
});

for (const homePath of ["/", "/board"]) {
	test(`home epic creation on ${homePath} requires a project and opens the new epic`, async ({ page }) => {
		await setup(page);
		let epicPosts = 0;
		await page.route(
			(url) => url.pathname === "/api/epics",
			async (route) => {
				if (route.request().method() === "POST") epicPosts++;
				return route.fallback();
			},
		);
		await page.goto(homePath);
		await page
			.getByRole("group", { name: "Board actions", exact: true })
			.getByRole("button", { name: "Create epic", exact: true })
			.click();
		const dialog = page.getByRole("dialog", { name: "Create epic", exact: true });
		const project = dialog.getByRole("combobox", { name: "Project", exact: true });
		await expect(project).toHaveCount(1);
		await expect(project).toBeEnabled();
		await dialog.getByLabel("Title", { exact: true }).fill("Home milestone");
		await dialog.getByRole("button", { name: "Create", exact: true }).click();
		await expect(page.getByRole("alert").filter({ hasText: "Select a project" })).toBeVisible();
		expect(epicPosts).toBe(0);
		await project.press("ArrowDown");
		await project.press("ArrowDown");
		await project.press("Enter");
		await expectDropdownValue(project, referenceProjectId);
		const posted = page.waitForRequest(
			(request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/epics",
		);
		await dialog.getByRole("button", { name: "Create", exact: true }).click();
		const body = (await posted).postDataJSON();
		expect(body.projectId).toBe(referenceProjectId);
		expect(body.title).toBe("Home milestone");
		expect(epicPosts).toBe(1);
		await expect(page.getByRole("dialog", { name: "EPIC-1", exact: true })).toBeVisible();
		await expect(page).toHaveURL(`${homePath}?epic=EPIC-1`);
		await page
			.getByRole("dialog", { name: "EPIC-1", exact: true })
			.getByRole("button", { name: "Close epic", exact: true })
			.click();
		expect(new URL(page.url()).pathname).toBe(homePath);
		expect(new URL(page.url()).searchParams.get("epic")).toBeNull();
	});
}

test("home epic children preselect the epic and the home toolbars stay labeled on a phone", async ({ page }) => {
	const fixture = await setup(page);
	fixture.epics.push({ id: "EPIC-1", projectId, title: "First milestone", description: "", createdAt });
	await page.goto("/board?epic=EPIC-1");
	const epic = page.getByRole("dialog", { name: "EPIC-1", exact: true });
	await expect(epic).toBeVisible();
	await epic.getByRole("button", { name: "Create ticket", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
	await expect(dialog.getByRole("combobox", { name: "Project", exact: true })).toHaveCount(0);
	const epicField = dialog.getByRole("combobox", { name: "Epic", exact: true });
	await expectDropdownValue(epicField, "EPIC-1");
	await dialog.getByLabel("Title", { exact: true }).fill("Epic child");
	const posted = page.waitForRequest(
		(request) => request.method() === "POST" && new URL(request.url()).pathname === "/api/tickets",
	);
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	expect((await posted).postDataJSON()).toMatchObject({ projectId, epicId: "EPIC-1", title: "Epic child" });
	await expect(dialog).toBeHidden();
	await page.goto("/?epic=EPIC-1");
	const overview = page.getByRole("dialog", { name: "EPIC-1", exact: true });
	await expect(overview).toBeVisible();
	await expect(overview.getByRole("button", { name: "Create ticket", exact: true })).toHaveCount(0);
	await overview.getByRole("button", { name: "Close epic", exact: true }).click();
	await page.emulateMedia({ reducedMotion: "reduce" });
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/");
	const actions = page.getByRole("group", { name: "Board actions", exact: true });
	await expect
		.poll(() => actions.getByRole("button", { name: "Create ticket", exact: true }).innerText())
		.toBe("Create ticket");
	await expect
		.poll(() => actions.getByRole("button", { name: "Create epic", exact: true }).innerText())
		.toBe("Create epic");
	await page.goto("/board");
	const boardActions = page.getByRole("group", { name: "Board actions", exact: true });
	await expect
		.poll(() => boardActions.getByRole("button", { name: "Create ticket", exact: true }).innerText())
		.toBe("Create ticket");
	await expect
		.poll(() => boardActions.getByRole("button", { name: "Create epic", exact: true }).innerText())
		.toBe("Create epic");
});

test("home ticket creation covers project load failure, empty projects and the draft guard", async ({ page }) => {
	let mode: "fail" | "ok" | "empty" = "fail";
	let ticketPosts = 0;
	await setup(page);
	await page.route("**/api/projects", (route) => {
		if (mode === "fail") return route.fulfill({ status: 503, json: { error: "projects-unavailable" } });
		if (mode === "empty") return route.fulfill({ json: [] });
		return route.fallback();
	});
	await page.route(
		(url) => url.pathname === "/api/tickets",
		async (route) => {
			if (route.request().method() === "POST") ticketPosts++;
			return route.fallback();
		},
	);
	await page.goto("/");
	const create = page
		.getByRole("group", { name: "Board actions", exact: true })
		.getByRole("button", { name: "Create ticket", exact: true });
	await create.click();
	const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
	const project = dialog.getByRole("combobox", { name: "Project", exact: true });
	await expect(page.getByRole("alert").filter({ hasText: "Could not load projects." })).toBeVisible();
	await expect(project).toBeDisabled();
	mode = "ok";
	await dialog.getByRole("button", { name: "Retry loading projects", exact: true }).click();
	await expect(project).toBeEnabled();
	await expect(project).toContainText("Select a project");
	await project.press("ArrowDown");
	await project.press("ArrowDown");
	await project.press("Enter");
	await expectDropdownValue(project, referenceProjectId);
	const guard = page.getByRole("dialog", { name: "Unsaved changes" });
	await page.goBack();
	await expect(guard).toBeVisible();
	await guard.getByRole("button", { name: "Keep editing", exact: true }).click();
	await expect(guard).toBeHidden();
	await expect(dialog).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(guard).toBeVisible();
	await guard.getByRole("button", { name: "Discard changes", exact: true }).click();
	await expect(guard).toBeHidden();
	await expect(dialog).toHaveCount(0);
	await expect(page).toHaveURL("/");
	await expect(create).toBeFocused();
	mode = "empty";
	await page.reload();
	await create.click();
	await expect(dialog.getByRole("combobox", { name: "Project", exact: true })).toContainText("No projects available");
	await expect(dialog.getByRole("combobox", { name: "Project", exact: true })).toBeDisabled();
	await dialog.getByLabel("Title", { exact: true }).fill("Orphan ticket");
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	await expect(
		page.getByRole("alert").filter({ hasText: "Select a project before creating a ticket." }),
	).toBeVisible();
	expect(ticketPosts).toBe(0);
	await expect(dialog).toBeVisible();
});

test("home ticket and epic links support direct load, reload, and history", async ({ page }) => {
	const fixture = await setup(page);
	fixture.tickets()[0]!.status = "in-progress";
	fixture.tickets()[0]!.epicId = "EPIC-1";
	fixture.epics.push({ id: "EPIC-1", projectId, title: "Shared epic", description: "", createdAt });
	await page.goto("/?ticket=TASK-1");
	const dialog = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(dialog).toBeVisible();
	await page.reload();
	await expect(dialog).toBeVisible();
	// Desktop docks the details beside the grid while a phone fills the screen.
	await expect(page.locator("main.ticket-docked-layout")).toHaveCount(1);
	expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(false);
	await page.setViewportSize({ width: 390, height: 800 });
	await expect(page.locator("main.ticket-docked-layout")).toHaveCount(0);
	expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(true);
	await page.setViewportSize({ width: 1280, height: 900 });
	await dialog.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL("/");
	// A row link pushes a history entry that Back reopens and Forward leaves.
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	await expect(page).toHaveURL(/\/\?ticket=TASK-1/);
	await page.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL("/");
	await page.goForward();
	await expect(dialog).toBeVisible();
	await page.goBack();
	await expect(dialog).toBeHidden();
	await page.goto("/?epic=EPIC-1");
	const epic = page.getByRole("dialog", { name: "EPIC-1", exact: true });
	await expect(epic).toBeVisible();
	await epic.getByRole("button", { name: "Close epic", exact: true }).click();
	await expect(page).toHaveURL("/");
});

test("bare legacy task and backlog links open the global home", async ({ page }) => {
	await setup(page);
	await page.goto("/tasks");
	await expect(page).toHaveURL("/");
	await expect(page.getByRole("region", { name: "In progress", exact: true })).toBeVisible();
	await page.goto("/backlog");
	await expect(page).toHaveURL("/");
	// Legacy links that name a ticket keep their existing resolution.
	await page.goto("/tasks?ticket=TASK-2");
	await expect(page).toHaveURL(new RegExp(`${backlogPath}\\?ticket=TASK-2(&tab=[a-z]+)?$`));
	await expect(page.getByRole("dialog", { name: "TASK-2", exact: true })).toBeVisible();
});

test("dependency dropdown filters candidates, saves on change, and retains existing selections", async ({ page }) => {
	const fixture = await setup(page, true);
	const tickets = fixture.tickets();
	tickets[0]!.status = "done";
	tickets[1]!.archivedAt = createdAt;
	tickets[2]!.projectId = "123e4567-e89b-42d3-a456-426614174001";
	await page.reload();
	await page.getByRole("button", { name: "Create ticket", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Create ticket", exact: true });
	const trigger = dialog.getByRole("button", { name: "Dependencies", exact: true });
	const epic = dialog.getByRole("combobox", { name: "Epic", exact: true });
	expect((await trigger.boundingBox())!.width).toBeCloseTo((await epic.boundingBox())!.width);
	const search = dialog.getByLabel("Search dependencies", { exact: true });
	await expect(search).toBeHidden();
	await trigger.press("Enter");
	await expect(search).toBeFocused();
	await expect(dialog.getByRole("group", { name: "Matching tickets" }).getByRole("checkbox")).toHaveCount(50);
	await expect(dialog.getByRole("status").filter({ hasText: "Showing 50 of 57" })).toBeVisible();
	for (const id of ["TASK-1", "TASK-2", "TASK-3"]) {
		await search.fill(id);
		await expect(dialog.getByRole("checkbox", { name: new RegExp(`^${id} ·`) })).toHaveCount(0);
	}
	await search.fill("");
	await search.pressSequentially("Task 60");
	await search.press("Enter");
	await expect(dialog).toBeVisible();
	await search.press("ArrowDown");
	const task60 = dialog.getByRole("checkbox", { name: /^TASK-60 ·/ });
	await expect(task60).toBeFocused();
	await task60.press(" ");
	await expect(task60).toBeChecked();
	await search.fill("Task 5");
	await dialog.getByRole("checkbox", { name: /^TASK-5 ·/ }).check();
	await search.press("Escape");
	await expect(search).toBeHidden();
	await expect(trigger).toBeFocused();
	await expect(trigger).toContainText("TASK-60");
	await expect(trigger).toContainText("TASK-5");
	await dialog.getByLabel("Title", { exact: true }).fill("Dependent task");
	await dialog.getByRole("button", { name: "Create", exact: true }).click();
	await expect(dialog).toBeHidden();
	expect(fixture.tickets().find((value) => value.id === "TASK-61")!.dependencyIds).toEqual(["TASK-60", "TASK-5"]);

	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await page.getByRole("button", { name: "TASK-61 Dependent task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-61", exact: true });
	const saved = ticket
		.getByRole("group", { name: "Fields", exact: true })
		.getByRole("button", { name: "Dependencies", exact: true });
	const filter = ticket.getByLabel("Search dependencies", { exact: true });
	await expect(saved).toContainText("TASK-60");
	await expect(saved).toContainText("TASK-5");
	await saved.click();
	await filter.fill("TASK-61");
	await expect(ticket.getByRole("status").filter({ hasText: "No matching tickets." })).toBeVisible();
	await filter.fill("TASK-5");
	const task5 = ticket.getByRole("checkbox", { name: /^TASK-5 ·/ });
	fixture.failSaves(true);
	await task5.click();
	await expect(page.getByRole("alert").filter({ hasText: "Tickets are unavailable" })).toBeVisible();
	await expect(task5).toBeChecked();
	fixture.failSaves(false);
	await task5.click();
	await expect(saved).not.toContainText("TASK-5");
	expect(fixture.tickets().find((value) => value.id === "TASK-61")!.dependencyIds).toEqual(["TASK-60"]);

	const completed = fixture.tickets().find((value) => value.id === "TASK-60")!;
	completed.status = "done";
	await page.setViewportSize({ width: 390, height: 800 });
	await page.reload();
	await expect(ticket).toBeVisible();
	await expect(saved).toContainText("TASK-60");
	await saved.click();
	await filter.fill("TASK-60");
	await expect(ticket.getByRole("checkbox", { name: /^TASK-60 ·/ })).toHaveCount(0);
	await ticket.getByRole("button", { name: /^Remove TASK-60 ·/ }).click();
	await expect(saved).toHaveText("Select dependencies");
	expect(fixture.tickets().find((value) => value.id === "TASK-61")!.dependencyIds).toEqual([]);
});

test("Ready ticket shows read-only dependencies and names unfinished prerequisites", async ({ page }) => {
	const fixture = await setup(page);
	const first = fixture.tickets()[0]!;
	first.status = "todo";
	first.dependencyIds = ["TASK-2", "TASK-999"];
	await page.reload();
	await page.getByRole("button", { name: "TASK-1 First task", exact: true }).click();
	const ticket = page.getByRole("dialog", { name: "TASK-1", exact: true });
	await expect(ticket.getByLabel("Search dependencies", { exact: true })).toHaveCount(0);
	const list = ticket.locator(".ticket-dependency-selected");
	await expect(list).toContainText("TASK-2 · Second task · Backlog");
	await expect(list).toContainText("TASK-999 · Unavailable");
	await expect(ticket.getByRole("status").filter({ hasText: "Waiting for prerequisites" })).toHaveText(
		"Waiting for prerequisites: TASK-2 · Second task · Backlog, TASK-999 · Unavailable",
	);
	await ticket.getByRole("button", { name: "Close ticket", exact: true }).click();
	await expect(ticket).toBeHidden();
});

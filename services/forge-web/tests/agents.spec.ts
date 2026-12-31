import { costsSchema } from "@forge/contracts";
import {
	agentFollowUpSchema,
	agentViewSchema,
	projectChatSummariesSchema,
	type AgentPreviewElement,
	type AgentView,
} from "@forge/contracts/agents";
import { modelProvidersSchema } from "@forge/contracts/model-providers";
import { defaultForgeSettings } from "@forge/contracts/settings";
import type { TaskAgent, TaskAgentInput } from "@forge/contracts/task-agents";
import { defaultBoardSettings } from "@forge/contracts/tickets";
import { expect, test, type Locator, type Page, type WebSocketRoute } from "@playwright/test";

import { MockApi } from "../dev/mock-api.ts";
import { expectChatTable, serveChatTableUpdates } from "./chat-table-fixture.ts";
import { chooseDropdown, expectDropdownValue } from "./dropdown-helpers.ts";

const openai = "123e4567-e89b-42d3-a456-426614174000";
const ollama = "123e4567-e89b-42d3-a456-426614174001";
const id = "123e4567-e89b-42d3-a456-426614174002";
const unused = "123e4567-e89b-42d3-a456-426614174003";
const clientCommit = "0123456789abcdef0123456789abcdef01234567";
const localModels = ["llama3.1:8b", "local:latest", "qwen3-coder:30b"].map((id) => ({
	id,
	name: id,
	isDefault: false,
}));

const mockProjectReads = (page: Page, mock: MockApi) =>
	page.route(
		(url) => url.pathname.startsWith("/api/"),
		(route) => {
			const url = new URL(route.request().url());
			if (url.pathname.endsWith("/events"))
				return route.fulfill({ contentType: "text/event-stream", body: "data: connected\n\n" });
			const value = mock.read(url);
			return value === undefined ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: value });
		},
	);

/** Serves a chat's updates endpoint with a fresh null-cursor snapshot on every read so tests control the transcript. */
const serveUpdates = (page: Page, chatId: string, getView: () => unknown) =>
	page.route(`**/api/agents/${chatId}/updates`, (route) => {
		const view = getView();
		return view === undefined
			? route.fulfill({ status: 404, json: {} })
			: route.fulfill({ json: { kind: "snapshot", cursor: null, view } });
	});

test("agent creation and archive are available through agent dialogs", async ({ page }) => {
	await mockProjectReads(page, new MockApi());
	await page.goto("/settings?view=agents");
	const create = page.getByRole("button", { name: "Create agent", exact: true });
	await create.click();
	const dialog = page.getByRole("dialog", { name: "Create agent", exact: true });
	await expect(dialog.getByRole("group", { name: "Avatar colour" })).toBeVisible();
	await expect(dialog.getByRole("group", { name: "Avatar symbol" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(page.getByRole("button", { name: "Archive Planner", exact: true })).toBeHidden();
	await page.getByRole("button", { name: "Edit Planner", exact: true }).click();
	const edit = page.getByRole("dialog", { name: "Edit Planner", exact: true });
	await edit.getByRole("button", { name: "Archive Planner", exact: true }).click();
	await expect(edit.getByRole("button", { name: "Archive agent", exact: true })).toBeVisible();
	await edit.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(edit.getByRole("button", { name: "Save agent", exact: true })).toBeVisible();
});

test("input request submit stays right aligned after choices on desktop and mobile", async ({ page }) => {
	await mockProjectReads(page, new MockApi());
	for (const width of [1280, 320]) {
		await page.setViewportSize({ width, height: 900 });
		await page.goto("/projects/forge/chats?chat=123e4567-e89b-42d3-a456-426614174005");
		const form = page.locator(".agent-request");
		const choices = form.getByRole("button", { name: /navigation/ });
		const submit = form.getByRole("button", { name: "Submit answers" });
		await expect(submit).toBeDisabled();
		const actionBox = (await submit.locator("..").boundingBox())!;
		const submitBox = (await submit.boundingBox())!;
		const lastChoice = (await choices.last().boundingBox())!;
		expect(submitBox.x + submitBox.width).toBeCloseTo(actionBox.x + actionBox.width, 0);
		expect(submitBox.y).toBeGreaterThanOrEqual(lastChoice.y);
		if (width === 1280) expect(submitBox.y).toBeCloseTo(lastChoice.y, 0);
		await choices.first().click();
		await expect(submit).toBeEnabled();
	}
});

test("archive is available from the list and the mobile conversation heading", async ({ page }) => {
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	const chatId = "123e4567-e89b-42d3-a456-426614174005";
	let archived = false;
	await page.route(
		(url) => url.pathname === `/api/projects/${openai}/chats`,
		(route) =>
			route.fulfill({
				json:
					(new URL(route.request().url()).searchParams.get("archived") === "true") === archived
						? mock.read(new URL(`/api/projects/${openai}/chats`, "http://forge.test"))
						: [],
			}),
	);
	await page.route(`**/api/projects/${openai}/chats/${chatId}/archive`, (route) => {
		archived = true;
		return route.fulfill({ json: { archived: true } });
	});
	await page.goto(`/projects/forge/chats?chat=${chatId}`);
	const row = page
		.getByRole("navigation", { name: "Chat sessions" })
		.locator(".project-chat-row")
		.filter({ hasText: "Review repository navigation" });
	const indicator = row.getByRole("img", { name: "Needs attention" });
	const beforeHover = (await indicator.boundingBox())!;
	await row.hover();
	const afterHover = (await indicator.boundingBox())!;
	expect(afterHover.x).toBeLessThan(beforeHover.x);
	await row.getByRole("button", { name: "Chat actions" }).click();
	await page.getByRole("button", { name: "Archive chat" }).click();
	await expect(page).toHaveURL("/projects/forge/chats");
	await expect(row).toHaveCount(0);
	await page.getByRole("button", { name: "Show archived chats" }).click();
	await page.getByRole("button", { name: /Review repository navigation/ }).click();
	await expect(page.getByRole("heading", { name: "Review repository navigation" })).toBeVisible();
	archived = false;
	await page.setViewportSize({ width: 390, height: 740 });
	await page.goto(`/projects/forge/chats?chat=${chatId}`);
	await page.getByRole("region", { name: "Chat conversation" }).getByRole("button", { name: "Chat actions" }).click();
	await page.getByRole("button", { name: "Archive chat" }).click();
	await expect(page).toHaveURL("/projects/forge/chats");
	await expect(page.getByRole("button", { name: /Review repository navigation/ })).toHaveCount(0);
});

test("chat rows truncate titles to one line and highlight hover including archived chats", async ({ page }) => {
	const longTitle = "Long conversation title that must stay on a single truncated line";
	const chats = [
		{
			id: "123e4567-e89b-42d3-a456-426614174010",
			projectId: openai,
			title: longTitle,
			createdAt: "2026-01-01T00:00:00.000Z",
			status: "waiting",
			providerId: openai,
			providerName: "OpenAI",
			working: false,
			attention: true,
		},
		{
			id: "123e4567-e89b-42d3-a456-426614174011",
			projectId: openai,
			title: longTitle,
			createdAt: "2026-01-02T00:00:00.000Z",
			status: "idle",
			providerId: openai,
			providerName: "OpenAI",
			working: false,
			attention: false,
		},
	];
	const archivedIds = new Set<string>();
	await mockProjectReads(page, new MockApi());
	await page.route(
		(url) => url.pathname === `/api/projects/${openai}/chats`,
		(route) => {
			const isArchived = new URL(route.request().url()).searchParams.get("archived") === "true";
			return route.fulfill({ json: chats.filter((chat) => archivedIds.has(chat.id) === isArchived) });
		},
	);
	await page.route(`**/api/projects/${openai}/chats/${chats[0]!.id}/archive`, (route) => {
		archivedIds.add(chats[0]!.id);
		return route.fulfill({ json: { archived: true } });
	});
	const sessions = page.getByRole("navigation", { name: "Chat sessions" });
	const row = sessions.locator(".project-chat-row").first();
	const background = (target: Locator) =>
		target
			.locator("> button:first-child")
			.evaluate((element: HTMLElement) => getComputedStyle(element).backgroundColor);
	for (const width of [1280, 320]) {
		await page.setViewportSize({ width, height: 900 });
		await page.goto("/projects/forge/chats");
		await expect(sessions.locator(".project-chat-row")).toHaveCount(2);
		const title = row.locator(".chat-row-title");
		await expect(title).toHaveText(longTitle);
		const box = (await title.boundingBox())!;
		expect(box.height).toBeLessThan(30);
		expect(await title.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
		await expect(title).toHaveCSS("text-overflow", "ellipsis");
		const plain = sessions.locator(".project-chat-row").last();
		expect(await background(plain)).toBe("rgba(0, 0, 0, 0)");
		const resting = await background(row);
		await row.hover();
		expect(await background(row)).not.toBe(resting);
		const actionBox = (await row.boundingBox())!;
		await row.hover({ position: { x: actionBox.width - 4, y: actionBox.height / 2 } });
		expect(await background(row)).not.toBe(resting);
		await plain.hover();
		expect(await background(plain)).not.toBe("rgba(0, 0, 0, 0)");
		await page.mouse.move(0, 0);
		expect(await background(row)).toBe(resting);
	}
	await row.getByRole("button", { name: "Chat actions" }).click();
	await page.getByRole("button", { name: "Archive chat" }).click();
	await expect(sessions.locator(".project-chat-row")).toHaveCount(1);
	await page.getByRole("button", { name: "Show archived chats" }).click();
	const archivedRow = page.getByRole("navigation", { name: "Archived chats" }).locator(".project-chat-row");
	await expect(archivedRow).toHaveCount(1);
	const archivedTitle = archivedRow.locator(".chat-row-title");
	await expect(archivedTitle).toHaveText(longTitle);
	await expect(archivedTitle).toHaveCSS("white-space", "nowrap");
	expect(await archivedTitle.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
	const archivedResting = await background(archivedRow);
	await archivedRow.hover();
	expect(await background(archivedRow)).not.toBe(archivedResting);
});

const frameImage = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
	"base64",
);

test("standalone preview resizes and replaces its frame image without remounting the conversation", async ({
	page,
}) => {
	test.setTimeout(60_000);
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	const chatId = "123e4567-e89b-42d3-a456-426614174005";
	const base = "/projects/forge/chats";
	const resource = `/api/agents/${chatId}`;
	const view = agentViewSchema.parse(mock.read(new URL(resource, "http://forge.test")));
	const chatsResource = `/api/projects/${openai}/chats`;
	const [firstChat] = projectChatSummariesSchema.parse(mock.read(new URL(chatsResource, "http://forge.test")));
	const secondChat = { ...firstChat!, id: unused, title: "Second conversation", attention: false };
	await page.route(
		(url) => url.pathname === chatsResource,
		(route) =>
			route.fulfill({
				json: new URL(route.request().url()).searchParams.has("archived") ? [] : [firstChat, secondChat],
			}),
	);
	await page.route(`**/api/agents/${secondChat.id}`, (route) =>
		route.fulfill({ json: { ...view, thread: { ...view.thread, id: secondChat.id }, requests: [], preview } }),
	);
	const items = Array.from({ length: 70 }, (_, index) => ({
		id: `message-${index}`,
		role: "user",
		text: `Conversation message ${index}`,
	}));
	let preview: AgentView["preview"];
	await page.route(`**${resource}`, (route) => route.fulfill({ json: { ...view, items, preview } }));
	serveUpdates(page, chatId, () => ({ ...view, items, preview }));
	serveUpdates(page, unused, () => ({ ...view, thread: { ...view.thread, id: unused }, requests: [], preview }));
	let abortFrames = false;
	await page.route(
		(url) => url.pathname.includes("/preview/") && url.pathname.endsWith("/frames"),
		(route) => (abortFrames ? route.abort() : route.fulfill({ contentType: "image/png", body: frameImage })),
	);
	await page.goto(`${base}?chat=${chatId}`);
	const image = page.locator(".chat-preview-pane img");
	const divider = page.getByRole("separator", { name: "Chat width" });
	const chat = page.getByRole("region", { name: "Chat conversation" });
	const message = page.locator(".agent-draft textarea");
	const history = chat.getByLabel("Conversation history");
	await message.fill("Keep this draft");
	await expect(image).toHaveCount(0);
	await history.evaluate((element) => (element.scrollTop = 300));
	await expect(chat.getByRole("button", { name: "Scroll to latest" })).toBeVisible();
	preview = { revision: 1, status: "requested" };
	await expect(image).toHaveAttribute("src", `${resource}/preview/1/frames`);
	await expect(image).toHaveAttribute("alt", "Live web preview");
	await expect(image).toHaveAttribute("draggable", "false");
	await expect(page.locator(".chat-preview-pane iframe")).toHaveCount(0);
	await expect(page.getByText("Loading web preview…")).toBeVisible();
	const equalWidths = async () => {
		await expect(divider).toHaveAttribute("aria-valuenow", "50");
		const chatBox = (await chat.boundingBox())!;
		const previewBox = (await image.boundingBox())!;
		expect(chatBox.width).toBeCloseTo(previewBox.width, 0);
		expect(chatBox.y).toBe(previewBox.y);
		expect(chatBox.x + chatBox.width).toBeLessThan(previewBox.x);
	};
	await equalWidths();
	const handle = (await divider.boundingBox())!;
	const viewer = (await image.boundingBox())!;
	await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
	await page.mouse.down();
	await expect(page.locator(".chat-preview-drag-overlay")).toBeVisible();
	await page.mouse.move(viewer.x + viewer.width * 0.9, viewer.y + viewer.height / 2, { steps: 10 });
	await expect(divider).toHaveAttribute("aria-valuenow", "75");
	await page.mouse.up();
	await divider.press("ArrowLeft");
	await expect(divider).toHaveAttribute("aria-valuenow", "70");
	await divider.press("ArrowRight");
	await expect(divider).toHaveAttribute("aria-valuenow", "75");
	preview = { revision: 2, status: "failed" };
	await expect(image).toHaveAttribute("src", `${resource}/preview/2/frames`);
	await expect(page.getByText("Could not render the web preview.")).toBeVisible();
	await expect(divider).toHaveAttribute("aria-valuenow", "75");
	await expect(message).toHaveValue("Keep this draft");
	await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(300);
	abortFrames = true;
	preview = { revision: 3, status: "streaming" };
	await expect(image).toHaveAttribute("src", `${resource}/preview/3/frames`);
	await expect(page.getByText("Could not load the web preview stream.")).toBeVisible();
	abortFrames = false;
	preview = { revision: 4, status: "streaming" };
	await expect(page.getByText("Could not load the web preview stream.")).toHaveCount(0);
	await page.getByRole("button", { name: secondChat.title, exact: true }).click();
	await expect(page.getByRole("heading", { name: secondChat.title })).toBeVisible();
	await expect(image).toHaveAttribute("src", `/api/agents/${unused}/preview/4/frames`);
	await page.getByRole("button", { name: "New chat", exact: true }).click();
	await expect(image).toHaveCount(0);
	await page.getByRole("button", { name: /Review repository navigation/ }).click();
	await equalWidths();
	await page.getByRole("tab", { name: "Code", exact: true }).click();
	await expect(image).toHaveCount(0);
	await page.setViewportSize({ width: 390, height: 740 });
	await page.goto(`${base}?chat=${chatId}`);
	await expect(divider).toBeHidden();
	await expect(chat).toBeVisible();
	await expect(image).toBeHidden();
	await page.getByRole("tab", { name: "Web preview" }).click();
	await expect(chat).toBeHidden();
	await expect(image).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test("assistant Markdown tables survive streaming and reopening a standalone chat", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 900 });
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	const chatId = "123e4567-e89b-42d3-a456-426614174005";
	const view = agentViewSchema.parse(mock.read(new URL(`/api/agents/${chatId}`, "http://forge.test")));
	const updates = await serveChatTableUpdates(page, {
		thread: { ...view.thread, status: "running", turnId: "table-turn" },
		requests: [],
		truncated: false,
	});
	await page.goto(`/projects/forge/chats?chat=${chatId}`);
	const chat = page.getByRole("region", { name: "Chat conversation", exact: true });
	await updates.complete(chat.getByLabel("Conversation history", { exact: true }));
	await expectChatTable(page, chat);
	await page.setViewportSize({ width: 1280, height: 900 });
	await updates.reload();
	await expectChatTable(page, chat, { wideTableScrolls: false });
});

test("chat renders a final JSON report below Markdown prose", async ({ page }) => {
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	const chatId = "123e4567-e89b-42d3-a456-426614174005";
	const view = agentViewSchema.parse(mock.read(new URL(`/api/agents/${chatId}`, "http://forge.test")));
	await serveUpdates(page, chatId, () => ({
		...view,
		thread: { ...view.thread, status: "idle" },
		items: [
			{
				id: "final-report",
				role: "assistant",
				finalAnswer: true,
				text: 'Checked the literal `"`.\n{"status":"complete","summary":"Handled the literal }."}',
			},
		],
	}));
	await page.goto(`/projects/forge/chats?chat=${chatId}`);
	const reply = page.getByRole("article", { name: "Codex" }).filter({ hasText: "Checked the literal" });
	await expect(reply.getByRole("button", { name: "Copy JSON" })).toBeVisible({ timeout: 15_000 });
	await expect(reply.locator("p > code")).toHaveText('"');
	await expect(reply.getByText('"Handled the literal }."', { exact: true })).toBeVisible();
});

test("agent ticket references open details without interrupting the project chat", async ({ page }) => {
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	const chatId = "123e4567-e89b-42d3-a456-426614174005";
	const resource = `/api/agents/${chatId}`;
	const view = agentViewSchema.parse(mock.read(new URL(resource, "http://forge.test")));
	const url = `/projects/forge/chats?chat=${chatId}`;
	const items = [
		{
			id: "references",
			role: "assistant",
			text: "See (**TASK-11**), TASK-999. [TASK-12](/settings), `TASK-13`, xTASK-14 and TASK-15_suffix.\n\n```\nTASK-16\n```",
		},
		...Array.from({ length: 70 }, (_, index) => ({
			id: `message-${index}`,
			role: "user",
			text: `Conversation message ${index}`,
		})),
	];
	await page.route(`**${resource}`, (route) =>
		route.fulfill({
			json: { ...view, thread: { ...view.thread, status: "running", turnId: "turn" }, items, requests: [] },
		}),
	);
	serveUpdates(page, chatId, () => ({
		...view,
		thread: { ...view.thread, status: "running", turnId: "turn" },
		items,
		requests: [],
	}));
	const mutations: string[] = [];
	page.on("request", (request) => {
		if (request.method() === "POST" && new URL(request.url()).pathname.startsWith(resource))
			mutations.push(request.url());
	});
	await page.goto(url);
	const history = page.getByLabel("Conversation history");
	const links = history.getByRole("link");
	await expect(links).toHaveText(["TASK-11", "TASK-999", "TASK-12"], { timeout: 15_000 });
	await expect(links.last()).toHaveAttribute("href", "/settings");
	await expect(history.locator("code")).toHaveText(["TASK-13", "TASK-16"]);
	const input = page.getByRole("textbox", { name: "Message" });
	await input.fill("Keep this draft");
	await history.evaluate((element) => (element.scrollTop = 0));
	await expect(page.getByRole("button", { name: "Scroll to latest" })).toBeVisible();

	const reference = links.first();
	await reference.focus();
	await page.keyboard.press("Enter");
	const ticket = page.getByRole("dialog", { name: "TASK-11", exact: true });
	await expect(ticket.getByText("Add keyboard navigation", { exact: true })).toBeVisible();
	await ticket.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL(url);
	await expect(reference).toBeFocused();
	await expect(input).toHaveValue("Keep this draft");
	await expect.poll(() => history.evaluate((element) => element.scrollTop)).toBe(0);

	await links.nth(1).click();
	const unavailable = page.getByRole("dialog", { name: "Ticket", exact: true });
	await expect(unavailable.getByRole("status")).toHaveText("Ticket unavailable.");
	await unavailable.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL(url);
	await expect(input).toHaveValue("Keep this draft");
	await expect(page.getByRole("button", { name: "Interrupt" })).toBeEnabled();
	expect(mutations).toEqual([]);
});

test("project chats share the composer, preserve drafts and follow background status", async ({ page }) => {
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	let live: WebSocketRoute | undefined;
	await page.routeWebSocket("**/api/live", (socket) => {
		live = socket;
	});
	const base = "/projects/forge/chats";
	const resource = `/api/projects/${openai}/chats`;
	const [background] = projectChatSummariesSchema.parse(mock.read(new URL(resource, "http://forge.test")));
	const savedId = "123e4567-e89b-42d3-a456-426614174099";
	const providerName = "OpenAI";
	const activeProviderId = modelProvidersSchema
		.parse(mock.read(new URL("http://forge.test/api/model-providers")))
		.find(({ name }) => name === providerName)!.id;
	let backgroundWaiting = false;
	let saved: AgentView | undefined;
	let blocked = true;
	const capacityConflict = {
		error: "provider-capacity",
		providerId: activeProviderId,
		blockingTicket: { id: "TASK-12", key: "TASK-12" },
	};
	await page.route(`**${resource}`, async (route) => {
		if (route.request().method() === "POST") {
			const body = route.request().postDataJSON();
			expect(body).toEqual({
				providerId: activeProviderId,
				model: "preview-model",
				reasoningEffort: "high",
				permissions: "approve-for-me",
				text: "Build the first feature",
			});
			if (blocked) return route.fulfill({ status: 409, json: capacityConflict });
			const { text, ...settings } = body;
			saved = agentViewSchema.parse({
				thread: {
					id: savedId,
					projectId: openai,
					workspaceId: savedId,
					title: "First feature",
					status: "completed",
					createdAt: background!.createdAt,
					providerName,
					...settings,
				},
				items: [{ id: "message-1", role: "user", text }],
				requests: [],
				truncated: false,
			});
			return route.fulfill({ status: 201, json: saved });
		}
		const thread = saved?.thread;
		return route.fulfill({
			json: [
				{ ...background, working: !backgroundWaiting, attention: backgroundWaiting },
				...(thread
					? [
							{
								id: thread.id,
								projectId: thread.projectId,
								title: thread.title,
								status: thread.status,
								createdAt: thread.createdAt,
								providerId: thread.providerId,
								providerName: thread.providerName,
								working: false,
								attention: false,
							},
						]
					: []),
			],
		});
	});
	await page.route(`**/api/agents/${savedId}{,/resume}`, (route) => route.fulfill({ json: saved }));
	serveUpdates(page, savedId, () => saved);
	await page.route(`**/api/agents/${savedId}/messages`, (route) =>
		route.fulfill({ status: 409, json: capacityConflict }),
	);
	await page.route(`**/api/agents/${savedId}/options`, (route) =>
		route.fulfill({
			json: mock.read(new URL(`/api/model-providers/${activeProviderId}/model-options`, "http://forge.test")),
		}),
	);
	await page.goto("/projects/forge/code");
	const tabs = page.getByRole("tablist", { name: "Project sections" }).getByRole("tab");
	await expect(tabs).toHaveText(["Code", "Chats", "Board", "Backlog", "Pipelines", "Terminals"]);
	await tabs.getByText("Chats", { exact: true }).click();
	const backgroundRow = page.getByRole("button", { name: /Review repository navigation/ });
	await expect(backgroundRow.getByRole("img", { name: "Working" })).toBeVisible();
	await page.getByRole("button", { name: "New chat", exact: true }).click();
	const message = page.getByPlaceholder("What should we build in Forge?");
	await message.fill("Build the first feature");
	const providerControl = page.getByRole("combobox", { name: "Provider", exact: true });
	const model = page.getByRole("combobox", { name: "Model", exact: true });
	const thinking = page.getByRole("combobox", { name: "Thinking level" });
	const approval = page.getByRole("combobox", { name: "Approval mode" });
	const send = page.getByRole("button", { name: "Send message" });
	await page.getByRole("button", { name: "Model settings" }).click();
	await chooseDropdown(providerControl, { label: "MacBook Pro M4" });
	await expect(page.getByLabel("Model tag", { exact: true })).toHaveCount(0);
	await expect(thinking).toBeDisabled();
	await expect(send).toBeDisabled();
	await model.click();
	await expect(page.getByRole("listbox", { name: "Model", exact: true }).getByRole("option")).toHaveText([
		"llama3.1:8b",
		"local:latest",
		"qwen3-coder:30b",
	]);
	await model.press("Escape");
	await chooseDropdown(model, "local:latest");
	await expect(send).toBeEnabled();
	await approval.click();
	await expect(page.getByRole("option", { name: "Approve for me" })).toHaveCount(0);
	await approval.click();
	await page.getByRole("button", { name: "Model settings" }).click();
	await chooseDropdown(providerControl, { label: "OpenAI" });
	await chooseDropdown(model, "preview-model");
	await chooseDropdown(thinking, "high");
	await page.getByRole("button", { name: "Model settings" }).click();
	await approval.click();
	await expect(page.getByRole("option", { name: "Approve for me" })).toBeVisible();
	await page.getByRole("option", { name: "Approve for me" }).click();
	backgroundWaiting = true;
	await expect.poll(() => !!live).toBe(true);
	live!.send(JSON.stringify(["chats"]));
	await expect(backgroundRow.getByRole("img", { name: "Needs attention" })).toBeVisible();
	await expect(backgroundRow.getByRole("img", { name: "Working" })).toHaveCount(0);
	await send.click();
	await page.getByRole("link", { name: "TASK-12", exact: true }).click();
	await expect(page).toHaveURL(`${base}?draft=1&ticket=TASK-12`);
	await expect(page.getByRole("dialog")).toBeVisible();
	await page.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL(`${base}?draft=1`);
	await expect(message).toHaveValue("Build the first feature");
	await page.getByRole("button", { name: "Model settings" }).click();
	await expectDropdownValue(providerControl, activeProviderId);
	await expectDropdownValue(model, "preview-model");
	await expectDropdownValue(thinking, "high");
	await page.getByRole("button", { name: "Model settings" }).click();
	await expectDropdownValue(approval, "approve-for-me");
	blocked = false;
	await send.click();
	await expect(page).toHaveURL(`${base}?chat=${savedId}`);
	await expect(page.getByText("Build the first feature", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Model settings" }).click();
	await expect(providerControl).toBeDisabled();
	await page.getByRole("button", { name: "Model settings" }).click();
	await message.fill("Follow up here");
	await send.click();
	await page.getByRole("link", { name: "TASK-12", exact: true }).click();
	await expect(page).toHaveURL(`${base}?chat=${savedId}&ticket=TASK-12`);
	await page.getByRole("button", { name: "Close ticket" }).click();
	await expect(page).toHaveURL(`${base}?chat=${savedId}`);
	await expect(message).toHaveValue("Follow up here");
	await backgroundRow.click();
	await expect(page.getByText("Which scope should I use?")).toBeVisible();
	await page.getByRole("button", { name: "First feature", exact: true }).click();
	await expect(message).toHaveValue("Follow up here");
	const stat = page.getByRole("button", { name: "Inference speed: Unavailable" });
	await stat.hover();
	expect(await page.locator(".agent-performance-tooltip dt").allTextContents()).not.toContain("Agent:");
	await page.reload();
	await expect(page.getByText("Build the first feature", { exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Model settings" }).click();
	await expectDropdownValue(thinking, "high");
	await page.goto(`/projects/homelab-dashboard/chats?chat=${savedId}`);
	await expect(page.getByText("Chat unavailable in this project.")).toBeVisible();
});

test("mobile project chats navigate back to the list and retain the draft", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 740 });
	await mockProjectReads(page, new MockApi());
	await page.goto("/projects/forge/chats");
	const newChat = page.getByRole("button", { name: "New chat", exact: true });
	await newChat.click();
	await expect(newChat).toBeHidden();
	const message = page.getByPlaceholder("What should we build in Forge?");
	await message.fill("Mobile draft");
	await expect(page.getByRole("button", { name: "Back to chats" })).toHaveCount(0);
	await page.goBack();
	await expect(page).toHaveURL("/projects/forge/chats");
	await page.getByRole("button", { name: /Review repository navigation/ }).click();
	await expect(page.getByText("Which scope should I use?")).toBeVisible();
	await page.reload();
	await page.goBack();
	await expect(page).toHaveURL("/projects/forge/chats");
	await newChat.click();
	await expect(message).toHaveValue("");
	await message.fill("Retain this draft");
	await page.goBack();
	await newChat.click();
	await expect(message).toHaveValue("Retain this draft");
});

test("agent model rows use the shared selects and align their controls", async ({ page }) => {
	await mockProjectReads(page, new MockApi());
	await page.goto("/settings?view=agents");
	await page.getByRole("button", { name: "Edit Planner", exact: true }).click();
	const row = page.getByRole("group", { name: "Model 1", exact: true });
	const provider = row.getByRole("combobox", { name: "Model provider", exact: true });
	await expect(provider).toHaveAttribute("aria-haspopup", "listbox");
	await chooseDropdown(provider, { label: "MacBook Pro M4" });
	const model = row.getByRole("combobox", { name: "Model", exact: true });
	await chooseDropdown(model, { label: "local:latest" });
	await expect(model).toHaveText("local:latest");
	const boxes = await row
		.locator(":scope > button, :scope > label > button")
		.evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().top));
	expect(boxes).toHaveLength(4);
	expect(Math.max(...boxes) - Math.min(...boxes)).toBeLessThan(1);
});

test("Agents manages models and avatar colours and shows the assignee on tickets", async ({ page }) => {
	let agent: TaskAgent | undefined;
	let live: WebSocketRoute | undefined;
	await page.routeWebSocket("**/api/live", (socket) => {
		live = socket;
	});
	const writes: TaskAgentInput[] = [];
	const modelReads: string[] = [];
	let healthReads = 0;
	let schedulerReads = 0;
	let healthFails = false;
	let workerReady = false;
	let usageFails = false;
	let schedulerFails = false;
	let sparse = false;
	let ollamaOptionsFail = false;
	let relayState: "fresh" | "stale" | "offline" | "unavailable" = "fresh";
	let includeMacos = true;
	let gpuDataSource: string | undefined = "nvtop";
	let gpuMemory: { used: number; total: number } | undefined = { used: 0, total: 4 * 1024 ** 3 };
	const costs = costsSchema.parse(new MockApi().read(new URL("http://localhost/api/costs?range=-7d")));
	Object.assign(costs.providers.at(0)!, { id: openai, input: 1_250_000, cached: 1_000_000, output: 47_232 });
	Object.assign(costs.providers.at(1)!, { id: ollama, input: 0, cached: 0, incompleteTokens: 1 });
	Object.assign(costs.providers.at(2)!, { id: unused, turns: 0 });
	await page.route(
		(url) => url.pathname.startsWith("/api/"),
		async (route) => {
			const path = new URL(route.request().url()).pathname;
			const method = route.request().method();
			if (path === "/api/settings") return route.fulfill({ json: defaultForgeSettings });
			if (path === "/api/model-providers/relay-metrics")
				return route.fulfill({
					json: [
						{
							providerId: ollama,
							freshness: relayState,
							receivedAt: relayState === "unavailable" ? null : "2026-11-03T00:00:00.000Z",
							...(relayState === "unavailable"
								? {}
								: {
										clientCommit,
										gpuDataSource,
										gpuMemory,
										...(includeMacos
											? {
													macos: {
														chipName: "Apple M4",
														deviceModel: "MacBook Pro",
														macosVersion: "15.1",
														ollamaVersion: "0.12",
														batteryPercent: 0,
														powerWatts: 2.5,
														powerSource: "ac",
														gpuUtilization: 0,
														memory: { total: 17179869184, free: 8589934592 },
													},
												}
											: {}),
									}),
						},
					],
				});
			if (path === "/api/costs")
				return usageFails ? route.fulfill({ status: 503 }) : route.fulfill({ json: costs });
			if (path === "/api/tickets/agent-metrics") {
				schedulerReads++;
				return schedulerFails
					? route.fulfill({ status: 503 })
					: route.fulfill({
							json: {
								providers: sparse ? [] : [{ providerId: openai, running: 2, reserved: 3 }],
								agents: [{ agentId: id, queued: 4 }],
							},
						});
			}
			if (path === "/api/projects")
				return route.fulfill({
					json: [{ id: openai, name: "Forge", status: "ready", createdAt: "2026-11-03T00:00:00.000Z" }],
				});
			if (path === "/api/board/settings") return route.fulfill({ json: defaultBoardSettings });
			if (path === "/api/accounts") return route.fulfill({ status: 503, json: { error: "internal-error" } });
			if (path === "/api/tickets" && agent) {
				const assignee = {
					name: agent.name,
					avatarColour: agent.avatarColour,
					avatarSymbol: agent.avatarSymbol,
				};
				const ticket = { projectId: openai, description: "", createdAt: "2026-11-03T00:00:00.000Z" };
				return route.fulfill({
					json: [
						{ ...ticket, id: "TASK-1", title: "Assigned", status: "backlog", assignee },
						{
							...ticket,
							id: "TASK-2",
							title: "Active",
							status: "in-progress",
							agentStatus: "working",
							assignee,
						},
						{ ...ticket, id: "TASK-3", title: "Unassigned", status: "backlog" },
					],
				});
			}
			if (path === "/api/task-agents" && method === "GET") return route.fulfill({ json: agent ? [agent] : [] });
			if (path === "/api/model-providers/health") {
				healthReads++;
				if (healthFails) return route.fulfill({ status: 503 });
				return route.fulfill({
					json: [
						{ providerId: openai, status: "healthy" },
						{ providerId: ollama, status: workerReady ? "healthy" : "unhealthy" },
						{ providerId: unused, status: "usage-limits-reached" },
					],
				});
			}
			if (path === "/api/model-providers")
				return route.fulfill({
					json: [
						{ id: openai, name: "OpenAI", kind: "openai", retired: false },
						{
							id: ollama,
							name: "Local",
							kind: "ollama",
							retired: false,
							endpoint: "http://ollama/v1",
							contextWindow: 65_536,
							compactionThresholdTokens: 48_000,
						},
						{
							id: unused,
							name: `Unused ${"long-provider-name-".repeat(5)}`,
							kind: "ollama",
							retired: false,
							endpoint: `http://${"long-endpoint-".repeat(12)}example/v1`,
						},
						{ id: "123e4567-e89b-42d3-a456-426614174004", name: "Retired", kind: "openai", retired: true },
					],
				});
			if (path.endsWith("/model-options")) {
				modelReads.push(path);
				if (path === `/api/model-providers/${ollama}/model-options`) {
					if (ollamaOptionsFail) return route.fulfill({ status: 503, json: { error: "internal-error" } });
					return route.fulfill({ json: { models: localModels, skills: [] } });
				}
				return route.fulfill({
					json: {
						models: [
							{
								id: "codex",
								name: "Codex",
								isDefault: true,
								defaultReasoningEffort: "medium",
								supportedReasoningEfforts: ["medium", "high"].map((reasoningEffort) => ({
									reasoningEffort,
									description: reasoningEffort,
								})),
							},
						],
						skills: [],
					},
				});
			}
			if (path.startsWith("/api/task-agents") && (method === "POST" || method === "PATCH")) {
				const input = route.request().postDataJSON() as TaskAgentInput;
				writes.push(input);
				agent = {
					...input,
					id,
					retired: false,
					maxConcurrentTickets: input.maxConcurrentTickets === undefined ? 1 : input.maxConcurrentTickets,
					avatarColour: input.avatarColour ?? agent?.avatarColour ?? "Sky",
					avatarSymbol: input.avatarSymbol ?? agent?.avatarSymbol ?? "Robot",
				};
				return route.fulfill({ json: agent, status: method === "POST" ? 201 : 200 });
			}
			if (path === `/api/task-agents/${id}` && method === "DELETE" && agent) {
				agent = { ...agent, retired: true };
				return route.fulfill({ status: 204 });
			}
			return route.fulfill({ json: [] });
		},
	);
	await page.clock.install({ time: new Date("2026-11-03T02:00:00.000Z") });
	await page.goto("/settings");
	const tabs = page.getByRole("tablist", { name: "Settings sections" }).getByRole("tab");
	await expect(tabs).toHaveText(
		["Model providers", "Agents", "Git", "CI providers", "Disk usage", "Docker containers", "Forge logs", "About"],
		{ timeout: 15_000 },
	);
	const providerCard = page.locator(".provider-metrics-card").filter({ hasText: "Local" });
	await providerCard.getByRole("button", { name: "Edit Local", exact: true }).click();
	const editor = page.getByRole("dialog", { name: "Model provider" });
	await expect(editor.getByLabel("Name", { exact: true })).toHaveValue("Local");
	await editor.getByRole("button", { name: "Cancel", exact: true }).click();
	await tabs.getByText("Agents", { exact: true }).click();
	await expect(page.getByRole("region", { name: "Model providers" })).toHaveCount(0);
	await expect(page).toHaveURL("/settings?view=agents");
	const agents = page.getByRole("region", { name: "Agents", exact: true });
	const agentsHeading = agents.getByRole("heading", { name: "Agents", level: 2, exact: true });
	const createAgent = agents.getByRole("button", { name: "Create agent", exact: true });
	for (const width of [1280, 820, 390]) {
		await page.setViewportSize({ width, height: 900 });
		const button = (await createAgent.boundingBox())!;
		const heading = (await agentsHeading.boundingBox())!;
		expect(button.x).toBeGreaterThan(heading.x);
		expect(button.y + button.height / 2).toBeCloseTo(heading.y + heading.height / 2, 0);
	}
	await tabs.getByText("Model providers", { exact: true }).click();
	const health = page.getByRole("region", { name: "Model providers" });
	await expect(health.getByRole("heading", { name: "Model providers", level: 2 })).toBeVisible();
	await expect(health.getByRole("button", { name: "Refresh metrics" })).toHaveCount(0);
	const cloudCard = health
		.getByRole("article")
		.filter({ has: page.getByRole("heading", { name: "OpenAI", exact: true }) });
	const localCard = health
		.getByRole("article")
		.filter({ has: page.getByRole("heading", { name: "Local", exact: true }) });
	await expect(cloudCard.getByText("1.3m (80% cached)", { exact: true })).toBeVisible();
	await expect(cloudCard.getByText("47.2k", { exact: true })).toBeVisible();
	await expect(localCard.locator("dt", { hasText: /^Input$/ }).locator("+ dd")).toHaveText("0");
	await expect(localCard.getByText("65.5k", { exact: true })).toBeVisible();
	await expect(localCard.getByText("48k tokens", { exact: true })).toBeVisible();
	await expect(cloudCard.getByRole("img", { name: "OpenAI", exact: true })).toBeVisible();
	await expect(localCard.getByRole("img", { name: "Ollama", exact: true })).toBeVisible();
	await expect(health).not.toContainText(/Type:|Health:|Endpoint:|Cached input tokens/);
	await expect(health).toContainText("Healthy");
	await expect(health).toContainText("Unhealthy");
	await expect(health).toContainText("Usage limits reached");
	await expect(health).toContainText("Unused");
	await expect(health).not.toContainText("Retired");
	await expect(health).toContainText("Running 2 / 1");
	const capacity = cloudCard.getByRole("progressbar", { name: "OpenAI reserved capacity" });
	await expect(capacity).toHaveAttribute("value", "1");
	await expect(capacity).toHaveAccessibleDescription("Running 2 / 1");
	await expect(health).toContainText("3 slots reserved");
	await expect(health).not.toContainText("Token usage is incomplete");
	await expect(health).toContainText("No recorded usage");
	const gpu = localCard.getByRole("progressbar", { name: "GPU usage" });
	const gpuMemoryBar = localCard.getByRole("progressbar", { name: "GPU memory usage" });
	const gpuSource = localCard.locator("dt", { hasText: /^GPU data source$/ }).locator("+ dd");
	const memory = localCard.getByRole("progressbar", { name: "System memory usage" });
	await expect(gpu).toHaveAttribute("value", "0");
	await expect(gpu).toHaveAttribute("max", "100");
	await expect(gpuSource).toHaveText("nvtop");
	await expect(gpuMemoryBar).toHaveAttribute("value", "0");
	await expect(gpuMemoryBar).toHaveAttribute("max", String(4 * 1024 ** 3));
	await expect(localCard.locator("dt", { hasText: /^GPU memory$/ }).locator("+ dd")).toHaveText("0.0 / 4.0 GiB");
	const liveSection = localCard.locator(".provider-metrics-live");
	await expect(liveSection).toHaveCount(1);
	await expect(liveSection.getByRole("heading", { name: "macOS", exact: true })).toHaveCount(1);
	await expect(liveSection.locator("dt", { hasText: /^(Turns|Input|Output)$/ })).toHaveCount(0);
	expect(await liveSection.locator("dt").allTextContents()).toEqual([
		"GPU usage",
		"GPU data source",
		"System memory",
		"GPU memory",
		"Chip",
		"Device model",
		"Battery",
		"Power source",
		"Power",
		"macOS version",
		"Ollama version",
		"Relay metrics",
		"Worker client commit",
	]);
	const otherCards = health
		.getByRole("article")
		.filter({ hasNot: page.getByRole("heading", { name: "Local", exact: true }) });
	await expect(otherCards.getByText("GPU data source", { exact: true })).toHaveCount(0);
	await expect(otherCards.getByText("GPU memory", { exact: true })).toHaveCount(0);
	await expect(memory).toHaveAttribute("value", String(8 * 1024 ** 3));
	await expect(memory).toHaveAttribute("max", String(16 * 1024 ** 3));
	await expect(localCard.locator("dt", { hasText: /^System memory$/ }).locator("+ dd")).toHaveText("8.0 / 16.0 GiB");
	await expect(localCard.locator("dt", { hasText: /^Battery$/ }).locator("+ dd")).toHaveText("0%");
	await expect(localCard.getByText("2.5 W", { exact: true })).toBeVisible();
	await expect(localCard.getByTitle("2026-11-03T00:00:00.000Z")).toHaveText("2 hours ago");
	await expect(localCard).toContainText("Apple M4");
	await expect(localCard.getByTitle(clientCommit)).toHaveText(clientCommit.slice(0, 12));
	workerReady = true;
	const relayStatus = localCard.locator("dt", { hasText: /^Relay metrics$/ }).locator("+ dd");
	relayState = "stale";
	for (const [source, label] of [
		["powermetrics", "powermetrics"],
		["nvidia-smi", "nvidia-smi"],
		["unavailable", "Unavailable"],
	] as const) {
		gpuDataSource = source;
		await page.clock.fastForward(15_000);
		await expect(gpuSource).toHaveText(label);
		await expect(relayStatus).toContainText("stale");
		await expect(gpuMemoryBar).toHaveAttribute("value", "0");
	}
	gpuDataSource = "future-collector";
	gpuMemory = { used: 2 * 1024 ** 3, total: 4 * 1024 ** 3 };
	await page.clock.fastForward(15_000);
	await expect(gpuMemoryBar).toHaveAttribute("value", String(2 * 1024 ** 3));
	await expect(gpuSource).toHaveCount(0);
	await expect(relayStatus).toContainText("stale");
	gpuDataSource = undefined;
	gpuMemory = undefined;
	for (const state of ["offline", "unavailable"] as const) {
		relayState = state;
		await page.clock.fastForward(15_000);
		await expect(relayStatus).toContainText(state);
		await expect(gpuSource).toHaveCount(0);
		await expect(gpuMemoryBar).toHaveCount(0);
	}
	await expect(localCard.getByText("Healthy", { exact: true })).toBeVisible();
	await expect(localCard).not.toContainText("Apple M4");
	includeMacos = false;
	gpuDataSource = "nvtop";
	gpuMemory = { used: 0, total: 4 * 1024 ** 3 };
	relayState = "fresh";
	await page.clock.fastForward(15_000);
	await expect(liveSection).toHaveCount(1);
	await expect(localCard.getByRole("heading", { name: "macOS", exact: true })).toHaveCount(0);
	await expect(liveSection.locator("dt", { hasText: /^(GPU usage|System memory)$/ })).toHaveCount(0);
	await expect(gpuSource).toHaveText("nvtop");
	await expect(gpuMemoryBar).toHaveAttribute("value", "0");
	await expect(relayStatus).toContainText("fresh");
	includeMacos = true;
	gpuDataSource = undefined;
	gpuMemory = undefined;
	relayState = "unavailable";
	const schedulerBeforePoll = schedulerReads;
	await page.clock.fastForward(10_000);
	await expect.poll(() => schedulerReads).toBeGreaterThan(schedulerBeforePoll);
	await page.evaluate(() => {
		Object.defineProperty(document, "hidden", { configurable: true, value: true });
		document.dispatchEvent(new Event("visibilitychange"));
	});
	const schedulerWhileHidden = schedulerReads;
	const healthWhileHidden = healthReads;
	await page.clock.fastForward(15_000);
	expect(schedulerReads).toBe(schedulerWhileHidden);
	expect(healthReads).toBe(healthWhileHidden);
	await page.evaluate(() => {
		Object.defineProperty(document, "hidden", { configurable: true, value: false });
		document.dispatchEvent(new Event("visibilitychange"));
	});
	await expect.poll(() => schedulerReads).toBeGreaterThan(schedulerWhileHidden);
	await expect.poll(() => healthReads).toBeGreaterThan(healthWhileHidden);
	for (const [width, columns] of [
		[1280, 3],
		[820, 2],
		[390, 1],
	] as const) {
		await page.setViewportSize({ width, height: 900 });
		const grid = page.locator(".provider-metrics-grid");
		expect(await grid.evaluate((element) => getComputedStyle(element).gridTemplateColumns.split(" ").length)).toBe(
			columns,
		);
		const usageRows = await grid
			.getByRole("heading", { name: "Last 7 days", exact: true })
			.evaluateAll((headings) => headings.map((heading) => heading.getBoundingClientRect().top));
		for (const [index, top] of usageRows.entries()) {
			expect(top).toBeCloseTo(usageRows.at(index - (index % columns))!, 0);
		}
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		const bar = (await capacity.boundingBox())!;
		const caption = (await cloudCard.getByText("Running 2 / 1", { exact: true }).boundingBox())!;
		const header = (await cloudCard.locator(".provider-metrics-heading").boundingBox())!;
		expect(bar.width).toBeCloseTo(header.width, 0);
		expect(bar.height).toBeGreaterThanOrEqual(28);
		expect(caption.y).toBeGreaterThanOrEqual(bar.y);
		expect(caption.y + caption.height).toBeLessThanOrEqual(bar.y + bar.height);
	}
	await page.setViewportSize({ width: 1280, height: 900 });
	schedulerFails = true;
	await page.clock.fastForward(10_000);
	await expect(health.getByText("Running 2 / 1 (Stale)")).toBeVisible();
	schedulerFails = false;
	sparse = true;
	await page.clock.fastForward(10_000);
	await expect(cloudCard.getByText("Running 0 / 1", { exact: true })).toBeVisible();
	sparse = false;
	healthFails = true;
	usageFails = true;
	await page.reload();
	await expect(cloudCard.getByText("Unavailable", { exact: true })).toHaveCount(2);
	healthFails = false;
	usageFails = false;
	await page.reload();
	await expect(cloudCard.getByText("Healthy", { exact: true })).toBeVisible();
	await expect(cloudCard.getByText("1.3m (80% cached)", { exact: true })).toBeVisible();
	await tabs.getByText("Agents", { exact: true }).click();
	await expect(page.getByRole("tab", { name: "Agents", exact: true })).toHaveAttribute("aria-selected", "true");
	await createAgent.click();
	await page.getByLabel("Name", { exact: true }).fill("Reviewer");
	await chooseDropdown(page.getByRole("combobox", { name: "Model provider", exact: true }), openai);
	await chooseDropdown(page.getByRole("combobox", { name: "Model", exact: true }), "codex");
	const thinking = page.getByRole("combobox", { name: "Thinking level", exact: true });
	await thinking.click();
	await expect(page.getByRole("option", { name: "Model default (medium)" })).toBeVisible();
	await thinking.press("Escape");
	await chooseDropdown(thinking, "high");
	await page.getByRole("button", { name: "Save agent" }).click();
	await expect(page.getByRole("heading", { name: "Reviewer", exact: true })).toBeVisible();
	await expect(page.getByText("4 in queue")).toBeVisible();
	await expect(page.getByRole("heading", { name: "Reviewer", exact: true }).locator(".agent-avatar")).toHaveAttribute(
		"data-colour",
		"Sky",
	);
	await expect(page.getByText("OpenAI · codex · high")).toBeVisible();
	await expect(page.getByRole("button", { name: "Save agent" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Add model" })).toHaveCount(0);
	await page.getByRole("button", { name: "Edit Reviewer" }).click();
	await expect(page.getByRole("dialog", { name: "Edit Reviewer" })).toBeVisible();
	const primary = { providerId: openai, model: "codex", reasoningEffort: "high" };
	expect(writes).toEqual([{ name: "Reviewer", models: [primary], maxConcurrentTickets: 1 }]);
	const colours = page.getByRole("group", { name: "Avatar colour" });
	await expect(colours.getByRole("radio")).toHaveCount(12);
	const contrasts = await colours.locator(".agent-avatar").evaluateAll((avatars) => {
		const luminance = (colour: string) => {
			const channels = colour
				.match(/\d+/g)!
				.slice(0, 3)
				.map((value) => Number(value) / 255)
				.map((value) => (value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
			return 0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]!;
		};
		return avatars.map((avatar) => {
			const background = luminance(getComputedStyle(avatar).backgroundColor);
			const foreground = luminance(getComputedStyle(avatar.querySelector(".agent-avatar-head")!).color);
			return (Math.max(background, foreground) + 0.05) / (Math.min(background, foreground) + 0.05);
		});
	});
	expect(Math.min(...contrasts)).toBeGreaterThanOrEqual(4.5);
	await expect(colours.getByRole("radio", { name: "Sky" })).toBeChecked();
	await colours.getByTitle("Mint").click();
	await expect(colours.getByRole("radio", { name: "Mint" })).toBeChecked();
	const symbols = page.getByRole("group", { name: "Avatar symbol" });
	await expect(symbols.getByRole("radio", { name: "Robot" })).toBeChecked();
	await symbols.getByTitle("Apple").click();
	await expect(symbols.getByRole("radio", { name: "Apple" })).toBeChecked();
	await expect(page.getByRole("slider", { name: "Max concurrent tickets" })).toHaveAttribute("aria-valuetext", "1");
	await page.getByRole("slider", { name: "Max concurrent tickets" }).press("End");
	await expect(page.getByRole("slider", { name: "Max concurrent tickets" })).toHaveAttribute(
		"aria-valuetext",
		"Unlimited",
	);
	await page.getByRole("slider", { name: "Max concurrent tickets" }).press("Home");
	await page.getByRole("slider", { name: "Max concurrent tickets" }).press("ArrowRight");

	await page.getByRole("button", { name: "Edit title: Reviewer" }).click();
	await page.getByLabel("Title", { exact: true }).fill("Reviewer updated");
	await page.getByRole("button", { name: "Save title" }).click();
	await expect(page.getByRole("button", { name: "Edit title: Reviewer updated" })).toBeVisible();
	expect(writes.at(-1)).toEqual({ name: "Reviewer updated", models: [primary], maxConcurrentTickets: 1 });
	await expect(page.getByLabel("Max concurrent tickets")).toHaveAttribute("aria-valuetext", "2");
	await expect(page.getByRole("button", { name: "Remove model 1" })).toBeDisabled();
	await expect(page.getByRole("button", { name: /Move model/ })).toHaveCount(0);
	await page.getByRole("button", { name: "Add model", exact: true }).click();
	await expect(page.getByText("Model 1", { exact: true })).toHaveCount(0);
	const modelSelect = (name: string) =>
		page.getByRole("group", { name, exact: true }).getByRole("combobox", { name: "Model", exact: true });
	await chooseDropdown(
		page.getByRole("group", { name: "Model 2", exact: true }).getByRole("combobox", { name: "Model provider" }),
		ollama,
	);
	await expect(modelSelect("Model 2")).toBeEnabled();
	await modelSelect("Model 2").click();
	await expect(page.getByRole("listbox", { name: "Model" }).getByRole("option")).toHaveText([
		"Select a model",
		"llama3.1:8b",
		"local:latest",
		"qwen3-coder:30b",
	]);
	await page.getByRole("option", { name: "local:latest", exact: true }).click();
	for (const index of [1, 2]) {
		const row = page.getByRole("group", { name: `Model ${index}`, exact: true });
		const bounds = await row.locator("button, select, input").evaluateAll((elements) =>
			elements.map((element) => ({
				top: element.getBoundingClientRect().top,
				height: element.getBoundingClientRect().height,
			})),
		);
		for (const bound of bounds) {
			expect(Math.abs(bound.top - bounds[0]!.top)).toBeLessThan(1);
			expect(Math.abs(bound.height - bounds[0]!.height)).toBeLessThan(1);
		}
	}
	const source = (await page.getByRole("button", { name: "Drag model 2" }).boundingBox())!;
	const target = (await page.getByRole("group", { name: "Model 1", exact: true }).boundingBox())!;
	await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
	await page.mouse.down();
	await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 });
	await expect(modelSelect("Model 1")).toHaveText("local:latest");
	await page.keyboard.press("Escape");
	await page.mouse.up();
	await expect(modelSelect("Model 2")).toHaveText("local:latest");
	await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
	await page.mouse.down();
	await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 });
	await expect(modelSelect("Model 1")).toHaveText("local:latest");
	await page.mouse.up();
	const firstHandle = (await page.getByRole("button", { name: "Drag model 1" }).boundingBox())!;
	const secondRow = (await page.getByRole("group", { name: "Model 2", exact: true }).boundingBox())!;
	await page.mouse.move(firstHandle.x + firstHandle.width / 2, firstHandle.y + firstHandle.height / 2);
	await page.mouse.down();
	await page.mouse.move(secondRow.x + secondRow.width / 2, secondRow.y + secondRow.height / 2, { steps: 10 });
	await expect(modelSelect("Model 2")).toHaveText("local:latest");
	await page.mouse.up();
	await page.getByRole("button", { name: "Drag model 2" }).press("ArrowUp");
	await page.getByRole("button", { name: "Save agent" }).click();
	await expect(page.getByText("Local · local:latest")).toBeVisible();
	await expect(page.getByRole("button", { name: "Save agent" })).toHaveCount(0);
	const local = { providerId: ollama, model: "local:latest" };
	expect(writes.at(-1)).toEqual({
		name: "Reviewer updated",
		models: [local, primary],
		maxConcurrentTickets: 2,
		avatarColour: "Mint",
		avatarSymbol: "Apple",
	});
	ollamaOptionsFail = true;
	await page.getByRole("button", { name: "Edit Reviewer updated" }).click();
	await expect(modelSelect("Model 1")).toBeDisabled();
	await expect(modelSelect("Model 1")).toHaveText("local:latest");
	const retry = page
		.getByRole("group", { name: "Model 1", exact: true })
		.getByRole("button", { name: "Retry loading models" });
	await expect(retry).toBeVisible();
	ollamaOptionsFail = false;
	await retry.click();
	await expect(modelSelect("Model 1")).toBeEnabled();
	await modelSelect("Model 1").click();
	await expect(page.getByRole("listbox", { name: "Model" }).getByRole("option")).toHaveText([
		"Select a model",
		"llama3.1:8b",
		"local:latest",
		"qwen3-coder:30b",
	]);
	await modelSelect("Model 1").press("Escape");
	await expect(page.getByLabel("Max concurrent tickets")).toHaveAttribute("aria-valuetext", "2");
	await colours.getByTitle("Amber").click();
	await page.getByRole("button", { name: "Cancel", exact: true }).click();
	await page.getByRole("button", { name: "Discard changes" }).click();
	await expect(page.getByText("OpenAI · codex · high")).toBeVisible();
	await page.getByRole("button", { name: "Edit Reviewer updated" }).click();
	await expect(colours.getByRole("radio", { name: "Mint" })).toBeChecked();
	await expect(symbols.getByRole("radio", { name: "Apple" })).toBeChecked();
	await expect(page.getByLabel("Max concurrent tickets")).toHaveAttribute("aria-valuetext", "2");
	await page.getByRole("slider", { name: "Max concurrent tickets" }).press("End");
	await page.getByRole("button", { name: "Remove model 2" }).click();
	await page.getByRole("button", { name: "Save agent" }).click();
	await expect(page.getByRole("dialog", { name: "Edit Reviewer updated" })).toBeHidden();
	await expect(page.getByRole("button", { name: "Edit Reviewer updated" })).toBeEnabled();
	expect(writes.at(-1)).toEqual({
		name: "Reviewer updated",
		models: [local],
		maxConcurrentTickets: null,
		avatarColour: "Mint",
		avatarSymbol: "Apple",
	});
	expect([...new Set(modelReads)].sort()).toEqual([
		`/api/model-providers/${openai}/model-options`,
		`/api/model-providers/${ollama}/model-options`,
	]);

	await page.getByRole("button", { name: "Switch project" }).click();
	await page.getByRole("group", { name: "Switch project" }).getByRole("link", { name: "Forge", exact: true }).click();
	await page.getByRole("tab", { name: "Board", exact: true }).click();
	await expect(page.locator(".provider-metrics-grid")).toHaveCount(0);
	await page.waitForTimeout(100);
	const schedulerAfterLeave = schedulerReads;
	await page.clock.fastForward(10_000);
	expect(schedulerReads).toBe(schedulerAfterLeave);
	await expect.poll(() => !!live).toBe(true);
	live!.send(JSON.stringify(["board"]));
	const assigned = page.getByRole("button", { name: "TASK-1 Assigned" });
	await expect(assigned.getByRole("img", { name: "Reviewer updated" })).toHaveAttribute("data-colour", "Mint");
	await expect(assigned.getByRole("img", { name: "Reviewer updated" })).toHaveAttribute("data-symbol", "Apple");
	const active = page.getByRole("button", { name: "TASK-2 Active" });
	await expect(active.getByRole("img", { name: "Agent working" })).toBeVisible();
	await expect(active.locator(".ticket-agent-status + .agent-avatar")).toHaveAttribute("data-colour", "Mint");
	await expect(active.getByRole("img", { name: "Reviewer updated" })).toHaveCSS(
		"background-color",
		"rgb(131, 223, 168)",
	);
	await page.setViewportSize({ width: 390, height: 844 });
	const indicators = (await active.locator(".ticket-indicators").boundingBox())!;
	const key = (await active.locator(".ticket-key").boundingBox())!;
	expect(key.x + key.width).toBeLessThan(indicators.x);
	await expect(page.getByRole("button", { name: "TASK-3 Unassigned" }).locator(".agent-avatar")).toHaveCount(0);
	await page.getByRole("tab", { name: "Backlog", exact: true }).click();
	await expect(
		page.getByRole("row").filter({ hasText: "TASK-1" }).getByRole("img", { name: "Reviewer updated" }),
	).toHaveAttribute("data-colour", "Mint");
	await page.getByRole("link", { name: "Settings", exact: true }).click();
	await page.getByRole("tab", { name: "Agents", exact: true }).click();

	await page.getByRole("button", { name: "Edit Reviewer updated", exact: true }).click();
	await page.getByRole("button", { name: "Archive Reviewer updated" }).click();
	await page.getByRole("button", { name: "Archive agent", exact: true }).click();
	await expect(page.getByText("No agents configured.")).toBeVisible();
	await expect(page.getByRole("heading", { name: /Reviewer/ })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Edit Reviewer" })).toHaveCount(0);
	await page.goto(`/projects/${openai}/agents`);
	await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
});

test("screenshot review annotates a frozen capture and keeps drafts per chat", async ({ page }) => {
	test.setTimeout(60_000);
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	const chatId = "123e4567-e89b-42d3-a456-426614174005";
	const resource = `/api/agents/${chatId}`;
	const view = agentViewSchema.parse(mock.read(new URL(resource, "http://forge.test")));
	const chatsResource = `/api/projects/${openai}/chats`;
	const [firstChat] = projectChatSummariesSchema.parse(mock.read(new URL(chatsResource, "http://forge.test")));
	const secondChat = { ...firstChat!, id: unused, title: "Second conversation", attention: false };
	await page.route(
		(url) => url.pathname === chatsResource,
		(route) =>
			route.fulfill({
				json: new URL(route.request().url()).searchParams.has("archived") ? [] : [firstChat, secondChat],
			}),
	);
	let secondPreview: AgentView["preview"];
	await page.route(`**/api/agents/${unused}`, (route) =>
		route.fulfill({
			json: { ...view, thread: { ...view.thread, id: unused }, requests: [], preview: secondPreview },
		}),
	);
	// The first chat's thread flips to idle so its composer can send.
	let firstThreadIdle = false;
	let preview: AgentView["preview"];
	const idleThread = { ...view.thread, status: "idle" } as const;
	const threadView = () => ({
		...view,
		items: [],
		preview,
		thread: firstThreadIdle ? idleThread : view.thread,
		requests: firstThreadIdle ? [] : view.requests,
	});
	await page.route(`**${resource}`, (route) => route.fulfill({ json: threadView() }));
	serveUpdates(page, chatId, threadView);
	serveUpdates(page, unused, () => ({
		...view,
		thread: { ...view.thread, id: unused },
		requests: [],
		preview: secondPreview,
	}));
	const sentBodies: unknown[] = [];
	let failSend = false;
	await page.route(`**/api/agents/${chatId}/messages`, (route) => {
		if (failSend) return route.fulfill({ status: 409, json: { error: "agent-conflict" } });
		sentBodies.push(route.request().postDataJSON());
		return route.fulfill({ json: threadView() });
	});
	await page.route(
		(url) => url.pathname.includes("/preview/") && url.pathname.endsWith("/frames"),
		(route) => route.fulfill({ contentType: "image/png", body: frameImage }),
	);
	const captureWidth = 640;
	const captureHeight = 400;
	const captureImage = await page.evaluate(
		([width, height]: [number, number]) => {
			const canvas = document.createElement("canvas");
			canvas.width = width;
			canvas.height = height;
			const context = canvas.getContext("2d")!;
			context.fillStyle = "#304050";
			context.fillRect(0, 0, width, height);
			return canvas.toDataURL("image/jpeg", 0.9).slice("data:image/jpeg;base64,".length);
		},
		[captureWidth, captureHeight] as [number, number],
	);
	let captureElements: AgentPreviewElement[] = [
		{ x: 40, y: 40, width: 200, height: 120 },
		{ x: 80, y: 60, width: 60, height: 30 },
		{ x: 500, y: 300, width: 100, height: 60 },
	];
	let failCapture = false;
	await page.route(
		(url) => url.pathname.endsWith("/capture"),
		(route) =>
			failCapture
				? route.fulfill({ status: 500, json: {} })
				: route.fulfill({
						json: {
							image: captureImage,
							width: captureWidth,
							height: captureHeight,
							elements: captureElements,
						},
					}),
	);
	const dragButton = page.getByRole("button", { name: "Drag to select" });
	const pickButton = page.getByRole("button", { name: "Select element" });
	const previewTab = page.getByRole("tab", { name: "Web preview" });
	const chatTab = page.getByRole("tab", { name: "Chat log" });
	const sendButton = page.getByRole("button", { name: "Send message", exact: true });
	const composer = page.locator(".agent-draft textarea");
	const frame = page.locator(".preview-feedback-frame");
	const note = page.getByRole("textbox", { name: "Annotation comment" });
	const carousel = page.getByRole("list", { name: "Preview annotations" });
	const imagePoint = async (x: number, y: number) => {
		const box = (await frame.boundingBox())!;
		const scale = Math.min(box.width / captureWidth, box.height / captureHeight);
		return {
			x: box.x + (box.width - captureWidth * scale) / 2 + x * scale,
			y: box.y + (box.height - captureHeight * scale) / 2 + y * scale,
		};
	};
	const drag = async () => {
		const from = await imagePoint(300, 250);
		const to = await imagePoint(100, 100);
		await page.mouse.move(from.x, from.y);
		await page.mouse.down();
		await page.mouse.move(to.x, to.y, { steps: 5 });
		await page.mouse.up();
	};
	const save = async (comment: string) => {
		await note.fill(comment);
		await page.getByRole("button", { name: "Add annotation" }).click();
		await expect(frame).toHaveCount(0);
	};

	await page.setViewportSize({ width: 960, height: 960 });
	await page.goto(`/projects/forge/chats?chat=${chatId}`);
	await expect(page.getByRole("heading", { name: firstChat!.title })).toBeVisible({ timeout: 20_000 });
	await expect(previewTab).toHaveCount(0);
	firstThreadIdle = true;
	preview = { revision: 2, status: "streaming" };
	await expect(chatTab).toHaveAttribute("aria-selected", "true");
	await expect(page.getByRole("button", { name: secondChat.title, exact: true })).toBeVisible();
	await composer.fill("Keep this draft");
	await chatTab.press("ArrowRight");
	await expect(previewTab).toBeFocused();
	await expect(composer).toBeHidden();
	await expect(sendButton).toBeHidden();

	failCapture = true;
	await dragButton.click();
	await expect(page.getByRole("alert")).toHaveText("Could not capture the web preview screenshot. Try again.");
	failCapture = false;
	await pickButton.click();
	await expect(frame).toBeVisible();
	const outside = await imagePoint(10, 10);
	await page.mouse.click(outside.x, outside.y);
	await expect(page.getByText("No supported element here. Try dragging to select.")).toBeVisible();
	const inside = await imagePoint(110, 75);
	await page.mouse.click(inside.x, inside.y);
	await expect(page.getByRole("button", { name: "Add annotation" })).toBeDisabled();
	await save("Move this up");

	preview = { revision: 3, status: "streaming" };
	await expect(page.getByAltText("Live web preview")).toHaveAttribute("src", `${resource}/preview/3/frames`);
	captureElements = [];
	await pickButton.click();
	await expect(page.getByRole("alert")).toHaveText("Element selection is unavailable. Try dragging to select.");
	await dragButton.click();
	await expect(frame).toBeVisible();
	await drag();
	await save("Align this region");
	expect(sentBodies).toHaveLength(0);

	await page.getByRole("button", { name: secondChat.title, exact: true }).click();
	await expect(page.getByRole("heading", { name: secondChat.title })).toBeVisible();
	await expect(carousel).toHaveCount(0);
	secondPreview = { revision: 1, status: "streaming" };
	await previewTab.click();
	await dragButton.click();
	await expect(frame).toBeVisible();
	await drag();
	await save("Only on the second chat");

	await page.getByRole("button", { name: new RegExp(firstChat!.title) }).click();
	await expect(carousel.getByRole("listitem")).toHaveCount(2);
	await expect(carousel).toContainText("Move this up");
	await expect(carousel).toContainText("Align this region");
	await expect(composer).toHaveValue("Keep this draft");

	await page.setViewportSize({ width: 390, height: 844 });
	await previewTab.click();
	await expect(page.getByRole("heading", { name: firstChat!.title })).toBeVisible();
	await expect(composer).toBeHidden();
	await expect(carousel).toBeHidden();
	await expect(page.getByRole("group", { name: "Annotation tools" })).toBeVisible();
	await dragButton.click();
	await expect(frame).toBeVisible();
	const touch = await page.context().newCDPSession(page);
	await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [await imagePoint(200, 150)] });
	await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [await imagePoint(300, 250)] });
	await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
	await touch.detach();
	await save("Phone touch selection");
	await chatTab.click();
	await expect(carousel).toContainText("Phone touch selection");
	await page.getByRole("button", { name: "Remove annotation 3" }).click();
	await expect(carousel).not.toContainText("Phone touch selection");
	await composer.fill("");
	await expect(sendButton).toBeEnabled();

	failSend = true;
	await sendButton.click();
	await expect(page.locator(".forge-toast-viewport [role='alert']")).toHaveText(
		/Chat changed\. Refresh its status before trying again\. Your draft is preserved\./,
	);
	await expect(carousel.getByRole("listitem")).toHaveCount(2);
	expect(sentBodies).toHaveLength(0);
	failSend = false;
	await sendButton.click();
	await expect(carousel).toHaveCount(0);
	expect(sentBodies).toHaveLength(1);
	const sent = agentFollowUpSchema.parse(sentBodies[0]);
	expect(sent.text).toBe("");
	expect(sent.previewFeedback).toMatchObject([
		{ revision: 2, regions: [{ x: 80, y: 60, width: 60, height: 30, note: "Move this up" }] },
		{ revision: 3, regions: [{ x: 100, y: 100, width: 200, height: 150, note: "Align this region" }] },
	]);
	await expect(sendButton).toBeDisabled();
});

test("incremental transcript updates coalesce bursts, apply deltas and recover from a rejected patch", async ({
	page,
}) => {
	test.setTimeout(240_000);
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	const chatId = "123e4567-e89b-42d3-a456-426614174005";
	const previewChatId = "123e4567-e89b-42d3-a456-426614174120";
	const base = "/projects/forge/chats";
	const cursor = (revision: number) => `1:${chatId}:1:${revision}`;
	const view = {
		thread: {
			id: chatId,
			projectId: "123e4567-e89b-42d3-a456-426614174000",
			workspaceId: chatId,
			title: "Review repository navigation",
			createdAt: "2026-11-02T00:00:00.000Z",
			status: "running" as const,
		},
		items: [
			{ id: "user", role: "user" as const, text: "Review the navigation." },
			{
				id: "activity",
				role: "activity" as const,
				text: "",
				title: "git status",
				status: "completed" as const,
			},
			{ id: "answer", role: "assistant" as const, text: "Working tree clean." },
		],
		requests: [],
		truncated: false,
	};
	// The stream stays open: the first connection delivers an invalidation burst, later ones stay silent.
	let deliveries = 0;
	let broadcast: (() => void) | undefined;
	await page.route(`**/api/agents/${chatId}/events`, async (route) => {
		deliveries += 1;
		// Only the first connection serves the stream; reconnect attempts fail so the client falls back to polling.
		if (deliveries > 1) return route.abort("failed");
		const connection = new (await import("node:stream")).PassThrough();
		await route.fulfill({
			status: 200,
			headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
			body: connection as unknown as Buffer,
		});
		connection.on("error", () => {});
		broadcast = () => connection.write("data: tick\n\n");
		for (let tick = 0; tick < 40; tick++) broadcast();
		// Sustained activity keeps invalidating so the coalesced 250 ms reads continue.
		const ticker = setInterval(() => connection.write("data: tick\n\n"), 500);
		connection.on("close", () => clearInterval(ticker));
		// End the stream after a while: the client must survive the disconnect and keep the transcript current.
		setTimeout(() => connection.end(), 3_000);
	});
	const reads: (string | null)[] = [];
	let revision = 0;
	let rejectNext = false;
	// Match by pathname so cursor-bearing query strings still hit this route instead of the mock catch-all.
	await page.route(
		(url) => url.pathname === `/api/agents/${chatId}/updates`,
		(route) => {
			const request = new URL(route.request().url()).searchParams.get("cursor");
			reads.push(request);
			if (request === null) return route.fulfill({ json: { kind: "snapshot", cursor: cursor(revision), view } });
			if (rejectNext) {
				rejectNext = false;
				return route.fulfill({
					json: {
						kind: "delta",
						base: cursor(revision + 100),
						cursor: cursor(revision),
						metadata: { thread: view.thread, requests: [], truncated: false },
						removed: [],
						upserts: [],
					},
				});
			}
			// Each appended item lands after the three fixture items, so its final index grows with the revision.
			const item = { id: `stream-${revision}`, role: "assistant" as const, text: ` streamed ${revision}` };
			const index = 3 + revision;
			return route.fulfill({
				json: {
					kind: "delta",
					base: request,
					cursor: cursor(++revision),
					metadata: { thread: view.thread, requests: [], truncated: false },
					removed: [],
					upserts: [{ item, index }],
				},
			});
		},
	);
	const previewReads: (string | null)[] = [];
	page.on("request", (request) => {
		if (!new URL(request.url()).pathname.startsWith(`/api/agents/${previewChatId}/updates`)) return;
		previewReads.push(new URL(request.url()).searchParams.get("cursor"));
	});
	await page.goto(`${base}?chat=${chatId}`);
	const history = page.getByLabel("Conversation history");
	// Bootstrap uses a snapshot without a cursor; the invalidation burst coalesces into a couple of reads.
	await expect(history).toContainText("Review the navigation.", { timeout: 20_000 });
	await expect(history).toContainText("Working tree clean.");
	await page.waitForTimeout(1_000);
	expect(reads[0]).toBeNull();
	expect(reads.length).toBeLessThanOrEqual(6);
	// Steady-state polling applies one streamed item upsert per coalesced read, in order.
	await expect.poll(() => history.locator("text=streamed 0").count(), { timeout: 20_000 }).toBeGreaterThan(0);
	await expect(history).toContainText("Review the navigation.");
	await expect
		.poll(
			async () => {
				const text = (await history.textContent()) ?? "";
				const positions = ["streamed 0", "streamed 1", "streamed 2"].map((marker) => text.indexOf(marker));
				return positions.every(
					(position, index) => position >= 0 && (index === 0 || position > positions[index - 1]!),
				);
			},
			{ timeout: 30_000 },
		)
		.toBe(true);
	// A rejected patch keeps the last good view and re-bootstraps with a fresh snapshot.
	rejectNext = true;
	await expect.poll(() => reads.filter((read) => read === null).length, { timeout: 20_000 }).toBeGreaterThan(1);
	await expect(history).toContainText("Working tree clean.");
	// Switching chats clears the cursor: the other chat bootstraps from a snapshot without one.
	const secondChat = page.getByRole("button", { name: "Review the web preview", exact: true });
	await secondChat.click();
	await expect.poll(() => previewReads.length, { timeout: 20_000 }).toBeGreaterThan(0);
	expect(previewReads[0]).toBeNull();
	const firstChat = page.getByRole("button", { name: /^Review repository navigation/ });
	// Capture the null-cursor count before switching back so the switch bootstrap is the new read.
	const beforeSwitchBack = reads.filter((read) => read === null).length;
	await firstChat.click();
	await expect(history).toContainText("Review the navigation.");
	await expect
		.poll(() => reads.filter((read) => read === null).length, { timeout: 20_000 })
		.toBeGreaterThan(beforeSwitchBack);
	// A disconnect falls back to polling and keeps the transcript current.
	// role=status does not compute its accessible name from content, so match the text like tasks.spec.ts.
	await expect(page.getByText("Reconnecting to live updates…", { exact: true })).toBeVisible({
		timeout: 60_000,
	});
});

test("incremental updates keep approval replies and history recovery single-shot", async ({ page }) => {
	test.setTimeout(240_000);
	const mock = new MockApi();
	await mockProjectReads(page, mock);
	const chatId = "123e4567-e89b-42d3-a456-426614174005";
	const base = "/projects/forge/chats";
	const cursor = (revision: number) => `1:${chatId}:1:${revision}`;
	const thread = {
		id: chatId,
		projectId: "123e4567-e89b-42d3-a456-426614174000",
		workspaceId: chatId,
		title: "Review repository navigation",
		createdAt: "2026-11-02T00:00:00.000Z",
	};
	const baseItems = () => [
		{ id: "user", role: "user" as const, text: "Review the navigation." },
		{ id: "activity", role: "activity" as const, text: "", title: "git status", status: "completed" as const },
		{ id: "answer", role: "assistant" as const, text: "Working tree clean." },
	];
	let status: "waiting" | "uncertain" = "waiting";
	let requests: unknown[] = [
		{
			id: "preview-question",
			kind: "input" as const,
			description: "Choose the next step",
			questions: [
				{
					id: "scope",
					question: "Which scope should I use?",
					secret: false,
					options: ["Mobile navigation", "All navigation"],
				},
			],
		},
	];
	const reads: (string | null)[] = [];
	let revision = 0;
	let appended = 0;
	// Only the first connection serves the stream; reconnect attempts fail so the client stays on it.
	let broadcast: (() => void) | undefined;
	await page.route(`**/api/agents/${chatId}/events`, async (route) => {
		if (broadcast) return route.abort("failed");
		const connection = new (await import("node:stream")).PassThrough();
		await route.fulfill({
			status: 200,
			headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
			body: connection as unknown as Buffer,
		});
		connection.on("error", () => {});
		broadcast = () => connection.write("data: tick\n\n");
	});
	// Match by pathname so cursor-bearing query strings still hit this route instead of the mock catch-all.
	await page.route(
		(url) => url.pathname === `/api/agents/${chatId}/updates`,
		(route) => {
			const request = new URL(route.request().url()).searchParams.get("cursor");
			reads.push(request);
			const metadata = { thread: { ...thread, status }, requests, truncated: false };
			if (request === null)
				return route.fulfill({
					json: { kind: "snapshot", cursor: cursor(++revision), view: { ...metadata, items: baseItems() } },
				});
			const index = 3 + appended;
			appended += 1;
			return route.fulfill({
				json: {
					kind: "delta",
					base: request,
					cursor: cursor(++revision),
					metadata,
					removed: [],
					upserts: [
						{
							item: { id: `stream-${index}`, role: "assistant" as const, text: ` streamed ${index}` },
							index,
						},
					],
				},
			});
		},
	);
	const replies: unknown[] = [];
	let slowReply = false;
	await page.route(`**/api/agents/${chatId}/replies`, async (route) => {
		replies.push(route.request().postDataJSON());
		if (slowReply) await page.waitForTimeout(600);
		requests = [];
		status = "waiting";
		return route.fulfill({
			json: { thread: { ...thread, status }, items: baseItems(), requests: [], truncated: false },
		});
	});
	const resumes: unknown[] = [];
	await page.route(`**/api/agents/${chatId}/resume`, (route) => {
		resumes.push(route.request().postDataJSON());
		status = "waiting";
		return route.fulfill({
			json: {
				thread: { ...thread, status: "waiting" },
				items: [
					...baseItems(),
					{ id: "recovered", role: "assistant" as const, text: "Recovered history marker." },
				],
				requests: [],
				truncated: false,
			},
		});
	});
	await page.goto(`${base}?chat=${chatId}`);
	const history = page.getByLabel("Conversation history");
	// Bootstrap uses a snapshot without a cursor and renders the pending approval request.
	await expect(history).toContainText("Review the navigation.", { timeout: 20_000 });
	await expect(history).toContainText("Working tree clean.");
	const form = page.locator(".agent-request");
	await expect(form).toContainText("Choose the next step");
	await form.getByRole("button", { name: "Mobile navigation" }).click();
	const submit = form.getByRole("button", { name: "Submit answers" });
	await expect(submit).toBeEnabled();
	const nullReadsBefore = reads.filter((read) => read === null).length;
	slowReply = true;
	await submit.click();
	// Invalidations arriving while the reply mutation is in flight coalesce instead of racing it.
	await page.waitForTimeout(200);
	broadcast?.();
	await expect(form).toHaveCount(0, { timeout: 20_000 });
	// The accepted mutation clears the cursor: the next read is a fresh snapshot without one.
	await expect
		.poll(() => reads.filter((read) => read === null).length, { timeout: 20_000 })
		.toBeGreaterThan(nullReadsBefore);
	await page.waitForTimeout(1_000);
	broadcast?.();
	await page.waitForTimeout(1_000);
	// The approval is submitted exactly once even with invalidations during the in-flight mutation.
	expect(replies).toHaveLength(1);
	// An uncertain status recovers history through /resume exactly once, without replaying the approval.
	status = "uncertain";
	broadcast?.();
	await expect.poll(() => resumes.length, { timeout: 20_000 }).toBe(1);
	await expect(history).toContainText("Recovered history marker.");
	await page.waitForTimeout(1_000);
	broadcast?.();
	await page.waitForTimeout(1_000);
	expect(resumes).toHaveLength(1);
	expect(replies).toHaveLength(1);
	await expect(history).toContainText("Review the navigation.");
});

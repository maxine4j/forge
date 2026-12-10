import { expect, test, type Page } from "@playwright/test";

import { MockApi } from "../dev/mock-api.ts";

const chatId = "123e4567-e89b-42d3-a456-426614174005";
const runId = "123e4567-e89b-42d3-a456-426614174008";

const mockApiRoutes = async (page: Page) => {
	const api = new MockApi();
	await page.route(
		(url) => url.pathname.startsWith("/api/"),
		(route) => {
			const url = new URL(route.request().url());
			if (url.pathname.endsWith("/events"))
				return route.fulfill({ contentType: "text/event-stream", body: "data: connected\n\n" });
			const value = api.read(url);
			return value === undefined ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: value });
		},
	);
};

test("the Code tab click returns to the root listing", async ({ page }) => {
	await mockApiRoutes(page);
	await page.goto("/projects/forge/code?branch=feature%2Fnavigation&path=src&file=src%2Findex.ts");
	await expect(page.getByRole("textbox", { name: "File editor" })).toBeVisible();

	await page.getByRole("tab", { name: "Code", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/code");
	await expect(page.getByRole("combobox", { name: "Branch" })).toContainText("main");
	await expect(page.getByRole("button", { name: "src", exact: true })).toBeVisible();
	await expect(page.getByRole("button", { name: "package.json", exact: true })).toBeVisible();
	await expect(page.getByRole("region", { name: "README" })).toContainText("Forge");
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveCount(0);
});

test("the Chats tab click returns to the chat list", async ({ page }) => {
	await mockApiRoutes(page);
	await page.setViewportSize({ width: 1280, height: 900 });
	await page.goto("/projects/forge/chats");
	await page.getByRole("navigation", { name: "Chat sessions" }).getByRole("button").first().click();
	await expect(page).toHaveURL(`/projects/forge/chats?chat=${chatId}`);
	await expect(page.getByRole("heading", { name: "Review repository navigation" })).toBeVisible();

	await page.getByRole("tab", { name: "Chats", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/chats");
	await expect(page.getByText("Choose a chat or start a new one.")).toBeVisible();
	await expect(page.getByRole("navigation", { name: "Chat sessions" })).toBeVisible();
});

test("the Chats tab click shows the chat list on a phone", async ({ page }) => {
	await mockApiRoutes(page);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto(`/projects/forge/chats?chat=${chatId}`);
	await expect(page.getByRole("heading", { name: "Review repository navigation" })).toBeVisible();
	await expect(page.locator(".project-chat-list")).toBeHidden();

	await page.getByRole("tab", { name: "Chats", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/chats");
	await expect(page.locator(".project-chat-list")).toBeVisible();
	await expect(page.locator(".project-chat-detail")).toBeHidden();
	await expect(page.getByRole("navigation", { name: "Chat sessions" })).toBeVisible();
});

test("the Pipelines tab click returns to the run list", async ({ page }) => {
	await mockApiRoutes(page);
	await page.goto(`/projects/forge/pipelines/runs/${runId}`);
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toBeVisible();

	await page.getByRole("tab", { name: "Pipelines", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/pipelines");
	await expect(page.getByRole("heading", { name: "Pipeline runs" })).toBeVisible();
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toHaveCount(0);
	await expect(page.locator(".pipeline-history-row")).toHaveCount(2);

	await page.goBack();
	await expect(page).toHaveURL(`/projects/forge/pipelines/runs/${runId}`);
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toBeVisible();
});

test("Board, Backlog and Terminals keep their current tab behaviour", async ({ page }) => {
	await mockApiRoutes(page);
	await page.goto("/projects/forge/backlog?ticket=TASK-11");
	const backlog = page.getByRole("tab", { name: "Backlog", exact: true });
	// The selected Backlog tab keeps the open ticket instead of resetting it.
	await expect(backlog).toHaveAttribute("href", /\/projects\/forge\/backlog\?ticket=TASK-11/);
	await backlog.click();
	await expect(page).toHaveURL(/\/projects\/forge\/backlog\?ticket=TASK-11/);
	await page.getByRole("tab", { name: "Board", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/board");
	await page.getByRole("tab", { name: "Terminals", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/terminals");
	await page.getByRole("tab", { name: "Terminals", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/terminals");
	await page.getByRole("tab", { name: "Code", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/code");
});

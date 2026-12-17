import { defaultForgeSettings } from "@forge/contracts/settings";
import { expect, test, type WebSocketRoute } from "@playwright/test";
const id = "123e4567-e89b-42d3-a456-426614174000";
const project = { id, name: "Documentation", status: "ready", createdAt: "2026-11-02T00:00:00.000Z" };
const idle = { connection: "available", login: { state: "idle" } };

test("create/import and retry projects while account infrastructure is unavailable", async ({ page }) => {
	let projects: unknown[] = [];
	let created: unknown;
	const { promise: liveUpdates, resolve: connected } = Promise.withResolvers<WebSocketRoute>();
	await page.routeWebSocket("**/api/live", (socket) => connected(socket));
	await page.route("**/api/accounts", (route) => route.fulfill({ status: 503, json: { error: "internal-error" } }));
	await page.route("**/api/projects", async (route) => {
		if (route.request().method() === "POST") {
			created = route.request().postDataJSON();
			projects = [project];
			await route.fulfill({ status: 201, json: project });
		} else await route.fulfill({ json: projects });
	});
	await page.goto("/projects");
	await expect(page.getByText("No projects yet")).toBeVisible();
	await expect(page.getByRole("alert")).toContainText("Request failed");
	const open = page.getByRole("button", { name: "Create project", exact: true });
	const dialog = page.getByRole("dialog", { name: "New project" });
	await expect(dialog).toBeHidden();
	await expect(page.getByRole("button", { name: "Refresh repos" })).toHaveCount(0);
	await open.click();
	await expect(dialog.getByLabel("Project name")).toBeFocused();
	await page.keyboard.press("Escape");
	await expect(dialog).toBeHidden();
	await expect(open).toBeFocused();
	await open.click();
	await dialog.getByLabel("Project name").fill("Documentation");
	await dialog.getByLabel("Import repository (optional)").fill("https://github.com/example/docs.git");
	await dialog.getByRole("button", { name: "Create project", exact: true }).click();
	await expect(dialog).toBeHidden();
	await expect(open).toBeFocused();
	await expect(page.getByRole("heading", { name: "Documentation" })).toBeVisible();
	expect(created).toEqual({ name: "Documentation", source: "https://github.com/example/docs.git" });
	projects = [{ ...project, status: "failed" }];
	await page.route(`**/api/projects/${id}/retry`, (route) => route.fulfill({ json: project }));
	(await liveUpdates).send(JSON.stringify(["projects"]));
	await page.getByRole("button", { name: "Retry Documentation" }).click();
	await expect(page.getByText("Ready", { exact: true })).toBeVisible();
	await page.setViewportSize({ width: 390, height: 844 });
	await expect(page.getByRole("heading", { name: "Documentation" })).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("account verification code/link, completion, cancellation, uncertainty and explicit retry", async ({ page }) => {
	await page.clock.install();
	let codex: unknown = idle;
	await page.route("**/api/model-providers", (route) =>
		route.fulfill({ json: [{ id, name: "OpenAI", kind: "openai", retired: false }] }),
	);
	await page.route("**/api/settings", (route) => route.fulfill({ json: defaultForgeSettings }));
	await page.route("**/api/settings/disk-usage", (route) =>
		route.fulfill({
			json: { filesystem: null, entries: [], docker: null, pipelineBusy: false, mountCheckAvailable: true },
		}),
	);
	await page.route("**/api/settings/model-options", (route) => route.fulfill({ json: { models: [], skills: [] } }));
	await page.route("**/api/projects", (route) =>
		route.fulfill({
			json: [project, { ...project, id: "123e4567-e89b-42d3-a456-426614174001", name: "Homelab dashboard" }],
		}),
	);
	await page.route("**/api/accounts", (route) => route.fulfill({ json: { codex, github: idle } }));
	await page.route("**/api/accounts/codex/*", (route) => {
		const action = route.request().url().split("/").at(-1);
		codex =
			action === "cancel"
				? { connection: "available", login: { state: "cancelled" } }
				: {
						connection: "available",
						login: {
							state: "pending",
							userCode: "ABCD-EFGH",
							verificationUrl: "https://auth.openai.com/codex/device",
						},
					};
		return route.fulfill({ json: codex });
	});
	await page.goto("/projects");
	await page.getByRole("link", { name: "Settings", exact: true }).click();
	await page.getByRole("button", { name: "Edit OpenAI", exact: true }).click();
	const card = page.getByRole("region", { name: "ChatGPT" });
	await card.getByRole("button", { name: "Sign in" }).click();
	await expect(card.getByText("ABCD-EFGH")).toBeVisible();
	await page.screenshot({ path: "../../artifacts/forge/desktop.png", fullPage: true });
	await page.setViewportSize({ width: 390, height: 844 });
	await page.screenshot({ path: "../../artifacts/forge/mobile.png", fullPage: true });
	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(card.getByRole("link", { name: "Open verification page" })).toHaveAttribute(
		"href",
		"https://auth.openai.com/codex/device",
	);
	await card.getByRole("button", { name: "Cancel sign-in" }).click();
	await expect(card.getByText("Sign-in cancelled.")).toBeVisible();
	codex = { connection: "available", login: { state: "uncertain", failure: "connection-lost" } };
	await page.clock.fastForward(60_000);
	await expect(page.getByRole("alert")).toContainText("Previous sign-in outcome is unknown");
	await card.getByRole("button", { name: "Retry sign-in" }).click();
	await expect(card.getByText("ABCD-EFGH")).toBeVisible();
	codex = { connection: "available", account: { name: "owner@example.com" }, login: { state: "completed" } };
	await page.clock.fastForward(3000);
	await expect(card.getByText("owner@example.com")).toBeVisible();
	await expect(card.getByText("ABCD-EFGH")).toHaveCount(0);
});

test("a failed create refreshes durable failed intent for explicit retry", async ({ page }) => {
	let failed = false;
	await page.route("**/api/accounts", (route) => route.fulfill({ json: { codex: idle, github: idle } }));
	await page.route("**/api/projects", (route) => {
		if (route.request().method() === "POST") {
			failed = true;
			return route.fulfill({ status: 503, json: { error: "project-unavailable" } });
		}
		return route.fulfill({ json: failed ? [{ ...project, status: "failed" }] : [] });
	});
	await page.goto("/projects");
	await page.getByRole("button", { name: "Create project", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "New project" });
	await dialog.getByLabel("Project name").fill("Documentation");
	await dialog.getByRole("button", { name: "Create project", exact: true }).click();
	await expect(dialog.getByRole("alert")).toContainText("Repository operation failed");
	await expect(dialog.getByLabel("Project name")).toHaveValue("Documentation");
	await dialog.getByRole("button", { name: "Cancel" }).click();
	await page
		.getByRole("dialog", { name: "Unsaved changes" })
		.getByRole("button", { name: "Discard changes" })
		.click();
	await expect(page.getByRole("button", { name: "Retry Documentation" })).toBeVisible({ timeout: 1000 });
});

for (const width of [1280, 390]) {
	test(`repository creation protects Back and discards only its form at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.route("**/api/projects", (route) => route.fulfill({ json: [] }));
		await page.route("**/api/accounts", (route) => route.fulfill({ json: { codex: idle, github: idle } }));
		await page.goto("/projects");
		const open = page.getByRole("button", { name: "Create project", exact: true });
		await open.click();
		const dialog = page.getByRole("dialog", { name: "New project" });
		await dialog.getByLabel("Project name").fill("Draft repo");
		await page.goBack();
		const guard = page.getByRole("dialog", { name: "Unsaved changes" });
		await guard.getByRole("button", { name: "Keep editing" }).click();
		await expect(dialog.getByLabel("Project name")).toHaveValue("Draft repo");
		await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
		await guard.getByRole("button", { name: "Discard changes" }).click();
		await expect(dialog).toBeHidden();
		await expect(open).toBeFocused();
		await page.goForward();
		await expect(dialog.getByLabel("Project name")).toHaveValue("");
	});
}

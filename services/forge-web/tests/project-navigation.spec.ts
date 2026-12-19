import { expect, test, type Page } from "@playwright/test";

import { MockApi } from "../dev/mock-api.ts";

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

const switcherGroup = (page: Page) => page.getByRole("group", { name: "Switch project" });

const holdResponse = async (page: Page, path: string, query?: string) => {
	const { promise, resolve } = Promise.withResolvers<void>();
	await page.route(
		(url) => url.pathname === path && (query === undefined || url.searchParams.get("path") === query),
		async (route) => {
			await promise;
			await route.fallback();
		},
	);
	return resolve;
};

test("project reloads show a skeleton for the requested tab", async ({ page }) => {
	await mockApiRoutes(page);
	for (const tab of ["Code", "Chats", "Board", "Backlog", "Pipelines", "Terminals"]) {
		const releaseProjects = await holdResponse(page, "/api/projects");
		const path = `/projects/forge/${tab.toLowerCase()}`;
		await page.goto(path);
		await page.reload();
		try {
			const panel = page.getByRole("tabpanel", { name: tab, exact: true });
			await expect(panel.getByRole("status", { name: `Loading ${tab}` })).toBeAttached();
		} finally {
			releaseProjects();
		}
		await expect(page.getByRole("link", { name: "Forge", exact: true })).toBeVisible();
	}
});

test("the projects index shows placeholders while the project list loads", async ({ page }) => {
	await mockApiRoutes(page);
	const releaseProjects = await holdResponse(page, "/api/projects");
	await page.goto("/projects");
	try {
		await expect(page.getByRole("status", { name: "Loading projects" })).toBeAttached();
	} finally {
		releaseProjects();
	}
	await expect(page.getByRole("link", { name: "Open Forge" })).toBeVisible();
});

const checkCodeLoading = async (page: Page) => {
	await mockApiRoutes(page);
	const root = "/api/projects/123e4567-e89b-42d3-a456-426614174000/repository";
	const releaseBranches = await holdResponse(page, `${root}/branches`);
	const releaseTree = await holdResponse(page, `${root}/tree`);
	const releaseReadme = await holdResponse(page, `${root}/file`, "README.md");
	await page.goto("/projects/forge/code");
	try {
		const readme = page.locator(".repository-readme");
		await expect(page.getByRole("status", { name: "Loading branches" })).toBeAttached();
		await expect(page.getByText("No branches yet.")).toHaveCount(0);
		await expect(readme).toBeVisible();
		const branchesTop = (await readme.boundingBox())!.y;
		releaseBranches();
		await expect(page.getByRole("combobox", { name: "Branch" })).toBeVisible();
		await expect(page.getByRole("status", { name: "Loading files" })).toBeAttached();
		const filesTop = (await readme.boundingBox())!.y;
		expect(Math.abs(filesTop - branchesTop)).toBeLessThanOrEqual(2);
		releaseTree();
		await expect(page.getByRole("table", { name: "Repository files" })).toBeVisible();
		await expect(page.getByRole("status", { name: "Loading README" })).toBeAttached();
		const readmeTop = (await readme.boundingBox())!.y;
		expect(Math.abs(readmeTop - filesTop)).toBeLessThanOrEqual(8);
		releaseReadme();
		await expect(readme.getByRole("heading", { name: "Forge" })).toBeVisible();
		expect((await readme.boundingBox())?.y).toBe(readmeTop);
	} finally {
		releaseBranches();
		releaseTree();
		releaseReadme();
	}
};

test("Code reserves space for branches, files and README through successive loads", async ({ page }) => {
	await checkCodeLoading(page);
});

test("Code reserves the same space through successive loads on mobile", async ({ page }) => {
	await page.setViewportSize({ width: 390, height: 844 });
	await checkCodeLoading(page);
});

test("the project switcher keeps the selected tab for every project section", async ({ page }) => {
	await mockApiRoutes(page);
	const sections: [string, string][] = [
		["code", "Code"],
		["chats", "Chats"],
		["board", "Board"],
		["backlog", "Backlog"],
		["pipelines", "Pipelines"],
		["terminals", "Terminals"],
	];
	for (const [section, tab] of sections) {
		await page.goto(`/projects/forge/${section}`);
		await expect(page.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
		await page.getByRole("button", { name: "Switch project" }).click();
		await expect(switcherGroup(page).getByRole("link", { name: "Homelab dashboard", exact: true })).toHaveAttribute(
			"href",
			`/projects/homelab-dashboard/${section}`,
		);
		await expect(switcherGroup(page).getByRole("link", { name: "Forge", exact: true })).toHaveAttribute(
			"href",
			`/projects/forge/${section}`,
		);
		await switcherGroup(page).getByRole("link", { name: "Homelab dashboard", exact: true }).click();
		await expect(page).toHaveURL(`/projects/homelab-dashboard/${section}`);
		await expect(page.getByRole("tab", { name: tab, exact: true })).toHaveAttribute("aria-selected", "true");
		await expect(page.getByRole("tabpanel", { name: tab, exact: true })).toBeVisible();
	}
});

test("a project switch drops the source query, fragment and nested pipeline run selection", async ({ page }) => {
	await mockApiRoutes(page);
	await page.goto("/projects/homelab-dashboard/board?ticket=TASK-13#tickets");
	await expect(page.getByRole("tab", { name: "Board", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.getByRole("button", { name: "Switch project" }).click();
	await switcherGroup(page).getByRole("link", { name: "Forge", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/board");
	await expect(page.getByRole("tab", { name: "Board", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.goBack();
	await expect(page).toHaveURL(/\/projects\/homelab-dashboard\/board\?ticket=TASK-13(&tab=\w+)?#tickets$/);
	await expect(page.getByRole("tab", { name: "Board", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.goForward();
	await expect(page).toHaveURL("/projects/forge/board");
	await expect(page.getByRole("tab", { name: "Board", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.goto("/projects/homelab-dashboard/pipelines/runs/123e4567-e89b-42d3-a456-426614174018");
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toBeVisible();
	await page.getByRole("button", { name: "Switch project" }).click();
	await switcherGroup(page).getByRole("link", { name: "Forge", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/pipelines");
	await expect(page.getByRole("tab", { name: "Pipelines", exact: true })).toHaveAttribute("aria-selected", "true");
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toHaveCount(0);
});

test("the project switcher opens Code from a global page", async ({ page }) => {
	await mockApiRoutes(page);
	await page.goto("/projects/forge/board");
	await expect(page.getByRole("tab", { name: "Board", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.getByRole("link", { name: "Settings", exact: true }).click();
	await expect(page).toHaveURL("/settings");
	await page.getByRole("button", { name: "Switch project" }).click();
	await switcherGroup(page).getByRole("link", { name: "Homelab dashboard", exact: true }).click();
	await expect(page).toHaveURL("/projects/homelab-dashboard/code");
	await expect(page.getByRole("tab", { name: "Code", exact: true })).toHaveAttribute("aria-selected", "true");
	await expect(page.getByRole("tabpanel", { name: "Code", exact: true })).toBeVisible();
});

test("repository slugs are shareable and legacy paths preserve the section, query and fragment", async ({ page }) => {
	const api = new MockApi();
	const projectId = "123e4567-e89b-42d3-a456-426614174010";
	await page.route(
		(url) => url.pathname.startsWith("/api/"),
		(route) => {
			const json = api.read(new URL(route.request().url()));
			return route.fulfill({ status: json === undefined ? 404 : 200, json: json ?? { error: "not-found" } });
		},
	);
	await page.goto(`/repos/${projectId}/code?branch=main#reading`);
	await expect(page).toHaveURL("/projects/homelab-dashboard/code?branch=main#reading");
	const nav = page.getByRole("navigation", { name: "Forge" });
	await expect(nav.getByRole("link", { name: "Homelab dashboard", exact: true })).toHaveAttribute(
		"href",
		"/projects/homelab-dashboard/code",
	);
	await expect(page.getByRole("tab", { name: "Code", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.getByRole("button", { name: "Switch project" }).click();
	await page.getByRole("searchbox", { name: "Search projects" }).fill("forge");
	await expect(page.getByRole("link", { name: "Forge", exact: true })).toBeVisible();
	await expect(
		page
			.getByRole("group", { name: "Switch project" })
			.getByRole("link", { name: "Homelab dashboard", exact: true }),
	).toHaveCount(0);
	await page.getByRole("link", { name: "Forge", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/code");
	await page.goto(`/projects/${projectId}/pipelines?branch=main#runs`);
	await expect(page).toHaveURL("/projects/homelab-dashboard/pipelines?branch=main#runs");
	const chatId = "123e4567-e89b-42d3-a456-426614174090";
	await page.goto(`/projects/${projectId}/chats?chat=${chatId}`);
	await expect(page).toHaveURL(`/projects/homelab-dashboard/chats?chat=${chatId}`);
	await expect(page.getByRole("tab", { name: "Chats", exact: true })).toHaveAttribute("aria-selected", "true");
	await page.goto("/projects/homelab-dashboard");
	await expect(page).toHaveURL("/projects/homelab-dashboard/code");
	await page.getByRole("button", { name: "Switch project" }).click();
	await page.getByRole("link", { name: "View all projects" }).click();
	await expect(page.getByRole("link", { name: "Open Homelab dashboard" })).toHaveAttribute(
		"href",
		"/projects/homelab-dashboard/code",
	);
});

test("project navigation falls back to the home view when there are no projects", async ({ page }) => {
	await page.route("**/api/projects", (route) => route.fulfill({ json: [] }));
	await page.goto("/projects");
	const nav = page.getByRole("navigation", { name: "Forge" });
	await expect(nav.getByRole("link", { name: "Projects", exact: true })).toHaveAttribute("href", "/");
	await nav.getByRole("link", { name: "Projects", exact: true }).click();
	await expect(page).toHaveURL("/");
	await nav.getByRole("button", { name: "Switch project" }).click();
	await switcherGroup(page).getByRole("link", { name: "View all projects" }).click();
	await expect(page).toHaveURL("/projects");
});

for (const failedDuring of ["file preparation", "shell connection"]) {
	test(`a new terminal recovers from workspace failure during ${failedDuring}`, async ({ page }) => {
		const api = new MockApi();
		const projectId = "123e4567-e89b-42d3-a456-426614174000";
		const id = "123e4567-e89b-42d3-a456-426614174001";
		const replacementId = "123e4567-e89b-42d3-a456-426614174002";
		const createdAt = "2026-11-02T00:00:00.000Z";
		const original = {
			id,
			projectId,
			name: "Repository files",
			branch: `forge/workspace/${id}`,
			createdAt,
			status: failedDuring === "file preparation" ? "failed" : "ready",
		};
		const replacement = {
			...original,
			id: replacementId,
			branch: `forge/workspace/${replacementId}`,
			createdAt: "2026-11-03T00:00:00.000Z",
			status: "ready",
		};
		const session = {
			id: "123e4567-e89b-42d3-a456-426614174003",
			workspaceId: replacement.id,
			status: "running",
			cols: 80,
			rows: 24,
			createdAt,
		};
		let preparations = 0;
		let shells = 0;
		await page.route(
			(url) => url.pathname.startsWith("/api/"),
			(route) => {
				const url = new URL(route.request().url());
				const method = route.request().method();
				if (url.pathname === `/api/projects/${projectId}/workspaces`) {
					if (method === "POST") {
						preparations++;
						return route.fulfill({ status: 201, json: replacement });
					}
					return route.fulfill({ json: preparations ? [original, replacement] : [original] });
				}
				if (url.pathname === `/api/workspaces/${id}/terminal`)
					return route.fulfill({ status: 503, json: { error: "workspace-unavailable" } });
				if (url.pathname === `/api/workspaces/${replacement.id}/terminal`) {
					if (method === "POST") {
						shells++;
						return route.fulfill({ status: 201, json: session });
					}
					return route.fulfill({ json: shells ? { session } : {} });
				}
				const json = api.read(url);
				return route.fulfill({ status: json === undefined ? 404 : 200, json: json ?? { error: "not-found" } });
			},
		);
		await page.routeWebSocket("**/api/terminals/*/socket?after=*", (socket) => {
			socket.send(JSON.stringify({ type: "status", session }));
		});
		await page.goto("/projects/forge/terminals");
		const recover = page.getByRole("button", { name: "New terminal", exact: true });
		await expect(recover).toBeVisible();
		expect(preparations).toBe(0);
		await recover.click();
		await expect(page.getByRole("region", { name: "Terminal", exact: true })).toContainText("Connected");
		await page.reload();
		await expect(page.getByRole("region", { name: "Terminal", exact: true })).toContainText("Connected");
		expect(preparations).toBe(1);
		expect(shells).toBe(1);
	});
}

test("dark project tabs hide infrastructure and keep model account setup in Settings", async ({ page }) => {
	const projectId = "123e4567-e89b-42d3-a456-426614174000";
	const id = "123e4567-e89b-42d3-a456-426614174001";
	const head = "a".repeat(40);
	const createdAt = "2026-11-02T00:00:00.000Z";
	const workspace = {
		id,
		projectId,
		name: "Project files",
		branch: `forge/workspace/${id}`,
		head,
		baseSha: head,
		status: "ready",
		createdAt,
	};
	let prepared = false;
	let preparations = 0;
	let shells = 0;
	const session = {
		id: "123e4567-e89b-42d3-a456-426614174002",
		workspaceId: id,
		status: "running",
		cols: 80,
		rows: 24,
		createdAt,
	};
	await page.route(
		(url) => url.pathname.startsWith("/api/"),
		(route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/api/model-providers")
				return route.fulfill({ json: [{ id, name: "OpenAI", kind: "openai", retired: false }] });
			if (path === "/api/projects")
				return route.fulfill({ json: [{ id: projectId, name: "Forge", status: "ready", createdAt }] });
			if (path === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			if (path.endsWith("/branches")) return route.fulfill({ json: [{ name: "main", sha: head }] });
			if (path.endsWith("/pipelines")) return route.fulfill({ json: { commit: head, workflows: [] } });
			if (path.endsWith("/pipeline-runs")) return route.fulfill({ json: { runs: [], hasMore: false } });
			if (path.endsWith("/workspaces")) {
				if (route.request().method() === "POST") {
					preparations++;
					prepared = true;
					return route.fulfill({ status: 201, json: workspace });
				}
				return route.fulfill({ json: prepared ? [workspace] : [] });
			}
			if (path.endsWith("/tree"))
				return route.fulfill({
					json: {
						path: "",
						head,
						entries: [{ path: "readme.md", name: "readme.md", kind: "file" }],
						truncated: false,
					},
				});
			if (path.endsWith("/diff")) {
				const empty = { files: [], patch: "", truncated: false };
				return route.fulfill({
					json: {
						comparison: "merge-base(main, workspace)..workspace",
						head,
						baseSha: head,
						branch: empty,
						staged: empty,
						unstaged: empty,
						untracked: empty,
					},
				});
			}
			if (path.endsWith("/terminal")) {
				if (route.request().method() === "POST") {
					shells++;
					return route.fulfill({ status: 201, json: session });
				}
				return route.fulfill({ json: shells ? { session } : {} });
			}
			if (path.endsWith("/pull-requests")) return route.fulfill({ json: [] });
			if (path.endsWith("/agents")) return route.fulfill({ json: [] });
			return route.fulfill({ status: 404, json: {} });
		},
	);
	await page.routeWebSocket("**/api/terminals/*/socket?after=*", (socket) => {
		socket.send(JSON.stringify({ type: "status", session }));
	});
	await page.goto("/projects");
	await expect(page.getByRole("link", { name: "Open Forge" })).toHaveAttribute("href", "/projects/forge/code");
	await expect(page.getByRole("button", { name: "Sign in", exact: true })).toHaveCount(0);
	await page.getByRole("link", { name: "Open Forge" }).click();
	await expect(page).toHaveURL("/projects/forge/code");
	for (const size of [
		{ width: 1280, height: 900 },
		{ width: 448, height: 960 },
		{ width: 820, height: 820 },
	]) {
		await page.setViewportSize(size);
		const header = page.getByRole("banner");
		await expect(header.getByRole("link", { name: "Forge home" })).toBeVisible();
		await expect(header.getByRole("heading")).toHaveCount(0);
		await expect(
			page
				.getByRole("region", { name: "Project", exact: true })
				.getByRole("heading", { name: "Forge", exact: true }),
		).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	}
	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(page.getByRole("button", { name: "readme.md", exact: true })).toBeVisible();
	expect(prepared).toBe(false);
	expect(preparations).toBe(0);
	await expect(page.getByText(/workspace/i)).toHaveCount(0);
	await expect(page.getByText(head, { exact: false })).toHaveCount(0);
	await expect(page.getByRole("tab", { name: "Agents", exact: true })).toHaveCount(0);
	for (const name of ["Pipelines"]) {
		await page.getByRole("tab", { name, exact: true }).click();
		await expect(page.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true");
		await expect(page.getByRole("tabpanel", { name, exact: true })).toContainText("No pipeline runs yet");
	}
	await page.getByRole("tab", { name: "Code", exact: true }).click();
	await page.getByRole("tab", { name: "Terminals", exact: true }).click();
	await expect(page.getByRole("tabpanel", { name: "Terminals", exact: true })).toBeVisible();
	await expect(page.getByRole("region", { name: "Terminal", exact: true })).toContainText("Connected");
	await expect(page.getByRole("button", { name: "Create shell", exact: true })).toHaveCount(0);
	expect(shells).toBe(1);
	await page.reload();
	await expect(page.getByRole("region", { name: "Terminal", exact: true })).toContainText("Connected");
	expect(shells).toBe(1);
	await page.getByRole("link", { name: "Settings", exact: true }).click();
	await expect(page).toHaveURL("/settings");
	const editProvider = page.getByRole("button", { name: "Edit OpenAI", exact: true });
	await expect(editProvider).toBeVisible();
	await expect(page.getByRole("tablist", { name: "Project sections" })).toBeHidden();
	await page.goBack();
	await expect(page).toHaveURL("/projects/forge/terminals");
	await expect(page.getByRole("region", { name: "Terminal", exact: true })).toContainText("Connected");
	expect(shells).toBe(1);
	await page.goForward();
	await editProvider.click();
	await expect(page.getByRole("region", { name: "ChatGPT" })).toBeVisible();
	await page.getByRole("dialog", { name: "Model provider" }).getByRole("button", { name: "Cancel" }).click();
	await expect(page).toHaveURL("/settings");
	await page.goBack();
	await page.getByRole("tab", { name: "Code", exact: true }).click();
	await expect(page.getByRole("button", { name: "readme.md", exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Switch project" }).click();
	await page.getByRole("link", { name: "View all projects" }).click();
	await page.getByRole("link", { name: "Open Forge" }).click();
	await expect(page.getByRole("button", { name: "readme.md", exact: true })).toBeVisible();
	expect(preparations).toBe(1);
	await page.setViewportSize({ width: 390, height: 844 });
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	expect(await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme)).toBe("dark");
	for (const size of [
		{ width: 1280, height: 900 },
		{ width: 448, height: 960 },
		{ width: 820, height: 820 },
	]) {
		await page.setViewportSize(size);
		await page.getByRole("tab", { name: "Pipelines", exact: true }).click();
		await expect(page.getByRole("tab", { name: "Pipelines", exact: true })).toHaveAttribute(
			"aria-selected",
			"true",
		);
		const spacing = () =>
			page.getByRole("tablist", { name: "Project sections" }).evaluate((tabs) => {
				const bounds = tabs.getBoundingClientRect();
				return {
					top: bounds.top - document.querySelector("header")!.getBoundingClientRect().bottom,
					left: bounds.left,
					height: bounds.height,
					bottom: getComputedStyle(tabs).marginBottom,
				};
			});
		const expected = await spacing();
		for (const name of ["Code", "Pipelines", "Board", "Backlog"]) {
			await page.getByRole("tab", { name, exact: true }).click();
			await expect(page.getByRole("tab", { name, exact: true })).toHaveAttribute("aria-selected", "true");
			await expect.poll(spacing, `${name} spacing at ${size.width}px`).toEqual(expected);
		}
	}
	await page.goto("/missing");
	await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
	await page.goto(`/projects/missing/code`);
	await expect(page.getByRole("heading", { name: "Project unavailable" })).toBeVisible();
});

test("the global header orders the bell, Costs and settings as equal squares and retains project drafts through Costs", async ({
	page,
}) => {
	await mockApiRoutes(page);
	const nav = page.getByRole("banner").getByRole("navigation", { name: "Forge", exact: true });
	const costsLink = page.getByRole("link", { name: "Costs", exact: true });
	await page.goto("/projects/forge/code");
	await page.getByRole("button", { name: "README.md", exact: true }).click();
	const editor = page.getByRole("textbox", { name: "File editor" });
	await expect(editor).toBeVisible();
	await editor.fill("retained draft");
	await expect(page.getByRole("tab", { name: "README.md*", exact: true })).toBeVisible();
	for (const size of [
		{ width: 1280, height: 900 },
		{ width: 390, height: 844 },
	]) {
		await page.setViewportSize(size);
		const labels = await nav
			.locator("a.global-icon")
			.evaluateAll((links) =>
				links.map((link) => link.getAttribute("aria-label")?.replace(/\s*\(\d+\)$/u, "") ?? ""),
			);
		expect(labels).toEqual(["Notifications", "Costs", "Settings"]);
		const boxes = await nav.locator("a.global-icon").evaluateAll((links) =>
			links.map((link) => {
				const bounds = link.getBoundingClientRect();
				return { width: bounds.width, height: bounds.height };
			}),
		);
		expect(boxes).toHaveLength(3);
		for (const bounds of boxes) expect(bounds.width).toBe(bounds.height);
		expect(boxes.map((bounds) => bounds.width)).toEqual(Array(3).fill(boxes[0]!.width));
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	}
	await expect(costsLink).not.toHaveAttribute("aria-current");
	await costsLink.focus();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL("/costs");
	await expect(costsLink).toHaveAttribute("aria-current", "page");
	await expect(page.getByRole("heading", { name: "Costs", exact: true })).toBeVisible();
	await page.goBack();
	await expect(page).toHaveURL(/\/projects\/forge\/code/);
	await expect(editor).toContainText("retained draft");
});

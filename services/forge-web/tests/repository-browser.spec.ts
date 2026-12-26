import { expect, test, type Page } from "@playwright/test";

import { chooseDropdown, expectDropdownValue } from "./dropdown-helpers.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const id = "123e4567-e89b-42d3-a456-426614174001";
const date = "2026-11-02T00:00:00.000Z";
const head = "a".repeat(40);
const commit = { sha: head, subject: "Add documentation", author: "Owner", date };
const entries = [
	{ name: "src", path: "src", kind: "directory" },
	{ name: "README.md", path: "README.md", kind: "file" },
	...Array.from({ length: 12 }, (_, i) => ({ name: `file-${i}.ts`, path: `file-${i}.ts`, kind: "file" })),
].map((e) => ({ ...e, lastCommit: commit, lastChangedAt: date }));

const selectBranch = async (page: Page, branch: string): Promise<void> => {
	const picker = await page.getByRole("combobox", { name: "Branch" }).elementHandle();
	if (!picker) throw new Error("Branch picker unavailable");
	const previous = (await picker.textContent())?.trim();
	await chooseDropdown(page.getByRole("combobox", { name: "Branch" }), branch);
	// Branch views stay mounted. Wait for this specific control to retire before
	// resolving another action against the newly visible branch.
	if (previous !== branch) await picker.waitForElementState("hidden");
	await expectDropdownValue(page.getByRole("combobox", { name: "Branch" }), branch);
};

test.beforeEach(async ({ page }) => {
	await page.route(
		(url) => url.pathname.startsWith("/api/"),
		(route) => {
			const url = new URL(route.request().url());
			const path = url.pathname;
			const json = (value: unknown) => route.fulfill({ json: value });
			if (path === "/api/accounts")
				return json({
					codex: { connection: "available", login: { state: "idle" } },
					github: { connection: "available", login: { state: "idle" } },
				});
			if (path === "/api/projects")
				return json([
					{ id: projectId, name: "Forge", status: "ready", createdAt: date, upstreamSyncAvailable: true },
				]);
			if (path.endsWith("/workspaces"))
				return json([
					{
						id,
						projectId,
						name: "Project files",
						branch: `forge/workspace/${id}`,
						head,
						baseSha: head,
						createdAt: date,
						status: "ready",
					},
				]);
			if (path.endsWith("/branches"))
				return json([
					{ name: "main", sha: head },
					{ name: "feature", sha: "b".repeat(40) },
					{ name: "feature/navigation", sha: "b".repeat(40) },
				]);
			if (path.endsWith("/history"))
				return json({
					head,
					commits: [{ ...commit, subject: `${url.searchParams.get("branch")} commit` }],
					hasMore: false,
				});
			if (path.endsWith("/upstream-sync")) return json({ state: "ready", branch: "main", ahead: 0, behind: 0 });
			if (path.endsWith("/upstream-sync/recovery")) return json(null);
			if (path.endsWith("/tree-metadata")) {
				const dir = url.searchParams.get("path") ?? "";
				const values = dir === "src" ? [{ path: "src/index.ts", kind: "file" }] : entries;
				return json(
					path.includes("/repository/")
						? {
								head,
								path: dir,
								entries: values.map(({ path }) => ({ path, lastCommit: commit })),
							}
						: json({ error: "not-found" }),
				);
			}
			if (path.endsWith("/tree")) {
				const dir = url.searchParams.get("path") ?? "";
				const values = dir
					? [
							{
								name: "index.ts",
								path: "src/index.ts",
								kind: "file",
								lastChangedAt: date,
							},
						]
					: entries;
				return json(
					path.includes("/repository/")
						? {
								head,
								path: dir,
								entries: values.map(({ name, path, kind }) => ({ name, path, kind })),
								truncated: false,
							}
						: {
								path: dir,
								entries: values.map(({ name, path, kind, lastChangedAt }) => ({
									name,
									path,
									kind,
									lastChangedAt,
								})),
								truncated: false,
							},
				);
			}
			if (path.endsWith("/file")) {
				const file = url.searchParams.get("path") ?? "";
				const content =
					file === "README.md" ? "# Forge documentation\n\nA useful project." : "export const value = 1;";
				return json(
					path.includes("/repository/")
						? { path: file, content }
						: { path: file, content, version: "1".repeat(64) },
				);
			}
			if (path.endsWith("/diff")) {
				const empty = { files: [], patch: "", truncated: false };
				return json({
					head,
					baseSha: head,
					comparison: "merge-base(main, workspace)..workspace",
					branch: empty,
					staged: empty,
					unstaged: empty,
					untracked: empty,
				});
			}
			if (path.endsWith("/pull-requests")) return json([]);
			return route.fulfill({ status: 404, json: {} });
		},
	);
	await page.goto("/projects");
	await page.getByRole("link", { name: "Open Forge" }).click();
});

test("editor sidebar shows every root file without expansion controls", async ({ page }) => {
	await expect(page.getByRole("button", { name: "file-0.ts", exact: true })).toBeVisible();
	await expect(page.getByRole("navigation", { name: "File path" })).toHaveCount(0);
	await page.getByRole("button", { name: "file-0.ts", exact: true }).click();
	await expect(page.getByRole("navigation", { name: "File path" })).toBeVisible();
	await expect(page.locator(".repository-sidebar .tree-entry")).toHaveCount(14);
	await expect(page.getByRole("button", { name: /Show all|Show fewer/ })).toHaveCount(0);
});

test("clicking the Code tab returns to the root listing and keeps open editor tabs", async ({ page }) => {
	await selectBranch(page, "feature");
	await expect(page).toHaveURL("/projects/forge/code?branch=feature");
	await page.getByRole("button", { name: "Commit history", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/code?branch=feature&view=history");
	await expect(page.getByRole("region", { name: "Commit history" })).toBeVisible();
	await page.getByRole("button", { name: "Back to files" }).click();
	await expect(page).toHaveURL("/projects/forge/code?branch=feature");
	await page.getByRole("button", { name: "src", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/code?branch=feature&path=src");
	await page.getByRole("button", { name: "index.ts", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/code?branch=feature&path=src&file=src%2Findex.ts");
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("export const value = 1;");
	await page.getByRole("textbox", { name: "File editor" }).fill("export const value = 2;");
	await expect(page.getByRole("tab", { name: "src/index.ts*", exact: true })).toBeVisible();

	await page.getByRole("tab", { name: "Code", exact: true }).click();
	await expect(page).toHaveURL("/projects/forge/code");
	await expect(page.getByRole("combobox", { name: "Branch" })).toContainText("main");
	await expect(page.getByRole("button", { name: "file-0.ts", exact: true })).toBeVisible();
	await expect(page.getByRole("region", { name: "README" })).toContainText("A useful project.");
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveCount(0);
	// The browsing branch stays mounted, so its draft survives the reset.
	await expect(page.locator(".editor-tab").filter({ hasText: "index.ts" })).toContainText("index.ts*");

	await page.goBack();
	await expect(page).toHaveURL("/projects/forge/code?branch=feature&path=src&file=src%2Findex.ts");
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("export const value = 2;");
	await page.goForward();
	await expect(page).toHaveURL("/projects/forge/code");
	await expect(page.getByRole("button", { name: "src", exact: true })).toBeVisible();
});

for (const width of [1280, 820, 390]) {
	test(`shared Backlog and project controls fit at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		await page.route("**/api/tickets?includeArchived=true", (route) => route.fulfill({ json: [] }));
		await page.route("**/api/epics", (route) => route.fulfill({ json: [] }));
		await page.route("**/api/task-agents", (route) => route.fulfill({ json: [] }));
		await page.route("**/api/model-providers", (route) => route.fulfill({ json: [] }));
		await page.route("**/api/board/settings", (route) =>
			route.fulfill({ json: { dispatch: "stopped", autoSyncMain: false } }),
		);
		const metrics = async (name: string) => {
			const tabs = page.getByRole("tablist", { name });
			const read = () =>
				tabs.evaluate((bar) => {
					const tab = bar.querySelector('[role="tab"]')!;
					const style = getComputedStyle(tab);
					return {
						height: bar.getBoundingClientRect().height,
						tabHeight: tab.getBoundingClientRect().height,
						font: style.font,
						padding: style.padding,
					};
				});
			let measured: Awaited<ReturnType<typeof read>> | undefined;
			await expect
				.poll(async () => {
					measured = await read();
					return measured.tabHeight;
				})
				.toBeGreaterThan(0);
			return measured!;
		};
		await page.goto(`/projects/${projectId}/backlog`);
		const tasks = await metrics("Project sections");
		const nav = page.getByRole("navigation", { name: "Forge" });
		const rightInset = await nav.evaluate((element) => {
			const header = element.parentElement!;
			return (
				header.getBoundingClientRect().right
				- element.getBoundingClientRect().right
				- Number.parseFloat(getComputedStyle(header).paddingRight)
			);
		});
		expect(rightInset).toBeCloseTo(0, 0);
		await expect(nav.getByRole("link", { name: /^Notifications/ })).toBeVisible();
		await page.screenshot({ path: `../../artifacts/forge/tasks-toolbar-${width}.png` });
		await page.goto(`/projects/${projectId}/code`);
		await expect(page.getByRole("combobox", { name: "Branch" })).toBeVisible();
		expect(await metrics("Project sections")).toEqual(tasks);
		const branch = page.getByRole("combobox", { name: "Branch" });
		const sync = page.getByRole("button", { name: /Sync/ });
		await expect(branch).toHaveCSS("min-height", "36px");
		await expect(sync).toHaveCSS("min-height", "36px");
		const branchBox = (await branch.boundingBox())!;
		const syncBox = (await sync.boundingBox())!;
		expect(branchBox.height).toBe(36);
		expect(syncBox.height).toBe(36);
		if (width >= 820) expect(branchBox.y).toBe(syncBox.y);
		await page.screenshot({ path: `../../artifacts/forge/code-toolbar-${width}.png` });
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	});

	test(`long branch controls wrap and keyboard selection fits at ${width}px`, async ({ page }) => {
		const longBranch = `feature/${"long-branch-name-".repeat(14)}end`;
		await page.setViewportSize({ width, height: 900 });
		await page.route("**/repository/branches", (route) =>
			route.fulfill({
				json: [
					{ name: "main", sha: head },
					{ name: longBranch, sha: head },
				],
			}),
		);
		await page.route("**/repository/upstream-sync", (route) =>
			route.fulfill({
				json: {
					state: "ready",
					branch: longBranch,
					ahead: 12,
					behind: 34,
				},
			}),
		);
		await page.reload();
		let picker = page.getByRole("combobox", { name: "Branch" });
		await picker.press("Enter");
		await picker.press("End");
		const popup = page.getByRole("listbox", { name: "Branch" });
		await expect(popup.getByRole("option", { name: longBranch, exact: true })).toBeVisible();
		const box = (await popup.boundingBox())!;
		expect(box.x).toBeGreaterThanOrEqual(0);
		expect(box.x + box.width).toBeLessThanOrEqual(width);
		await picker.press("Enter");
		picker = page.getByRole("combobox", { name: "Branch" });
		await expect(picker).toContainText(longBranch);
		await expect(page.getByRole("listbox", { name: "Branch" })).toBeHidden();
		await picker.press("Enter");
		await picker.press("Escape");
		await expect(picker).toBeFocused();
		await expect(picker.locator(".dropdown-label")).toHaveCSS("text-overflow", "ellipsis");
		const sync = page.getByRole("button", { name: /Sync/ });
		await expect(sync).toContainText("↑12 ↓34 Sync");
		await expect(sync.getByLabel("Target branch")).toHaveText(longBranch);
		await page.screenshot({ path: `../../artifacts/forge/code-toolbar-long-${width}.png` });
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	});
}

test("an eligible empty repository shows unavailable sync without fabricating a branch", async ({ page }) => {
	await page.route("**/repository/branches", (route) => route.fulfill({ json: [] }));
	await page.reload();
	await expect(page.getByText("No branches yet.")).toBeVisible();
	const sync = page.getByRole("button", { name: "Sync", exact: true });
	await expect(sync).toBeDisabled();
	await expect(sync).toHaveCSS("min-height", "36px");
	await expect(sync).toHaveAttribute("title", "The upstream default branch must exist locally before syncing.");
	await expect(page.getByRole("combobox", { name: "Branch" })).toHaveCount(0);
});

test("Code shows neutral sync controls while loading branches", async ({ page }) => {
	const branches = Promise.withResolvers<void>();
	await page.route("**/repository/branches", async (route) => {
		await branches.promise;
		await route.fallback();
	});
	await page.reload();
	try {
		await expect(page.getByRole("status", { name: "Loading branches" })).toBeAttached();
		const placeholder = page.locator(".repository-toolbar.skeleton-controls");
		await expect(placeholder.getByText("Sync", { exact: true })).toBeVisible();
		await expect(placeholder.locator("[aria-label='Upstream sync options']")).toBeVisible();
		await expect(placeholder.locator(".primary")).toHaveCount(0);
	} finally {
		branches.resolve();
	}
	await expect(page.getByRole("button", { name: /^Sync/ })).toHaveText("Sync main");
});

test("Force sync requires confirmation and refreshes the reset branch", async ({ page }) => {
	let posts = 0;
	await page.route("**/repository/upstream-sync", async (route) => {
		if (route.request().method() === "GET") {
			return route.fulfill({ json: { state: "ready", branch: "main", ahead: posts ? 0 : 1, behind: 0 } });
		}
		expect(route.request().method()).toBe("POST");
		expect(route.request().postDataJSON()).toEqual({ force: true });
		posts++;
		return route.fulfill({ json: { head: "b".repeat(40), branch: "main" } });
	});
	await page.route(/\/repository\/file\?/, (route) => {
		const path = new URL(route.request().url()).searchParams.get("path");
		if (path !== "file-0.ts") return route.fallback();
		return route.fulfill({ json: { path, content: posts ? "upstream file" : "Forge file" } });
	});
	await page.reload();
	await page.getByRole("button", { name: "file-0.ts", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("Forge file");

	const actions = page.getByRole("button", { name: "Upstream sync options" });
	const forceSync = page.getByRole("button", { name: "Force sync", exact: true });
	const dialog = page.getByRole("dialog", { name: "Force sync" });
	await expect(forceSync).toBeHidden();
	await actions.click();
	await forceSync.click();
	await expect(dialog).toHaveAccessibleDescription(/data loss/i);
	const cancel = dialog.getByRole("button", { name: "Cancel" });
	await expect(cancel).toBeFocused();
	await cancel.click();
	await expect(dialog).toBeHidden();
	await expect(actions).toBeFocused();
	expect(posts).toBe(0);

	await actions.click();
	await forceSync.click();
	await dialog.getByRole("button", { name: "Force sync" }).click();
	await expect(dialog).toBeHidden();
	await expect(page.getByText("main reset to upstream.")).toBeVisible();
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("upstream file");
	await expect(page.getByRole("button", { name: /Sync/ })).toHaveText("Sync main");
	expect(posts).toBe(1);
});

test("Code shows main drift, refreshes after sync, and reports merge conflicts", async ({ page }) => {
	let counts = { branch: "main", ahead: 2, behind: 1 };
	let posts = 0;
	let conflict = false;
	let pending = Promise.withResolvers<void>();
	await page.route("**/repository/upstream-sync", async (route) => {
		if (route.request().method() === "GET") return route.fulfill({ json: { state: "ready", ...counts } });
		expect(route.request().method()).toBe("POST");
		posts++;
		await pending.promise;
		if (conflict) return route.fulfill({ status: 409, json: { error: "upstream-sync-conflict" } });
		counts = { branch: "main", ahead: 0, behind: 0 };
		return route.fulfill({ json: { head: "b".repeat(40), branch: "main" } });
	});
	await page.route(/\/repository\/file\?/, (route) => {
		const path = new URL(route.request().url()).searchParams.get("path");
		if (path !== "file-0.ts") return route.fallback();
		return route.fulfill({
			json: {
				path,
				content: posts === 2 ? "updated after failed push" : posts ? "updated by GitHub" : "original file",
			},
		});
	});
	await page.reload();
	const sync = page.getByRole("button", { name: /Sync/ });
	const spinner = sync.locator(".repository-sync-spinner");
	await expect(sync).toHaveText("↑2 ↓1 Sync main");
	await expect(sync).toHaveClass(/\bprimary\b/);
	expect(posts).toBe(0);
	await page.getByRole("button", { name: "file-0.ts", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("original file");
	await sync.click();
	try {
		await expect(sync).toHaveText("↑2 ↓1 Syncing… main");
		await expect(sync).toBeDisabled();
		await expect(sync).toHaveAttribute("aria-busy", "true");
		await expect(sync).toHaveCSS("min-height", "36px");
		await expect(spinner).toBeVisible();
		await expect(spinner).toHaveAttribute("aria-hidden", "true");
		await expect(spinner).toHaveCSS("animation-name", "repository-sync-spin");
		await page.emulateMedia({ reducedMotion: "reduce" });
		await expect(spinner).toBeVisible();
		await expect(spinner).toHaveCSS("animation-name", "none");
	} finally {
		pending.resolve();
	}
	await expect(sync).toHaveText("Sync main");
	await expect(sync).not.toHaveClass(/\bprimary\b/);
	await expect(sync).toBeEnabled();
	await expect(sync).toHaveAttribute("aria-busy", "false");
	await expect(spinner).toHaveCount(0);
	await expect(page.getByRole("status").filter({ hasText: "main synced with upstream." })).toBeVisible();
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("updated by GitHub");
	expect(posts).toBe(1);

	await selectBranch(page, "feature");
	await expect(sync).toBeVisible();
	conflict = true;
	counts = { branch: "main", ahead: 1, behind: 1 };
	await selectBranch(page, "main");
	await expect(sync).toContainText("↑1 ↓1");
	pending = Promise.withResolvers<void>();
	await sync.click();
	try {
		await expect(sync).toHaveText("↑1 ↓1 Syncing… main");
		await expect(sync).toBeDisabled();
		await expect(sync).toHaveAttribute("aria-busy", "true");
		await expect(spinner).toBeVisible();
	} finally {
		pending.resolve();
	}
	await expect(page.getByRole("alert")).toContainText("cannot be merged automatically");
	await expect(sync).toHaveText("↑1 ↓1 Sync main");
	await expect(sync).toBeEnabled();
	await expect(sync).toHaveAttribute("aria-busy", "false");
	await expect(spinner).toHaveCount(0);
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("updated after failed push");
});

for (const outcome of ["synced", "partial"] as const) {
	test(`Code recovery retains the same transcript through dismissal and reload (${outcome})`, async ({ page }) => {
		await page.clock.install();
		const recoveryId = "123e4567-e89b-42d3-a456-426614174002";
		const agentId = "123e4567-e89b-42d3-a456-426614174003";
		const threadId = "123e4567-e89b-42d3-a456-426614174004";
		let phase = "";
		let posts = 0;
		let reads = 0;
		let transcript = "Inspecting the local commits.";
		const state = () =>
			phase
				? {
						id: recoveryId,
						phase,
						branch: "main",
						...(phase !== "offered" && { threadId }),
					}
				: null;
		await page.route("**/repository/upstream-sync", (route) => {
			if (route.request().method() === "GET")
				return route.fulfill({
					json: {
						state: "ready",
						branch: "main",
						ahead: phase === "synced" ? 0 : 2,
						behind: phase === "synced" ? 0 : 1,
					},
				});
			phase = "offered";
			return route.fulfill({ status: 409, json: { error: "upstream-sync-conflict", recoveryId } });
		});
		await page.route("**/repository/upstream-sync/recovery", (route) => {
			if (route.request().method() === "POST") {
				expect(route.request().postDataJSON()).toEqual({ recoveryId, agentId });
				posts++;
				phase = "running";
			} else reads++;
			return route.fulfill({ json: state() });
		});
		await page.route("**/api/model-providers", (route) =>
			route.fulfill({ json: [{ id, name: "OpenAI", kind: "openai", retired: false }] }),
		);
		await page.route("**/api/task-agents", (route) =>
			route.fulfill({
				json: [
					{ id: agentId, name: "Rebase Agent", retired: false, models: [{ providerId: id, model: "gpt" }] },
				],
			}),
		);
		await page.route(new RegExp(`/api/agents/${threadId}(?:/resume|/updates)?$`, "u"), (route) => {
			const view = {
				thread: {
					id: threadId,
					projectId,
					workspaceId: id,
					title: "Resolve upstream conflicts",
					createdAt: date,
					status: ["synced", "partial"].includes(phase) ? "completed" : "running",
				},
				items: [{ id: "1", role: "assistant", text: transcript }],
				requests: [],
				truncated: false,
			};
			// The chat reads its transcript from the updates endpoint, which serves a snapshot envelope.
			return route.fulfill({
				json: new URL(route.request().url()).pathname.endsWith("/updates")
					? { kind: "snapshot", cursor: null, view }
					: view,
			});
		});
		await page.route(`**/api/agents/${threadId}/events`, (route) =>
			route.fulfill({ contentType: "text/event-stream", body: "retry: 100\ndata: changed\n\n" }),
		);
		await page.reload();
		const sync = page.getByRole("button", { name: /Sync/ });
		await expect.poll(() => reads).toBe(1);
		await page.clock.fastForward(10_000);
		expect(reads).toBe(1);
		await sync.click();
		const dialog = page.getByRole("dialog", { name: "Resolve upstream conflicts" });
		await expect(
			dialog.getByText(
				"Forge couldn’t merge the local and upstream changes automatically. Choose an agent to resolve the conflicts and finish syncing.",
			),
		).toBeVisible();
		const picker = dialog.getByRole("combobox", { name: "Agent" });
		const confirm = dialog.getByRole("button", { name: "Resolve Conflicts and Sync", exact: true });
		await expect(confirm).toBeDisabled();
		expect((await picker.boundingBox())!.y).toBeLessThan((await confirm.boundingBox())!.y);
		await dialog.getByRole("button", { name: "Cancel" }).click();
		await expect(dialog).toBeHidden();
		await expect(sync).toBeFocused();
		expect(posts).toBe(0);
		await sync.click();
		await chooseDropdown(picker, agentId);
		await confirm.click();
		await expect(dialog.getByText(transcript)).toBeVisible();
		await expect(dialog.getByRole("textbox")).toHaveCount(0);
		transcript = "Resolved the conflicting edits.";
		await expect(dialog.getByText(transcript)).toBeVisible();
		const resolving = page.getByRole("button", { name: /Resolving conflicts/ });
		await dialog.getByRole("button", { name: "Close" }).click();
		await expect(resolving).toBeFocused();
		await resolving.click();
		await expect(dialog.getByText(transcript)).toBeVisible();
		await page.reload();
		await expect(dialog).toBeHidden();
		await resolving.click();
		await expect(dialog.getByText(transcript)).toBeVisible();
		phase = "publishing";
		await page.clock.fastForward(3100);
		await expect(dialog.getByText("Publishing rebased commits…")).toBeVisible();
		await expect(dialog.getByText("main synced with upstream.")).toBeHidden();
		phase = outcome;
		const publishingReads = reads;
		await page.clock.fastForward(1000);
		expect(reads).toBe(publishingReads);
		await page.clock.fastForward(2100);
		await expect(
			dialog.getByText(
				outcome === "synced"
					? "main synced with upstream."
					: "The local branch advanced, but the push to upstream failed.",
			),
		).toBeVisible();
		await dialog.getByRole("button", { name: "Close" }).click();
		await expect(sync).toBeEnabled();
		await expect(sync).toBeFocused();
		expect(posts).toBe(1);
		const settledReads = reads;
		await page.clock.fastForward(10_000);
		expect(reads).toBe(settledReads);
	});
}

test("drafts on any branch block sync until committed or discarded", async ({ page }) => {
	await page.route("**/repository/upstream-sync", (route) =>
		route.fulfill({ json: { state: "ready", branch: "main", ahead: 0, behind: 1 } }),
	);
	await page.reload();
	await page.getByRole("button", { name: "file-0.ts", exact: true }).click();
	const editor = page.getByRole("textbox", { name: "File editor" });
	const sync = page.getByRole("button", { name: /Sync/ });
	await expect(sync).toBeEnabled();
	await editor.fill("draft");
	await expect(sync).toBeDisabled();
	await expect(editor).toHaveText("draft");
	await selectBranch(page, "feature");
	await expect(sync).toBeDisabled();
	await expect(sync).toHaveAttribute("title", "Commit or discard drafts before syncing.");
	await selectBranch(page, "main");
	await page.getByRole("button", { name: "Discard all drafts" }).click();
	await expect(sync).toBeEnabled();
});

test("sync from another branch identifies and refreshes the resolved target", async ({ page }) => {
	let synced = false;
	await page.route("**/repository/upstream-sync", (route) => {
		if (route.request().method() === "GET")
			return route.fulfill({
				json: { state: "ready", branch: "feature/navigation", ahead: 0, behind: synced ? 0 : 1 },
			});
		synced = true;
		return route.fulfill({ json: { branch: "feature/navigation", head } });
	});
	await page.route(/\/repository\/file\?/, (route) => {
		const url = new URL(route.request().url());
		if (url.searchParams.get("path") !== "file-0.ts") return route.fallback();
		return route.fulfill({
			json: {
				path: "file-0.ts",
				content: `${url.searchParams.get("branch")}: ${synced ? "updated" : "original"}`,
			},
		});
	});
	await selectBranch(page, "feature/navigation");
	await page.getByRole("button", { name: "file-0.ts", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("feature/navigation: original");
	await selectBranch(page, "main");
	const sync = page.getByRole("button", { name: /Sync/ });
	await expect(sync.getByLabel("Target branch")).toHaveText("feature/navigation");
	await sync.click();
	await expect(
		page.getByRole("status").filter({ hasText: "feature/navigation synced with upstream." }),
	).toBeVisible();
	await expectDropdownValue(page.getByRole("combobox", { name: "Branch" }), "main");
	await selectBranch(page, "feature/navigation");
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveText("feature/navigation: updated");
});

test("unavailable status keeps an actionable sync control and ignores stale drift after navigation", async ({
	page,
}) => {
	const pending = Promise.withResolvers<void>();
	let reads = 0;
	let navigated = false;
	await page.route("**/repository/upstream-sync", async (route) => {
		reads++;
		if (!navigated) {
			await pending.promise;
			return route.fulfill({ json: { state: "ready", branch: "main", ahead: 99, behind: 99 } });
		}
		return route.fulfill({ json: { state: "unavailable" } });
	});
	await page.reload();
	await expect.poll(() => reads).toBeGreaterThanOrEqual(1);
	navigated = true;
	await selectBranch(page, "feature");
	const sync = page.getByRole("button", { name: /Sync/ });
	try {
		await expect(page.getByRole("alert")).toContainText("Upstream drift unavailable.");
		await expect(sync).toBeEnabled();
	} finally {
		pending.resolve();
	}
	await expect(sync).toHaveText("Sync");
	await expect(sync).not.toContainText("99");
});

test("visible main refreshes the drift counts without a click", async ({ page }) => {
	await page.clock.install();
	let behind = 1;
	await page.route("**/repository/upstream-sync", (route) => {
		expect(route.request().method()).toBe("GET");
		return route.fulfill({ json: { state: "ready", branch: "main", ahead: 0, behind } });
	});
	await page.reload();
	const sync = page.getByRole("button", { name: /Sync/ });
	await expect(sync).toHaveText("↓1 Sync main");
	behind = 3;
	await page.clock.fastForward(31_000);
	await expect(sync).toHaveText("↓1 Sync main");
	await page.clock.fastForward(60_000);
	await expect(sync).toHaveText("↓3 Sync main");
	await expect(sync).toHaveAttribute("aria-busy", "false");
	await expect(sync.locator(".repository-sync-spinner")).toHaveCount(0);
});

test("sync renders while drift is pending and shows only positive counts", async ({ page }) => {
	let release!: () => void;
	const pending = new Promise<void>((resolve) => {
		release = resolve;
	});
	await page.route("**/repository/upstream-sync", async (route) => {
		await pending;
		await route.fulfill({ json: { state: "ready", branch: "main", ahead: 2, behind: 0 } });
	});
	await page.reload();
	const sync = page.getByRole("button", { name: /Sync/ });
	let initialBounds;
	try {
		await expect(sync).toHaveText("Sync");
		await expect(sync).toHaveAttribute("aria-busy", "false");
		await expect(sync.locator(".repository-sync-spinner")).toHaveCount(0);
		initialBounds = await sync.boundingBox();
	} finally {
		release();
	}
	await expect(sync).toHaveText("↑2 Sync main");
	expect((await sync.boundingBox())?.height).toEqual(initialBounds?.height);
});

test("sync feedback floats at bottom left and can expire or be dismissed", async ({ page }) => {
	await page.clock.install();
	let conflict = false;
	await page.route("**/repository/upstream-sync", (route) => {
		if (route.request().method() === "GET")
			return route.fulfill({ json: { state: "ready", branch: "main", ahead: 1, behind: 0 } });
		return conflict
			? route.fulfill({ status: 409, json: { error: "upstream-sync-conflict" } })
			: route.fulfill({ json: { head, branch: "main" } });
	});
	await page.reload();
	const sync = page.getByRole("button", { name: /Sync/ });
	const list = page.getByRole("table", { name: "Repository files" });
	await expect(list).toBeVisible();
	const before = await list.boundingBox();
	await sync.click();
	const toast = page.getByRole("status").filter({ hasText: "main synced with upstream." });
	await expect(toast).toBeVisible();
	await expect(page.locator(".forge-toast-viewport")).toHaveCSS("position", "fixed");
	const box = (await page.locator(".forge-toast-viewport").boundingBox())!;
	expect(box.x).toBeLessThan(32);
	expect(page.viewportSize()!.height - box.y - box.height).toBeLessThan(32);
	expect((await list.boundingBox())?.y).toBe(before?.y);
	await page.clock.fastForward(3_000);
	await expect(toast).toBeHidden();
	conflict = true;
	await sync.click();
	await expect(page.getByRole("alert")).toContainText("cannot be merged automatically");
	await page.getByRole("button", { name: "Dismiss notification" }).click();
	await expect(page.getByRole("alert")).toBeHidden();
});

test("history copies the full commit SHA and reports clipboard failure", async ({ page }) => {
	await page.getByRole("button", { name: "Commit history", exact: true }).click();
	const history = page.getByRole("region", { name: "Commit history" });
	await expect(history.getByRole("link", { name: "aaaaaaa" })).toBeVisible();
	await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
	await history.getByRole("button", { name: "Copy SHA" }).click();
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(head);
	await page.evaluate(() => {
		Object.defineProperty(navigator.clipboard, "writeText", { value: () => Promise.reject(new Error("denied")) });
	});
	await history.getByRole("button", { name: "Copy SHA" }).click();
	await expect(page.getByRole("alert")).toContainText("Could not copy SHA");
});

test("history stays to the right of the date and Code always returns to files", async ({ page }) => {
	const history = page.getByRole("button", { name: "Commit history", exact: true });
	const tab = page.getByRole("tab", { name: "Code", exact: true });
	const list = page.getByRole("table", { name: "Repository files" });
	await expect(list).toBeVisible();
	const checkPosition = async () => {
		const dateBox = (await page.getByText("Last commit date", { exact: true }).boundingBox())!;
		const buttonBox = (await history.boundingBox())!;
		expect(buttonBox.x).toBeGreaterThanOrEqual(dateBox.x + dateBox.width);
		expect(Math.abs(buttonBox.y + buttonBox.height / 2 - dateBox.y - dateBox.height / 2)).toBeLessThan(3);
		return buttonBox;
	};
	for (const width of [1280, 390]) {
		await page.setViewportSize({ width, height: 900 });
		const filesPosition = await checkPosition();
		await history.click();
		await expect(page.getByRole("region", { name: "Commit history" })).toContainText("main commit");
		const historyPosition = await checkPosition();
		expect(historyPosition.x).toBe(filesPosition.x);
		expect(Math.abs(historyPosition.y - filesPosition.y)).toBeLessThan(2);
		await tab.click();
		await expect(list).toBeVisible();
	}
	await history.click();
	await page.getByRole("tab", { name: "Pipelines", exact: true }).click();
	await tab.click();
	await expect(list).toBeVisible();
});

test("code URLs restore branches, directories, files and history through reload and Back/Forward", async ({ page }) => {
	await selectBranch(page, "feature/navigation");
	await page.getByRole("button", { name: "src", exact: true }).click();
	const directoryUrl = page.url();
	expect(new URL(directoryUrl).searchParams.get("branch")).toBe("feature/navigation");
	expect(new URL(directoryUrl).searchParams.get("path")).toBe("src");
	await page.getByRole("button", { name: "index.ts", exact: true }).click();
	const fileUrl = page.url();
	expect(new URL(fileUrl).searchParams.get("file")).toBe("src/index.ts");
	await page.reload();
	await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("export const value = 1;");
	await expectDropdownValue(page.getByRole("combobox", { name: "Branch" }), "feature/navigation");
	await page.goBack();
	await expect(page).toHaveURL(directoryUrl);
	await expect(page.getByRole("table", { name: "Repository files" })).toBeVisible();
	await page.goForward();
	await expect(page.getByRole("textbox", { name: "File editor" })).toBeVisible();
	await page.getByRole("navigation", { name: "File path" }).getByRole("button", { name: "src" }).click();
	await page.getByRole("button", { name: "Commit history" }).click();
	expect(new URL(page.url()).searchParams.get("view")).toBe("history");
	await page.reload();
	await expect(page.getByRole("region", { name: "Commit history" })).toContainText("feature/navigation commit");
	await page.goBack();
	await expect(page).toHaveURL(directoryUrl);
	await page.goBack();
	await expect(page).toHaveURL(fileUrl);
	await expect(page.getByRole("textbox", { name: "File editor" })).toBeVisible();
});

test("Code overview shows all entries, renders README and dates, and opens the editor only on file selection", async ({
	page,
}) => {
	await expect(page.getByRole("tab", { name: "Code", exact: true })).toHaveAttribute("aria-selected", "true");
	const list = page.getByRole("table", { name: "Repository files" });
	await expect(list.getByRole("row")).toHaveCount(15);
	await expect(list.locator("time")).toHaveCount(14);
	await expect(page.getByRole("button", { name: /Show all|Show fewer/ })).toHaveCount(0);
	await expect(list.locator("svg[data-file-type=typescript]").first()).toBeVisible();
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveCount(0);
	await expect(page.getByRole("region", { name: "README" })).toContainText("Forge documentation");
	for (const width of [1280, 820, 390]) {
		await page.setViewportSize({ width, height: 900 });
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		await page.screenshot({ path: `../../artifacts/forge/code-overview-${width}.png`, fullPage: true });
	}
	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(list.getByRole("row")).toHaveCount(15);
	await list.getByRole("button", { name: "file-0.ts", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toBeVisible();
	await expect(list).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Back to files" })).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Commit history" })).toHaveCount(0);
	await expect(page.locator(".repository-sidebar .tree-entry")).toHaveCount(14);
	await expect(page.getByRole("button", { name: /Show all|Show fewer/ })).toHaveCount(0);
	await page.getByRole("tab", { name: "Code", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveCount(0);
	await expect(list).toBeVisible();
	await list.getByRole("button", { name: "src", exact: true }).click();
	await expect(list.getByRole("button", { name: "index.ts", exact: true })).toBeVisible();
});

test("directory listings have named columns, repository breadcrumbs and a parent entry without file creation", async ({
	page,
}) => {
	const list = page.getByRole("table", { name: "Repository files" });
	const breadcrumb = page.getByRole("navigation", { name: "File path" });
	await expect(list.getByRole("columnheader")).toHaveText(["Name", "Last commit message", "Last commit date"]);
	await expect(breadcrumb).toHaveCount(0);
	await expect(list.getByRole("button", { name: "..", exact: true })).toHaveCount(0);
	await expect(page.getByText("New file", { exact: true })).toHaveCount(0);
	await list.getByRole("button", { name: "src", exact: true }).click();
	await expect(breadcrumb).toHaveText("Forge / src");
	await expect(list.getByRole("columnheader")).toHaveText(["Name", "Last commit message", "Last commit date"]);
	const parent = list.getByRole("button", { name: "..", exact: true });
	await expect(parent.locator("svg[data-file-type=folder]")).toBeVisible();
	await parent.click();
	await expect(list.getByRole("button", { name: "src", exact: true })).toBeVisible();
	await list.getByRole("button", { name: "src", exact: true }).click();
	await breadcrumb.getByRole("button", { name: "Forge", exact: true }).click();
	await expect(list.getByRole("button", { name: "src", exact: true })).toBeVisible();
});

test("branch dropdown scopes code and history; committed code can be drafted", async ({ page }) => {
	await selectBranch(page, "feature");
	await page.getByRole("button", { name: "Commit history" }).click();
	await expect(page.getByRole("region", { name: "Commit history" })).toContainText("feature commit");
	await selectBranch(page, "main");
	await page.getByRole("button", { name: "Commit history" }).click();
	await expect(page.getByRole("region", { name: "Commit history" })).toContainText("main commit");
	await page.getByRole("button", { name: "Back to files", exact: true }).click();
	await page
		.getByRole("table", { name: "Repository files" })
		.getByRole("button", { name: "file-0.ts", exact: true })
		.click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toHaveAttribute("contenteditable", "true");
	await expect(page.getByRole("button", { name: "Save file", exact: true })).toHaveCount(0);
});

test("file tree is visible on Pixel Tablet and laptops, hidden on slab phones with no page overflow", async ({
	page,
}) => {
	await page
		.getByRole("table", { name: "Repository files" })
		.getByRole("button", { name: "file-0.ts", exact: true })
		.click();
	for (const width of [1280, 1024, 820, 390]) {
		await page.setViewportSize({ width, height: 900 });
		const tree = page.getByRole("complementary", { name: "File tree" });
		if (width > 600) await expect(tree).toBeVisible();
		else await expect(tree).toBeHidden();
		await expect(page.getByRole("textbox", { name: "File editor" })).toBeVisible();
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		await page.screenshot({ path: `../../artifacts/forge/code-${width}.png`, fullPage: true });
	}
});

test("file editor fits the viewport and scrolls long content internally", async ({ page }) => {
	for (const width of [1280, 390]) {
		await page.setViewportSize({ width, height: 800 });
		await page.getByRole("tab", { name: "Code", exact: true }).click();
		await page.getByRole("button", { name: "README.md", exact: true }).click();
		const editor = page.getByRole("textbox", { name: "File editor" });
		await editor.fill(Array.from({ length: 150 }, (_, index) => `Line ${index}`).join("\n"));
		const geometry = await page.evaluate(() => {
			const pane = document.querySelector(".repository-main")!.getBoundingClientRect();
			const scroller = document.querySelector(".repository-code .cm-scroller")!;
			return {
				bottom: pane.bottom,
				viewport: innerHeight,
				pageHeight: document.documentElement.scrollHeight,
				editorScrolls: scroller.scrollHeight > scroller.clientHeight,
			};
		});
		expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewport);
		expect(geometry.pageHeight).toBeLessThanOrEqual(geometry.viewport);
		expect(geometry.editorScrolls).toBe(true);
	}
});

test("closing editor tabs preserves other drafts and confirms dirty files", async ({ page }) => {
	await page.getByRole("button", { name: "README.md", exact: true }).click();
	const editor = page.getByRole("textbox", { name: "File editor" });
	await editor.fill("Unsaved README");
	await expect(page.getByRole("tab", { name: "README.md*", exact: true })).toBeVisible();
	await page.getByRole("button", { name: "Open file-0.ts" }).click();
	await page.getByRole("button", { name: "Close README.md" }).click();
	const confirm = page.getByRole("dialog", { name: "Discard changes to README.md?" });
	await expect(confirm).toContainText("Changes will be lost");
	await confirm.getByRole("button", { name: "Keep editing" }).click();
	await expect(page.getByRole("tab", { name: "README.md*" })).toBeVisible();
	await page.getByRole("tab", { name: "README.md*" }).click({ button: "middle" });
	await confirm.getByRole("button", { name: "Discard changes" }).click();
	await expect(page.getByRole("tab", { name: "README.md*" })).toHaveCount(0);
	await expect(editor).toContainText("export const value = 1;");
	await page.getByRole("tab", { name: "file-0.ts" }).click({ button: "middle" });
	await expect(page.getByRole("table", { name: "Repository files" })).toBeVisible();
	await expect(page.getByRole("tablist", { name: "Editor tabs" })).toHaveCount(0);
	await page.getByRole("button", { name: "README.md", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("Forge documentation");
});

test("closing an active dirty tab selects another tab only after confirmation", async ({ page }) => {
	await page.getByRole("button", { name: "README.md", exact: true }).click();
	await page.getByRole("textbox", { name: "File editor" }).fill("Preserved README draft");
	await page.getByRole("button", { name: "Open file-0.ts" }).click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("export const value = 1;");
	await page.getByRole("textbox", { name: "File editor" }).fill("Unsaved second file");
	await page.getByRole("button", { name: "Close file-0.ts" }).click();
	await page
		.getByRole("dialog", { name: "Discard changes to file-0.ts?" })
		.getByRole("button", { name: "Discard changes" })
		.click();
	await expect(page.getByRole("tab", { name: "README.md*", exact: true })).toHaveAttribute("aria-selected", "true");
	await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("Preserved README draft");
});

test("discarding the last dirty tab does not reopen it", async ({ page }) => {
	await page.getByRole("button", { name: "README.md", exact: true }).click();
	await page.getByRole("textbox", { name: "File editor" }).fill("Discard this");
	await page.getByRole("button", { name: "Close README.md" }).click();
	await page
		.getByRole("dialog", { name: "Discard changes to README.md?" })
		.getByRole("button", { name: "Discard changes" })
		.click();
	await expect(page.getByRole("table", { name: "Repository files" })).toBeVisible();
	await expect(page.getByRole("tablist", { name: "Editor tabs" })).toHaveCount(0);
});

test("left file tree expands folders while keeping the open editor and drafts", async ({ page }) => {
	await page
		.getByRole("table", { name: "Repository files" })
		.getByRole("button", { name: "file-0.ts", exact: true })
		.click();
	const editor = page.getByRole("textbox", { name: "File editor" });
	await editor.fill("const draft = 42;");
	const tree = page.getByRole("complementary", { name: "File tree" });
	await tree.getByRole("button", { name: "Open src", exact: true }).click();
	await expect(editor).toContainText("const draft = 42;");
	await expect(tree.getByRole("button", { name: "Open src", exact: true })).toHaveAttribute("aria-expanded", "true");
	await tree.getByRole("button", { name: "Open index.ts", exact: true }).click();
	await expect(editor).toContainText("export const value = 1;");
	await expect(page.getByRole("navigation", { name: "File path" })).toHaveText("Forge / src / index.ts");
	await selectBranch(page, "feature");
	await selectBranch(page, "main");
	await page
		.getByRole("tablist", { name: "Editor tabs" })
		.getByRole("tab", { name: "file-0.ts*", exact: true })
		.click();
	await expect(editor).toContainText("const draft = 42;");
});

test("a delayed sidebar read stays scoped to its original branch", async ({ page }) => {
	await selectBranch(page, "main");
	await page
		.getByRole("table", { name: "Repository files" })
		.getByRole("button", { name: "file-0.ts", exact: true })
		.click();
	const { promise: pendingRead, resolve: release } = Promise.withResolvers<void>();
	let requested = false;
	const isDelayedRead = (url: URL) =>
		url.pathname.endsWith("/repository/file")
		&& url.searchParams.get("branch") === "main"
		&& url.searchParams.get("path") === "file-1.ts";
	await page.route(isDelayedRead, async (route) => {
		requested = true;
		await pendingRead;
		await route.fulfill({ json: { path: "file-1.ts", content: "export const next = true;" } });
	});
	await page
		.getByRole("complementary", { name: "File tree" })
		.getByRole("button", { name: "Open file-1.ts", exact: true })
		.click();
	await expect.poll(() => requested).toBe(true);
	try {
		await selectBranch(page, "feature");
		await page
			.getByRole("table", { name: "Repository files" })
			.getByRole("button", { name: "file-1.ts", exact: true })
			.click();
		await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("export const value = 1;");
	} finally {
		release();
	}
	await expect(
		page
			.getByRole("textbox", { name: "File editor", includeHidden: true })
			.filter({ hasText: "export const next = true;" }),
	).toHaveCount(1);
	await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("export const value = 1;");
	await selectBranch(page, "main");
	await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("export const next = true;");
	await selectBranch(page, "feature");
	await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("export const value = 1;");
});

test("last-commit enrichment renders after the listing without blocking rows or navigation", async ({ page }) => {
	const list = page.getByRole("table", { name: "Repository files" });
	const { promise: pendingMetadata, resolve: release } = Promise.withResolvers<void>();
	let held = false;
	await page.route(
		(url) => url.pathname.endsWith("/repository/tree-metadata") && url.searchParams.get("path") === "",
		async (route) => {
			held = true;
			await pendingMetadata;
			await route.fulfill({
				json: { head, path: "", entries: entries.map(({ path }) => ({ path, lastCommit: commit })) },
			});
		},
	);
	await page.reload();
	// The committed listing renders immediately while the enrichment request stays open.
	await expect(list.getByRole("row")).toHaveCount(15);
	expect(held).toBe(true);
	await expect(list.locator("td.file-commit")).toHaveCount(14);
	await expect(list.locator("td.file-commit").first()).toHaveText("…");
	await expect(list.locator("time")).toHaveCount(0);
	// Navigation stays usable while enrichment is pending.
	await list.getByRole("button", { name: "src", exact: true }).click();
	await expect(list.getByRole("button", { name: "index.ts", exact: true })).toBeVisible();
	await list.getByRole("button", { name: "..", exact: true }).click();
	await expect(list.locator("td.file-commit").first()).toHaveText("…");
	release();
	await expect(list.locator("time")).toHaveCount(14);
	await expect(list.locator("td.file-commit").first()).toHaveText("Add documentation");
});

test("failed enrichment keeps names and navigation working with a status notice", async ({ page }) => {
	await page.route(
		(url) => url.pathname.endsWith("/repository/tree-metadata"),
		(route) => route.fulfill({ status: 500, json: { error: "unavailable" } }),
	);
	await page.reload();
	const list = page.getByRole("table", { name: "Repository files" });
	await expect(list.getByRole("row")).toHaveCount(15);
	await expect(
		page
			.getByRole("status")
			.filter({ hasText: "Last commit details are unavailable. Names and navigation still work." }),
	).toBeVisible();
	await list.getByRole("button", { name: "src", exact: true }).click();
	await expect(list.getByRole("button", { name: "index.ts", exact: true })).toBeVisible();
	await expect(list.getByRole("button", { name: "..", exact: true })).toBeVisible();
});

test("successful enrichment clears the prior failure for the same listing", async ({ page }) => {
	const list = page.getByRole("table", { name: "Repository files" });
	const src = list.getByRole("button", { name: "src", exact: true });
	const index = page.getByRole("button", { name: "index.ts", exact: true });
	const row = list.getByRole("row").filter({ has: index });
	const notice = page
		.getByRole("status")
		.filter({ hasText: "Last commit details are unavailable. Names and navigation still work." });
	const { promise: retryStarted, resolve: startRetry } = Promise.withResolvers<void>();
	const { promise: pendingMetadata, resolve: release } = Promise.withResolvers<void>();
	let firstVisit = true;
	await page.route(
		(url) =>
			url.pathname.endsWith("/repository/tree-metadata")
			&& url.searchParams.get("head") === head
			&& url.searchParams.get("path") === "src",
		async (route) => {
			if (firstVisit) {
				firstVisit = false;
				await route.fulfill({ status: 500, json: { error: "unavailable" } });
				return;
			}
			startRetry();
			await pendingMetadata;
			await route.fulfill({
				json: { head, path: "src", entries: [{ path: "src/index.ts", lastCommit: commit }] },
			});
		},
	);
	try {
		await src.click();
		await expect(index).toBeVisible();
		await expect(notice).toBeVisible();

		await list.getByRole("button", { name: "..", exact: true }).click();
		await expect(list.locator("time")).toHaveCount(entries.length);
		await src.click();
		await retryStarted;
		await expect(index).toBeVisible();
		await expect(notice).toBeVisible();

		release();
		await expect(row.getByRole("cell", { name: "Add documentation", exact: true })).toBeVisible();
		await expect(row.locator("time")).toHaveAttribute("datetime", date);
		await expect(notice).toHaveCount(0);
	} finally {
		release();
	}
});

test("a late enrichment response never populates another directory", async ({ page }) => {
	const list = page.getByRole("table", { name: "Repository files" });
	const { promise: pendingMetadata, resolve: release } = Promise.withResolvers<void>();
	await page.route(
		(url) => url.pathname.endsWith("/repository/tree-metadata") && url.searchParams.get("path") === "",
		async (route) => {
			await pendingMetadata;
			await route.fulfill({
				json: { head, path: "", entries: entries.map(({ path }) => ({ path, lastCommit: commit })) },
			});
		},
	);
	await page.reload();
	await expect(list.getByRole("row")).toHaveCount(15);
	await list.getByRole("button", { name: "src", exact: true }).click();
	await expect(list.getByRole("button", { name: "index.ts", exact: true })).toBeVisible();
	release();
	// The released root response must not leak into the src listing.
	await expect(list.getByRole("button", { name: "README.md", exact: true })).toHaveCount(0);
	await expect(list.locator("time")).toHaveCount(1);
});

test("sidebar expansion uses only the listing endpoint and never requests enrichment", async ({ page }) => {
	const metadataPaths: string[] = [];
	await page.route(
		(url) => url.pathname.endsWith("/repository/tree-metadata"),
		(route) => {
			metadataPaths.push(new URL(route.request().url()).searchParams.get("path") ?? "");
			return route.fallback();
		},
	);
	await page
		.getByRole("table", { name: "Repository files" })
		.getByRole("button", { name: "file-0.ts", exact: true })
		.click();
	const tree = page.getByRole("complementary", { name: "File tree" });
	// Wait for the requests triggered by opening the file to settle, then hold the count steady.
	await expect(page.getByRole("textbox", { name: "File editor" })).toBeVisible();
	await expect
		.poll(async () => {
			const settled = metadataPaths.length;
			await page.waitForTimeout(250);
			return metadataPaths.length === settled;
		})
		.toBe(true);
	const settledRequests = metadataPaths.length;
	await tree.getByRole("button", { name: "Open src", exact: true }).click();
	await expect(tree.getByRole("button", { name: "Open src", exact: true })).toHaveAttribute("aria-expanded", "true");
	// Expanding a folder loads only its listing; the expansion itself never enriches.
	expect(metadataPaths).toHaveLength(settledRequests);
	await tree.getByRole("button", { name: "Open index.ts", exact: true }).click();
	await expect(page.getByRole("textbox", { name: "File editor" })).toContainText("export const value = 1;");
	// Opening a sidebar file navigates the main listing to src, which may enrich that
	// directory; no other directory may be enriched by sidebar activity.
	for (const metadataPath of metadataPaths) expect(["", "src"]).toContain(metadataPath);
});

import type { PipelineRun } from "@forge/contracts/pipelines";
import { defaultForgeSettings, type ForgeSettings } from "@forge/contracts/settings";
import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";

import { chooseDropdown, expectDropdownValue } from "./dropdown-helpers.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const createdAt = "2026-11-12T00:00:00.000Z";
async function openRunDialog(page: Page): Promise<Locator> {
	await page.getByRole("button", { name: "Run", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Run pipeline" });
	await expect(dialog).toBeVisible();
	return dialog;
}
const remoteRepository = "example/pipelines";
const githubRunUrl = `https://github.com/${remoteRepository}/actions/runs/12345`;
async function setup(
	page: Page,
	provider: ForgeSettings["ciProvider"] = { kind: "local-act" },
	initial: PipelineRun[] = [],
) {
	let run: PipelineRun | undefined;
	let reads = 0;
	let failure = false;
	let logRequests = 0;
	const remote = provider.kind === "github-actions";
	const runId = "123e4567-e89b-42d3-a456-426614174001";
	const source = {
		path: ".github/workflows/ci.yml",
		name: "CI",
		events: remote ? ["push"] : ["push", "workflow_dispatch"],
		messages: [],
	};
	await page.route(
		(url) => url.pathname.startsWith("/api/"),
		async (route) => {
			const url = new URL(route.request().url());
			const path = url.pathname;
			if (path === "/api/projects")
				return route.fulfill({ json: [{ id: projectId, name: "Forge", status: "ready", createdAt }] });
			if (path === "/api/settings")
				return route.fulfill({ json: { ...defaultForgeSettings, ciProvider: provider } });
			if (path === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			if (path.endsWith("/branches"))
				return route.fulfill({
					json: ["main", "feature", "empty", "invalid"].map((name) => ({ name, sha: "a".repeat(40) })),
				});
			if (path.endsWith("/pipelines")) {
				const branch = url.searchParams.get("branch");
				return route.fulfill({
					json: {
						commit: "a".repeat(40),
						workflows:
							branch === "empty"
								? []
								: branch === "invalid"
									? [{ ...source, messages: ["Unsupported runner"] }]
									: branch === "feature"
										? [{ ...source, name: "Feature", events: ["pull_request", "push"] }]
										: [
												source,
												{
													...source,
													path: ".github/workflows/review.yml",
													name: "Review",
													events: remote ? [] : ["pull_request"],
												},
											],
					},
				});
			}
			if (path.endsWith("/pipeline-runs")) {
				if (route.request().method() === "POST") {
					if (failure) return route.fulfill({ status: 503, json: { error: "docker-unavailable" } });
					run = {
						...route.request().postDataJSON(),
						id: runId,
						projectId,
						workflowName: "CI",
						commit: "a".repeat(40),
						state: "running",
						createdAt,
						startedAt: createdAt,
						finishedAt: null,
						failure: null,
						...(remote && {
							provider: provider.kind,
							remoteRun: {
								repository: provider.repository,
								branch: `forge-ci/${runId}`,
								deadlineAt: "2026-11-12T01:00:00.000Z",
								pushPhase: "pushed",
							},
						}),
						jobs: [
							{
								id: "test",
								name: "Tests",
								...(remote && { githubJobId: 60002 }),
								matrix: {},
								state: "running",
								startedAt: createdAt,
								finishedAt: null,
								steps: [
									{
										id: "first",
										name: "Check source",
										order: 0,
										phase: remote ? "" : "Main",
										state: "running",
										startedAt: createdAt,
										finishedAt: null,
									},
								],
							},
						],
					};
					return route.fulfill({ status: 202, json: run });
				}
				const summary = run ? (({ jobs: _jobs, ...summary }) => summary)(run) : undefined;
				return route.fulfill({
					json: {
						runs: [...(summary ? [summary] : []), ...initial.map(({ jobs: _jobs, ...entry }) => entry)],
						hasMore: false,
					},
				});
			}
			if (path.endsWith("/logs")) {
				logRequests++;
				return route.fulfill({ status: 404, json: { error: "not-found" } });
			}
			if (path.includes("/pipeline-runs/")) {
				reads++;
				return route.fulfill({ json: initial.find(({ id }) => path.endsWith(`/${id}`)) ?? run });
			}
			return route.fulfill({ status: 404, json: {} });
		},
	);
	return {
		reads: () => reads,
		run: () => run,
		logRequests: () => logRequests,
		fail: () => {
			failure = true;
		},
		complete: (includePackage = false) => {
			if (!run) throw new Error();
			run.state = "succeeded";
			run.finishedAt = createdAt;
			run.jobs[0]!.state = "succeeded";
			run.jobs[0]!.steps[0]!.state = remote ? "succeeded" : "failed";
			if (run.remoteRun) Object.assign(run.remoteRun, { runId: 12345, attempt: 1 });
			if (includePackage)
				run.jobs.unshift({
					...run.jobs[0]!,
					id: "package",
					name: "Package",
					needs: ["test"],
					state: "skipped",
					steps: [],
				});
		},
	};
}
test("starts runs from a dialog and keeps the graph on a shareable run page", async ({ page }) => {
	await setup(page);
	await page.goto(`/projects/${projectId}/pipelines`);
	await expect(page.getByRole("combobox", { name: "Branch" })).toHaveCount(0);
	await expect(page.getByRole("region", { name: "Pipeline graph" })).toHaveCount(0);
	await page.getByRole("button", { name: "Run", exact: true }).click();
	const dialog = page.getByRole("dialog", { name: "Run pipeline" });
	await expect(dialog.getByRole("combobox", { name: "Branch" })).toBeVisible();
	await page.keyboard.press("Escape");
	await expect(dialog).toHaveCount(0);
	await expect(page.getByRole("button", { name: "Run", exact: true })).toBeFocused();
	await page.getByRole("button", { name: "Run", exact: true }).click();
	await dialog.getByRole("button", { name: "Run", exact: true }).click();
	await expect(page).toHaveURL(/\/pipelines\/runs\/[a-f0-9-]+$/u);
	const runUrl = page.url();
	await expect(page.getByRole("region", { name: "Pipeline graph" })).toBeVisible();
	await page.reload();
	await expect(page.getByRole("region", { name: "Pipeline graph" })).toBeVisible();
	await page.getByRole("link", { name: "All runs" }).click();
	await expect(page.getByRole("region", { name: "Pipeline graph" })).toHaveCount(0);
	await page.getByRole("link", { name: "CI", exact: true }).click();
	await expect(page).toHaveURL(runUrl);
	await expect(page.getByRole("region", { name: "Pipeline graph" })).toBeVisible();
	await page.goBack();
	await expect(page.getByRole("link", { name: "CI", exact: true })).toBeVisible();
	await page.goto(runUrl.replace("/projects/forge/", `/projects/${projectId}/`));
	await expect(page).toHaveURL(runUrl);
	await expect(page.getByRole("region", { name: "Pipeline graph" })).toBeVisible();
});

test("opens a build from the dependency graph and switches builds from the flat list", async ({ page }) => {
	const state = await setup(page);
	await page.goto(`/projects/${projectId}/pipelines`);
	const dialog = await openRunDialog(page);
	await dialog.getByRole("button", { name: "Run", exact: true }).click();
	state.complete(true);
	const graph = page.getByRole("region", { name: "Pipeline graph" });
	await expect(graph.getByRole("button", { name: /Package.*skipped/u })).toBeVisible();
	await expect(graph.getByText("Needs: Tests")).toBeVisible();
	await graph.getByRole("button", { name: /Package/u }).click();
	const builds = page.getByRole("navigation", { name: "Builds" });
	await expect(builds.getByRole("button")).toHaveText([/Tests/u, /Package/u]);
	const details = page.getByRole("region", { name: "Build details" });
	await expect(details.getByRole("heading", { name: "Package" })).toBeVisible();
	await builds.getByRole("button", { name: /Tests/u }).click();
	await expect(details.getByText("failed · Check source")).toBeVisible();
	expect(state.logRequests()).toBe(0);
});
test("branch-dependent workflows, default events, submission, live states, history and polling cleanup", async ({
	page,
}) => {
	const state = await setup(page);
	await page.goto(`/projects/${projectId}/pipelines`);
	const dialog = await openRunDialog(page);
	await expect(dialog.getByText("Provider: Local act")).toBeVisible();
	await expectDropdownValue(page.getByRole("combobox", { name: "Event", exact: true }), "workflow_dispatch");
	await chooseDropdown(page.getByRole("combobox", { name: "Pipeline", exact: true }), ".github/workflows/review.yml");
	await expectDropdownValue(page.getByRole("combobox", { name: "Event", exact: true }), "pull_request");
	await chooseDropdown(page.getByRole("combobox", { name: "Pipeline", exact: true }), ".github/workflows/ci.yml");
	await expectDropdownValue(page.getByRole("combobox", { name: "Event", exact: true }), "workflow_dispatch");
	await chooseDropdown(page.getByRole("combobox", { name: "Branch", exact: true }), "feature");
	await expectDropdownValue(page.getByRole("combobox", { name: "Event", exact: true }), "push");
	await chooseDropdown(page.getByRole("combobox", { name: "Event", exact: true }), "pull_request");
	await dialog.getByRole("button", { name: "Run", exact: true }).click();
	await page
		.getByRole("region", { name: "Pipeline graph" })
		.getByRole("button", { name: /Tests.*running/u })
		.click();
	expect(state.run()).toMatchObject({ branch: "feature", event: "pull_request" });
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toContainText("Check source");
	state.complete();
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toContainText("succeeded", {
		timeout: 6000,
	});
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toContainText("failed");
	await expect(
		page.getByRole("region", { name: "Selected pipeline run" }).getByRole("link", { name: "Open in GitHub" }),
	).toHaveCount(0);
	const reads = state.reads();
	await page.waitForTimeout(2200);
	expect(state.reads()).toBe(reads);
	await page.reload();
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toContainText("succeeded");
	await page.getByRole("tab", { name: "Code", exact: true }).click();
	const navigated = state.reads();
	await page.waitForTimeout(2200);
	expect(state.reads()).toBe(navigated);
});
test("runs GitHub Actions with push and keeps results and GitHub links after completion", async ({ page }) => {
	await page.clock.install();
	const state = await setup(page, { kind: "github-actions", repository: remoteRepository });
	await page.goto(`/projects/${projectId}/pipelines`);
	const dialog = await openRunDialog(page);
	await expect(dialog.getByText(/Provider: GitHub Actions/u)).toContainText(remoteRepository);
	const event = dialog.getByRole("combobox", { name: "Event", exact: true });
	await expect(event).toHaveText("push");
	await expect(event).toBeDisabled();
	await expect(dialog.getByText(/filters against the generated branch.*other eligible workflows/u)).toBeVisible();
	const workflow = dialog.getByRole("combobox", { name: "Pipeline" });
	const submit = dialog.getByRole("button", { name: "Run", exact: true });
	await chooseDropdown(workflow, ".github/workflows/review.yml");
	await expect(dialog.getByText("This workflow does not declare push.")).toBeVisible();
	await expect(submit).toBeDisabled();
	await chooseDropdown(workflow, ".github/workflows/ci.yml");
	await submit.click();
	const selected = page.getByRole("region", { name: "Selected pipeline run" });
	await expect(selected.getByRole("img", { name: "running" })).toBeVisible();
	expect(state.run()).toMatchObject({ branch: "main", workflowPath: ".github/workflows/ci.yml", event: "push" });
	await expect(selected.getByRole("link", { name: "Open in GitHub" })).toHaveCount(0);
	const reads = state.reads();
	state.complete();
	await page.clock.fastForward(5000);
	expect(state.reads()).toBe(reads);
	await page.clock.fastForward(5100);
	await expect(selected.getByRole("img", { name: "succeeded" })).toBeVisible();
	const settledReads = state.reads();
	await page.clock.fastForward(11_000);
	expect(state.reads()).toBe(settledReads);
	await expect(selected.getByRole("link", { name: "Open in GitHub" })).toHaveAttribute("href", githubRunUrl);
	await selected.getByRole("button", { name: /Tests.*succeeded/u }).click();
	const details = selected.getByRole("region", { name: "Build details" });
	await expect(details.getByRole("link", { name: "Open in GitHub" })).toHaveAttribute(
		"href",
		`${githubRunUrl}/job/60002`,
	);
	await expect(details.getByText("succeeded · Check source")).toBeVisible();
	await page.reload();
	await selected.getByRole("button", { name: /Tests.*succeeded/u }).click();
	await expect(details.getByRole("link", { name: "Open in GitHub" })).toHaveAttribute(
		"href",
		`${githubRunUrl}/job/60002`,
	);
	await page.getByRole("link", { name: "All runs" }).click();
	const history = page.getByRole("listitem").filter({ has: page.getByRole("link", { name: "CI", exact: true }) });
	await expect(history).toContainText("GitHub Actions");
	await expect(history).toContainText(`Remote branch forge-ci/${state.run()!.id}`);
	await expect(history.getByRole("link", { name: "Open in GitHub" })).toHaveAttribute("href", githubRunUrl);
	expect(state.logRequests()).toBe(0);
});

test("failed and repaired required workflows remain in pipeline history with job details", async ({ page }) => {
	const provider = { kind: "github-actions", repository: remoteRepository } as const;
	const attempts = (["succeeded", "failed"] as const).map((state, index): PipelineRun => {
		const id = `123e4567-e89b-42d3-a456-42661417400${index + 1}`;
		return {
			id,
			projectId,
			state,
			provider: provider.kind,
			event: "push",
			commit: String(index + 1).repeat(40),
			workflowName: "CI",
			workflowPath: ".github/workflows/ci.yml",
			ticketId: "TASK-118",
			requiredCheck: { policyRevision: "1:1" },
			branch: `forge-ci/${id}`,
			remoteRun: {
				repository: provider.repository,
				branch: `forge-ci/${id}`,
				deadlineAt: "2026-11-12T01:00:00.000Z",
				pushPhase: "pushed",
				runId: 12346,
				attempt: 1,
				conclusion: state,
			},
			createdAt,
			startedAt: createdAt,
			finishedAt: createdAt,
			failure: null,
			jobs: [
				{
					id: "verify",
					name: "Verify",
					state,
					matrix: {},
					startedAt: createdAt,
					finishedAt: createdAt,
					steps: [
						{
							id: "check",
							name: "Check patch",
							order: 1,
							phase: "",
							state,
							startedAt: createdAt,
							finishedAt: createdAt,
						},
					],
				},
			],
		};
	});
	await setup(page, provider, attempts);
	await page.goto(`/projects/${projectId}/pipelines`);
	for (const { state } of attempts) {
		const row = page.getByRole("listitem").filter({ has: page.getByRole("img", { name: state, exact: true }) });
		await expect(row).toContainText("Required merge check · TASK-118");
		await row.getByRole("link", { name: "CI" }).click();
		await page.getByRole("button", { name: new RegExp(`Verify.*${state}`, "u") }).click();
		await expect(page.getByRole("region", { name: "Build details" })).toContainText(`${state} · Check patch`);
		await expect(
			page.getByRole("region", { name: "Build details" }).getByRole("link", { name: "Open in GitHub" }),
		).toHaveAttribute("href", `https://github.com/${remoteRepository}/actions/runs/12346`);
		await page.getByRole("link", { name: "All runs" }).click();
	}
});
test("long pipeline branches truncate on mobile and copy their full name", async ({ page, context }) => {
	await context.grantPermissions(["clipboard-read", "clipboard-write"]);
	await page.setViewportSize({ width: 390, height: 844 });
	const branchName = "forge-ci/2d0bf67c-00f8-480a-b309-44d74c038583-TASK-142-fix-pipelines-list-ui-on-mobile";
	await setup(page, undefined, [
		{
			id: "123e4567-e89b-42d3-a456-426614174001",
			projectId,
			state: "succeeded",
			provider: "local-act",
			event: "push",
			commit: "a".repeat(40),
			workflowName: "CI",
			workflowPath: ".github/workflows/ci.yml",
			branch: branchName,
			createdAt,
			startedAt: createdAt,
			finishedAt: createdAt,
			failure: null,
			jobs: [],
		},
	]);
	await page.goto(`/projects/${projectId}/pipelines`);
	const row = page.locator(".pipeline-history-row");
	await expect(row).toHaveCount(1);
	const link = await row.getByRole("link").boundingBox();
	const copy = row.getByRole("button", { name: `Copy branch ${branchName}` });
	await expect(copy).toHaveCSS("text-overflow", "ellipsis");
	expect(await copy.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
	const branch = await copy.boundingBox();
	expect(branch).not.toBeNull();
	expect(branch!.y).toBeGreaterThanOrEqual(link!.y + link!.height);
	const timing = await row.locator(".pipeline-run-timing").boundingBox();
	expect(timing!.y).toBeGreaterThanOrEqual(branch!.y + branch!.height);
	const box = await row.boundingBox();
	expect(box!.height).toBeLessThan(200);
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	await copy.press("Enter");
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(branchName);
	await row.getByRole("link", { name: "CI" }).click();
	await page.evaluate(() => navigator.clipboard.writeText(""));
	await page.getByRole("button", { name: `Copy branch ${branchName}` }).click();
	await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(branchName);
});
test("empty, invalid and unavailable Docker states", async ({ page }) => {
	const state = await setup(page);
	await page.goto(`/projects/${projectId}/pipelines`);
	const dialog = await openRunDialog(page);
	await chooseDropdown(page.getByRole("combobox", { name: "Branch", exact: true }), "empty");
	await expect(page.getByText("No workflows found", { exact: false })).toBeVisible();
	await chooseDropdown(page.getByRole("combobox", { name: "Branch", exact: true }), "invalid");
	await expect(page.getByText("Unsupported runner")).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
	await chooseDropdown(page.getByRole("combobox", { name: "Branch", exact: true }), "main");
	await expect(dialog.getByRole("button", { name: "Run", exact: true })).toBeEnabled();
	state.fail();
	await dialog.getByRole("button", { name: "Run", exact: true }).click();
	await expect(page.getByRole("alert")).toContainText("Docker is unavailable");
});

test("a newer history selection cancels an older failed read without a toast", async ({ page }) => {
	const state = await setup(page);
	await page.goto(`/projects/${projectId}/pipelines`);
	const dialog = await openRunDialog(page);
	await dialog.getByRole("button", { name: "Run", exact: true }).click();
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toBeVisible();
	state.complete();
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toContainText("succeeded", {
		timeout: 6000,
	});
	const pending = Promise.withResolvers<void>();
	let reads = 0;
	await page.route("**/pipeline-runs/*", async (route) => {
		if (++reads !== 1) return route.fallback();
		await pending.promise;
		await route.fulfill({ status: 503, json: { error: "pipeline-unavailable" } });
	});
	const cancelled = page.waitForEvent("requestfailed", {
		predicate: (request) => request.url().includes("/pipeline-runs/"),
	});
	const back = page.getByRole("link", { name: "All runs" });
	await back.click();
	const history = page.getByRole("link", { name: "CI", exact: true });
	await history.click();
	await expect.poll(() => reads).toBe(1);
	await back.click();
	const loaded = page.waitForResponse(
		(response) => response.url().includes("/pipeline-runs/") && response.status() === 200,
	);
	try {
		await history.click();
		await loaded;
	} finally {
		pending.resolve();
	}
	await cancelled;
	await expect(page.getByRole("alert")).toHaveCount(0);
	await expect(page.getByRole("region", { name: "Selected pipeline run" })).toContainText("succeeded");
});

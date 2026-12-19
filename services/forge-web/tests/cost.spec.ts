import { defaultForgeSettings } from "@forge/contracts/settings";
import { expect, test } from "@playwright/test";

import { costFixture, phaseFixtures } from "../dev/cost-fixture.ts";
import { chooseDropdown } from "./dropdown-helpers.ts";

const projectId = "123e4567-e89b-42d3-a456-426614174000";
const since = "2026-11-03T00:00:00.000Z";
const quotaObservedAt = "2026-11-04T00:00:00.000Z";

test.beforeEach(async ({ page }) => {
	await page.route("**/api/settings", (route) => route.fulfill({ json: defaultForgeSettings }));
});
const tokens = costFixture(
	{ input: 1_200_000, cached: 299_800, output: 24_680, turns: 2 },
	0.0625,
	0.123456,
	0.015 / 1.44,
);
tokens.incomplete.api = 1;
const emptyProvider = { input: 0, cached: 0, output: 0, turns: 0, apiAud: 0, incomplete: 0, incompleteTokens: 0 };
const openai = {
	...emptyProvider,
	input: 1_199_600,
	cached: 299_650,
	output: 24_580,
	turns: 1,
	apiAud: 0.125,
	incomplete: 1,
	incompleteTokens: 1,
};
const ollama = {
	...emptyProvider,
	input: 400,
	cached: 150,
	output: 100,
	turns: 1,
	apiAud: 0.2456,
	weeklySavedPercent: 1.234,
	incomplete: 1,
	incompleteTokens: 1,
	incompleteWeekly: 1,
};
const ticketProviders = {
	openai: emptyProvider,
	ollama: {
		...ollama,
		details: {
			apiUsd: 0.17,
			uncachedAud: 0.75,
			uncachedUsd: 0.52,
			pricedTurns: 1,
			noPrice: 0,
			noFx: 0,
			backfilled: 1,
			approximate: 0,
			durationMs: 20_000,
			timedTurns: 1,
			completedTurns: 1,
			failedTurns: 0,
			interruptedTurns: 0,
			unknownOutcome: 0,
			partialTurns: 0,
			benchmarkModels: ["gpt-6.1-terra"],
		},
	},
};
const cost = {
	providerTotals: { openai, ollama },
	providers: [
		{ id: "cloud", name: "OpenAI Primary", kind: "openai", current: true, workSharePercent: 75, ...openai },
		{ id: "local", name: "Local Ollama", kind: "ollama", workSharePercent: 25, ...ollama },
	],
	weeklyBudget: {
		window: { from: "2026-11-01T00:00:00.000Z", to: "2026-11-08T00:00:00.000Z" },
		defaultBucketId: "codex",
		buckets: ["codex", "other"].map((bucketId) => ({
			bucketId,
			bucket: bucketId,
			remainingPercent: 40,
			lastObservedAt: quotaObservedAt,
			resetsAt: "2026-11-10T00:00:00.000Z",
			fresh: true,
			additionalTickets: 8 as number | undefined,
			completedTickets: 3,
			coverageHours: 24,
			consumption: 15,
			observations: [
				{
					bucketId,
					bucket: bucketId,
					observedAt: quotaObservedAt,
					minutes: 10080,
					usedPercent: 60,
					resetsAt: "2026-11-10T00:00:00.000Z",
				},
			],
		})),
	},
	since,
	chats: costFixture({ input: 0, cached: 0, output: 0, turns: 0 }),
	quotaAttribution: [],
	totals: tokens,
	ticketEstimates: tokens,
	phases: [
		{ phase: "review", ...tokens },
		{ phase: "chat", ...tokens },
	],
	days: [{ date: "2026-11-10", input: tokens.input, cached: tokens.cached, output: tokens.output }],
	tickets: [
		{
			id: "TASK-2",
			title: "Search",
			epicId: "EPIC-1",
			status: "in-progress",
			...tokens,
			providerTotals: ticketProviders,
			phases: phaseFixtures(tokens).map((phase) =>
				phase.phase === "implementation" ? { ...phase, providerTotals: ticketProviders } : phase,
			),
		},
		{
			id: "TASK-1",
			title: "Cleanup",
			archivedAt: since,
			...costFixture({ input: 0, cached: 0, output: 0, turns: 0 }),
			phases: [],
		},
	],
	limits: {
		plan: "plus",
		windows: [
			{ bucket: "Codex", minutes: 300, usedPercent: 42, resetsAt: "2026-11-12T00:00:00.000Z" },
			{ bucket: "Codex", minutes: 10080, usedPercent: 67 },
		],
	},
};

test("Costs keeps its mobile header visible while a skeleton fills the dashboard", async ({ page }) => {
	const { promise: pending, resolve: release } = Promise.withResolvers<void>();
	await page.route("**/api/costs?*", async (route) => {
		await pending;
		await route.fulfill({ json: cost });
	});
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/costs");
	const title = page.getByRole("heading", { name: "Costs", exact: true });
	const loading = page.getByRole("status", { name: "Loading cost data" });
	try {
		await expect(title).toBeVisible();
		await expect(loading).toBeAttached();
		const skeleton = page.locator(".cost-dashboard[aria-busy='true']");
		await expect(skeleton.locator(".cost-provider-summary .cost-card")).toHaveCount(2);
		await expect(skeleton.locator(".cost-quota-grid progress:not([value])")).toHaveCount(2);
		await expect(skeleton.locator(".cost-budget-chart")).toBeVisible();
		await expect(skeleton.locator(".cost-token-chart")).toBeVisible();
	} finally {
		release();
	}
	await expect(page.getByRole("region", { name: "OpenAI", exact: true })).toBeVisible();
	await expect(loading).toHaveCount(0);
	await expect(title).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("Cost deep links render charts, ticket estimates and account windows on mobile", async ({ page }) => {
	let unavailable = true;
	let costReads = 0;
	let requestedRange: string | null = null;
	await page.clock.install({ time: new Date("2026-11-06T12:00:00.000Z") });
	await page.route(
		(url) => url.pathname.startsWith("/api/") && url.pathname !== "/api/settings",
		(route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/api/projects") return route.fulfill({ json: [] });
			if (path === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			if (path === "/api/costs") {
				costReads++;
				requestedRange = new URL(route.request().url()).searchParams.get("range");
				if (unavailable) return route.fulfill({ status: 503, json: {} });
				if (requestedRange === "-1hr") {
					const empty = costFixture({ input: 0, cached: 0, output: 0, turns: 0 });
					return route.fulfill({
						json: {
							...cost,
							totals: empty,
							ticketEstimates: empty,
							days: [],
							hours: [],
							providerTotals: {
								openai: emptyProvider,
								ollama: { ...emptyProvider, weeklySavedPercent: 0, incompleteWeekly: 0 },
							},
							providers: cost.providers.map((provider) => ({
								...provider,
								...emptyProvider,
								workSharePercent: 0,
								weeklySavedPercent: 0,
							})),
						},
					});
				}
				return route.fulfill({ json: cost });
			}
			return route.fulfill({ json: [] });
		},
	);
	await page.setViewportSize({ width: 390, height: 844 });
	await page.goto("/costs");
	await expect(page.getByRole("link", { name: "Projects", exact: true })).not.toHaveAttribute("aria-current");
	await expect(page.getByRole("link", { name: "Costs", exact: true })).toHaveAttribute("aria-current", "page");
	await expect(page.getByRole("alert")).toHaveText("Cost data is unavailable.");
	const settings = page.getByRole("dialog", { name: "Cost settings" });
	const settingsButton = page.getByRole("button", { name: "Cost settings" });
	await expect(settings).toBeHidden();
	await settingsButton.click();
	await expect(settings.getByRole("combobox", { name: "Local currency" })).toBeVisible();
	await expect(settings.getByRole("spinbutton", { name: "Monthly plan price" })).toBeVisible();
	await settings.getByRole("button", { name: "Close cost settings", exact: true }).click();
	await expect(settingsButton).toBeFocused();
	unavailable = false;
	await page.getByRole("button", { name: "Retry" }).click();
	const openai = page.getByRole("region", { name: "OpenAI", exact: true });
	await expect(openai.getByRole("heading", { name: "OpenAI" }).locator("svg")).toBeVisible();
	await expect(openai.getByRole("term")).toHaveText([
		"Input tokens",
		"Output tokens",
		"Estimated API cost",
		"Weekly limit remaining",
	]);
	await expect(openai).not.toContainText(/without an estimate|Token counts missing/);
	await expect(openai.getByRole("definition").filter({ hasText: "1.2m" })).toHaveText("1.2m (25% cached)");
	await expect(openai.getByText("24.6k", { exact: true })).toBeVisible();
	await expect(openai.getByText("AUD $0.13", { exact: true })).toBeVisible();
	await expect(openai.getByText("33%", { exact: true })).toBeVisible();
	const ollamaCard = page.getByRole("region", { name: "Ollama", exact: true });
	await expect(ollamaCard.getByRole("heading", { name: "Ollama" }).locator("img")).toBeVisible();
	await expect(ollamaCard.getByRole("term")).toHaveText([
		"Input tokens",
		"Output tokens",
		"OpenAI API equivalent (estimate)",
		"Weekly limit saved (estimate)",
	]);
	await expect(ollamaCard).not.toContainText(/without an estimate|Token counts missing/);
	await expect(ollamaCard.getByText("AUD $0.25", { exact: true })).toBeVisible();
	await expect(ollamaCard).toContainText("1.23%");
	const providerTable = page.getByRole("region", { name: "Provider costs" });
	await expect(providerTable).not.toContainText("without an estimate");
	await expect(providerTable.getByRole("rowheader")).toHaveText(["OpenAI Primary", "Local Ollama"]);
	await expect(providerTable.getByRole("row", { name: /OpenAI Primary/ }).getByRole("cell")).toHaveText([
		"1.2m (25% cached)",
		"24.6k",
		"75.0%",
		/^AUD \$0\.13/u,
		"—",
	]);
	const localRow = providerTable.getByRole("row", { name: /Local Ollama/ });
	await expect(localRow.getByRole("cell")).toHaveText(["400 (38% cached)", "100", "25.0%", "AUD $0.25", "1.23%"]);
	await expect(page.getByText("Account usage including standalone chats")).toHaveCount(0);
	await expect(page.getByText("Standalone chats", { exact: true })).toHaveCount(0);
	await expect(page.getByText("Recorded timestamp and remaining allowance")).toHaveCount(0);
	await expect(page.getByText(/Account-wide budget capacity/)).toHaveCount(0);
	const tokenChart = page.getByRole("application", { name: "Daily token usage" });
	await expect(tokenChart).toBeVisible();
	await tokenChart.press("ArrowRight");
	await expect(page.getByText("Input : 1.2m (25% cached)", { exact: true })).toBeVisible();
	await expect(page.getByText(/^Cached input :/u)).toHaveCount(0);
	await expect(page.getByText("Output : 24.7k")).toBeVisible();
	await expect(page.getByText("Daily values (UTC)", { exact: true })).toHaveCount(0);
	const limits = page.getByRole("heading", { name: "Current Codex account limits" });
	const providerHeading = page.getByRole("heading", { name: "Usage and cost by provider" });
	expect(
		await limits.evaluate(
			(element, other) => Boolean(element.compareDocumentPosition(other) & Node.DOCUMENT_POSITION_FOLLOWING),
			await providerHeading.elementHandle(),
		),
	).toBe(true);
	const period = page.getByRole("combobox", { name: "Cost time range", exact: true });
	await expect(period).toHaveText("-7d");
	expect(requestedRange).toBe("-7d");
	await chooseDropdown(period, "-1hr");
	await expect(page.getByText("No tokens recorded in this period.")).toBeVisible();
	await expect(localRow.getByRole("cell", { name: "0 (0% cached)", exact: true })).toBeVisible();
	await expect(localRow).toContainText("0.0%");
	await expect(page.getByRole("link", { name: "TASK-2 Search" })).toHaveAttribute(
		"href",
		"/costs?range=-1hr&ticket=TASK-2",
	);
	expect(requestedRange).toBe("-1hr");
	await chooseDropdown(period, "custom");
	const custom = page.getByRole("textbox", { name: "Custom range" });
	await custom.fill("-2.5d");
	await page.getByRole("button", { name: "Apply" }).click();
	await expect(page.getByText("Enter a range such as -14d or -12hr.")).toBeVisible();
	await custom.fill("-35d");
	await custom.press("Enter");
	await expect(page).toHaveURL("/costs?range=-35d");
	await expect(tokenChart).toBeVisible();
	expect(requestedRange).toBe("-35d");
	await chooseDropdown(period, "-7d");
	const codexChart = page.getByRole("application", { name: "codex weekly remaining allowance from 100% to 0%" });
	await expect(codexChart).toBeVisible();
	const budget = codexChart.locator("xpath=ancestor::section");
	await expect(budget.getByTitle(quotaObservedAt)).toHaveText("2 days ago");
	await expect(budget.getByTitle("2026-11-10T00:00:00.000Z")).toHaveText("in 3 days");
	await codexChart.locator(".recharts-line-dots .recharts-dot").last().hover();
	await expect(page.getByText("Remaining allowance : 40%")).toBeVisible();
	await expect(page.getByText(/Estimated additional tickets:.*≈ 8/)).toBeVisible();
	await chooseDropdown(page.getByRole("combobox", { name: "Weekly bucket", exact: true }), "other");
	const otherChart = page.getByRole("application", { name: "other weekly remaining allowance from 100% to 0%" });
	await expect(otherChart).toBeVisible();
	cost.weeklyBudget.buckets[1]!.additionalTickets = undefined;
	Object.assign(cost.weeklyBudget.buckets[1]!, { unavailable: "learning" });
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(page.getByText(/Estimated additional tickets:.*Learning usage pattern/)).toBeVisible();
	Object.assign(cost.weeklyBudget.buckets[1]!, { unavailable: "stale", fresh: false });
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(page.getByText(/Unavailable: latest observation/)).toBeVisible();
	await expect(page.getByRole("img", { name: "Ticket tokens by phase" })).toHaveAccessibleDescription("Review 1.22m");
	await expect(page.getByText("5-hour window")).toBeVisible();
	await expect(page.getByText("Weekly window")).toBeVisible();
	const fiveHourBar = page.getByRole("progressbar", { name: "Codex 5-hour window remaining" });
	await expect(fiveHourBar).toHaveAttribute("value", "58");
	await expect(fiveHourBar).toHaveAttribute("max", "100");
	await expect(page.getByText("58% remaining", { exact: true })).toBeVisible();
	await expect(page.locator("time[datetime='2026-11-12T00:00:00.000Z']")).toHaveText("in 5 days");
	const weeklyBar = page.getByRole("progressbar", { name: "Codex Weekly window remaining" });
	await expect(weeklyBar).toHaveAttribute("value", "33");
	await expect(weeklyBar).toHaveAttribute("max", "100");
	await expect(page.getByText("33% remaining", { exact: true })).toBeVisible();
	const ticket = page.getByRole("row", { name: /TASK-2 Search/ });
	await expect(ticket.getByRole("link")).toHaveCount(1);
	await expect(ticket.getByRole("link", { name: "TASK-2 Search" })).toBeVisible();
	await expect(ticket.getByRole("cell", { name: "1.22m", exact: true })).toBeVisible();
	await expect(ticket.getByText("AUD $0.02", { exact: true })).toBeVisible();
	await expect(ticket.getByRole("cell").filter({ hasText: "AUD $0.02" })).toHaveText("AUD $0.02");
	await expect(ticket).toContainText("$0.09");
	await expect(ticket).not.toContainText("missing pricing or usage");
	const archivedTicket = page.getByRole("row", { name: /TASK-1 Cleanup/ });
	await expect(archivedTicket.getByRole("link", { name: "TASK-1 Cleanup" })).toBeVisible();
	await expect(archivedTicket).not.toContainText("Archived");
	await expect(ticket).toContainText("0.123%");
	const phaseDetails = page
		.getByRole("region", { name: "Ticket costs" })
		.locator("tbody")
		.filter({ has: ticket })
		.locator("details");
	await phaseDetails.locator("summary").click();
	const phases = phaseDetails.getByRole("table", { name: "Cost by phase" });
	await expect(phases.getByRole("columnheader")).toHaveText([
		"Phase",
		"Estimated API cost",
		"Weekly limit spent (estimate)",
		"Effective cost (estimate)",
		"Tokens / turns",
	]);
	await expect(
		phases
			.getByRole("row", { name: /^implementation/ })
			.getByRole("cell")
			.first(),
	).toHaveText("AUD $0.25");
	await expect(phaseDetails.locator("xpath=..")).toHaveAttribute("colspan", "6");
	await expect(ticket).not.toContainText("gpt-6.1-terra");
	await expect(phaseDetails).not.toContainText(/All input uncached|USD|Incomplete token usage/);
	await chooseDropdown(page.getByRole("combobox", { name: "Sort tickets", exact: true }), "ticket");
	await expect(page.getByRole("region", { name: "Ticket costs" }).getByRole("row").nth(1)).toContainText("TASK-1");
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
	await expect(ticket.getByRole("link", { name: "TASK-2 Search" })).toHaveAttribute("href", `/costs?ticket=TASK-2`);
	const previousReads = costReads;
	await page.clock.fastForward(300_000);
	await expect.poll(() => costReads).toBeGreaterThan(previousReads);
	await page.setViewportSize({ width: 1280, height: 900 });
	await expect(otherChart).toBeVisible();
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("Cost account windows show remaining allowance and refill after reset", async ({ page }) => {
	await page.clock.install({ time: new Date("2026-11-06T12:00:00.000Z") });
	let windows: { bucket: string; minutes?: number; usedPercent: number; resetsAt?: string }[] = [
		{ bucket: "Codex", minutes: 300, usedPercent: 0 },
		{ bucket: "Codex", minutes: 10080, usedPercent: 0 },
	];
	await page.route(
		(url) => url.pathname.startsWith("/api/") && url.pathname !== "/api/settings",
		(route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/api/costs") return route.fulfill({ json: { ...cost, limits: { plan: "plus", windows } } });
			if (path === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			return route.fulfill({ json: [] });
		},
	);
	await page.goto("/costs");
	const fiveHourBar = page.getByRole("progressbar", { name: "Codex 5-hour window remaining" });
	const weeklyBar = page.getByRole("progressbar", { name: "Codex Weekly window remaining" });
	const refresh = page.getByRole("button", { name: "Refresh", exact: true });
	await expect(fiveHourBar).toHaveAttribute("value", "100");
	await expect(fiveHourBar).toHaveAttribute("max", "100");
	await expect(weeklyBar).toHaveAttribute("value", "100");
	await expect(weeklyBar).toHaveAttribute("max", "100");
	await expect(page.getByText("100% remaining", { exact: true })).toHaveCount(2);
	windows = windows.map((window) => ({ ...window, usedPercent: 100 }));
	await refresh.click();
	await expect(fiveHourBar).toHaveAttribute("value", "0");
	await expect(weeklyBar).toHaveAttribute("value", "0");
	await expect(page.getByText("0% remaining", { exact: true })).toHaveCount(2);
	windows = windows.map((window) => ({ ...window, usedPercent: 125 }));
	await refresh.click();
	await expect(fiveHourBar).toHaveAttribute("value", "0");
	await expect(weeklyBar).toHaveAttribute("value", "0");
	await expect(page.getByText("0% remaining", { exact: true })).toHaveCount(2);
	windows = [
		{ bucket: "Codex", minutes: 300, usedPercent: 0 },
		{ bucket: "Codex", minutes: 10080, usedPercent: 0 },
	];
	await refresh.click();
	await expect(fiveHourBar).toHaveAttribute("value", "100");
	await expect(weeklyBar).toHaveAttribute("value", "100");
	await expect(page.getByText("100% remaining", { exact: true })).toHaveCount(2);
	windows = [];
	await refresh.click();
	await expect(page.getByText("Codex hasn’t reported any usage windows.")).toBeVisible();
	await expect(page.locator(".cost-quota-grid progress")).toHaveCount(0);
});

test("ticket costs load in sorted batches", async ({ page }) => {
	const tickets = Array.from({ length: 32 }, (_, index) => ({
		...cost.tickets[0]!,
		epicId: undefined,
		id: `TASK-${index + 1}`,
		title: `Ticket ${index + 1}`,
		input: index + 1,
		cached: 0,
		output: 0,
	}));
	await page.route(
		(url) => url.pathname.startsWith("/api/") && url.pathname !== "/api/settings",
		(route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/api/costs") return route.fulfill({ json: { ...cost, tickets } });
			if (path === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			return route.fulfill({ json: [] });
		},
	);
	await page.goto("/costs");
	const table = page.getByRole("region", { name: "Ticket costs" });
	const loadMore = page.getByRole("button", { name: "Load more", exact: true });
	await expect(table.getByRole("link")).toHaveCount(15);
	await expect(table.getByRole("link").first()).toContainText("TASK-32");
	await loadMore.click();
	await expect(table.getByRole("link")).toHaveCount(30);
	await loadMore.click();
	await expect(table.getByRole("link")).toHaveCount(32);
	await expect(loadMore).toHaveCount(0);
	await chooseDropdown(page.getByRole("combobox", { name: "Sort tickets" }), "ticket");
	await expect(table.getByRole("link")).toHaveCount(15);
	await expect(table.getByRole("link").first()).toContainText("TASK-1");
	await expect(loadMore).toBeVisible();
});

test("legacy project Cost paths show the unknown-route view", async ({ page }) => {
	await page.route(
		(url) => url.pathname.startsWith("/api/") && url.pathname !== "/api/settings",
		(route) => route.fulfill({ status: 404, json: {} }),
	);
	await page.goto(`/projects/${projectId}/cost`);
	await expect(page.getByRole("heading", { name: "Page not found" })).toBeVisible();
	await expect(page.getByRole("link", { name: "Projects", exact: true })).not.toHaveAttribute("aria-current");
	await expect(page).toHaveURL(`/projects/${projectId}/cost`);
});

test("weekly chart follows each response window and bucket, including refresh and empty history", async ({ page }) => {
	const base = Date.parse("2026-11-28T12:00:00.000Z");
	const iso = (time: number) => new Date(time).toISOString();
	const day = 86_400_000;
	let advance = 0;
	let empty = false;
	await page.route(
		(url) => url.pathname.startsWith("/api/") && url.pathname !== "/api/settings",
		(route) => {
			const url = new URL(route.request().url());
			if (url.pathname === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			if (url.pathname !== "/api/costs") return route.fulfill({ json: [] });
			const range = url.searchParams.get("range") ?? "-7d";
			const end = base + advance;
			const length = Number.parseInt(range.slice(1), 10) * (range.endsWith("hr") ? 3_600_000 : day);
			const from = end - length;
			const observations = [0, 7, 14, 21].map((days) => {
				const start = base - (21 - days) * day - 1_800_000;
				return {
					bucketId: "codex",
					bucket: "codex",
					minutes: 10080,
					observedAt: iso(start + 300_000),
					resetsAt: iso(start + 7 * day),
					usedPercent: 20 + days,
				};
			});
			observations.push({ ...observations[2]!, observedAt: iso(base - 2_400_000) });
			observations.push({ ...observations[3]!, observedAt: iso(base + 2 * 3_600_000) });
			const visible = observations.filter(
				(entry) => Date.parse(entry.observedAt) >= from && Date.parse(entry.observedAt) <= end,
			);
			return route.fulfill({
				json: {
					...cost,
					weeklyBudget: {
						window: { from: iso(from), to: iso(end) },
						defaultBucketId: "codex",
						buckets: empty
							? []
							: cost.weeklyBudget.buckets.map((bucket) => ({
									...bucket,
									observations: visible.map((point) => ({
										...point,
										bucketId: bucket.bucketId,
										bucket: bucket.bucket,
									})),
								})),
					},
				},
			});
		},
	);
	await page.goto("/costs?range=-28d");
	const chart = page.getByRole("application", { name: /codex weekly remaining/ });
	await expect(chart).toBeVisible();
	await expect(chart.locator(".recharts-reference-line")).toHaveCount(4);
	await expect(chart.locator(".recharts-line-dots .recharts-dot")).toHaveCount(9);
	const range = page.getByRole("combobox", { name: "Cost time range", exact: true });
	await chooseDropdown(range, "-1hr");
	await expect(chart.locator(".recharts-reference-line")).toHaveCount(2);
	await expect(chart.locator(".recharts-line-dots .recharts-dot")).toHaveCount(3);
	await chart.locator(".recharts-line-dots .recharts-dot").nth(1).hover();
	await expect(page.getByText("Weekly reset : 100%")).toBeVisible();
	await expect(chart).toContainText(
		new Date(base - 3_600_000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
	);
	await chooseDropdown(page.getByRole("combobox", { name: "Weekly bucket", exact: true }), "other");
	await expect(page.getByRole("application", { name: /other weekly remaining/ })).toBeVisible();
	advance = 3 * 3_600_000;
	await chooseDropdown(range, "custom");
	await page.getByRole("textbox", { name: "Custom range" }).fill("-2hr");
	await page.getByRole("button", { name: "Apply" }).click();
	await expect(page).toHaveURL("/costs?range=-2hr");
	await expect(chart).toBeVisible();
	await chooseDropdown(page.getByRole("combobox", { name: "Weekly bucket", exact: true }), "other");
	const other = page.getByRole("application", { name: /other weekly remaining/ });
	await expect(other.locator(".recharts-line-dots .recharts-dot")).toHaveCount(1);
	advance += 3_600_000;
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(other).toContainText(
		new Date(base + advance).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
	);
	empty = true;
	await page.getByRole("button", { name: "Refresh", exact: true }).click();
	await expect(page.getByText("Learning usage pattern. No weekly quota observations yet.")).toBeVisible();
});

test("Costs links open archived tickets outside the active board", async ({ page }) => {
	let ticketRange: string | null = null;
	await page.route(
		(url) => url.pathname.startsWith("/api/") && url.pathname !== "/api/settings",
		(route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/api/costs") return route.fulfill({ json: cost });
			if (path === "/api/projects")
				return route.fulfill({ json: [{ id: projectId, name: "Forge", status: "ready", createdAt: since }] });
			if (path === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			if (path === "/api/tickets") return route.fulfill({ json: [] });
			if (path === "/api/epics") return route.fulfill({ json: [] });
			if (path === "/api/tickets/TASK-1")
				return route.fulfill({
					json: {
						id: "TASK-1",
						projectId: null,
						title: "Cleanup",
						description: "Archived scope",
						status: "done",
						archivedAt: since,
						createdAt: since,
					},
				});
			if (path === "/api/tickets/TASK-1/workflow")
				return route.fulfill({
					json: { ticketId: "TASK-1", state: "idle", phase: "implementation", mergeAttempts: 0 },
				});
			if (path === "/api/tickets/TASK-1/cost") {
				ticketRange = new URL(route.request().url()).searchParams.get("range");
				return route.fulfill({ json: { since, ticket: cost.tickets[1], phases: [] } });
			}
			return route.fulfill({ status: 404, json: {} });
		},
	);
	await page.goto("/costs?range=-12hr");
	await page
		.getByRole("row", { name: /TASK-1 Cleanup/ })
		.getByRole("link")
		.click();
	await expect(page).toHaveURL(/\/costs\?range=-12hr&ticket=TASK-1(?:&tab=details)?$/);
	const panel = page.getByRole("dialog", { name: "TASK-1" });
	await expect(panel).toBeVisible();
	await expect(panel.getByText("Archived scope", { exact: true })).toBeVisible();
	await panel.getByRole("tab", { name: "Cost" }).click();
	await expect(panel.getByText("No usage recorded for this ticket in this period.")).toBeVisible();
	expect(ticketRange).toBe("-12hr");
	await panel.getByRole("button", { name: "Close ticket" }).click();
	await expect(panel).toHaveCount(0);
	await expect(page).toHaveURL("/costs?range=-12hr");
	await expect(page.getByRole("heading", { name: "Costs", exact: true })).toBeVisible();
	await page.goForward();
	await expect(panel).toBeVisible();
	await page.goBack();
	await expect(page).toHaveURL("/costs?range=-12hr");
	await expect(panel).toHaveCount(0);
});

test("legacy Settings Costs deep links canonicalize while preserving range, ticket tab and fragment", async ({
	page,
}) => {
	let ticketRange: string | null = null;
	await page.route(
		(url) => url.pathname.startsWith("/api/") && url.pathname !== "/api/settings",
		(route) => {
			const path = new URL(route.request().url()).pathname;
			if (path === "/api/costs") return route.fulfill({ json: cost });
			if (path === "/api/projects")
				return route.fulfill({ json: [{ id: projectId, name: "Forge", status: "ready", createdAt: since }] });
			if (path === "/api/accounts")
				return route.fulfill({
					json: {
						codex: { connection: "available", login: { state: "idle" } },
						github: { connection: "available", login: { state: "idle" } },
					},
				});
			if (path === "/api/tickets") return route.fulfill({ json: [] });
			if (path === "/api/epics") return route.fulfill({ json: [] });
			if (path === "/api/tickets/TASK-1")
				return route.fulfill({
					json: {
						id: "TASK-1",
						projectId: null,
						title: "Cleanup",
						description: "Archived scope",
						status: "done",
						archivedAt: since,
						createdAt: since,
					},
				});
			if (path === "/api/tickets/TASK-1/workflow")
				return route.fulfill({
					json: { ticketId: "TASK-1", state: "idle", phase: "implementation", mergeAttempts: 0 },
				});
			if (path === "/api/tickets/TASK-1/cost") {
				ticketRange = new URL(route.request().url()).searchParams.get("range");
				return route.fulfill({ json: { since, ticket: cost.tickets[1], phases: [] } });
			}
			return route.fulfill({ status: 404, json: {} });
		},
	);
	await page.goto("/settings?view=costs&range=-12hr&ticket=TASK-1&tab=cost#reading");
	await expect(page).toHaveURL("/costs?range=-12hr&ticket=TASK-1&tab=cost#reading");
	await expect(page.getByRole("heading", { name: "Costs", exact: true })).toBeVisible();
	await expect(page.getByRole("link", { name: "Costs", exact: true })).toHaveAttribute("aria-current", "page");
	const panel = page.getByRole("dialog", { name: "TASK-1" });
	await expect(panel).toBeVisible();
	await expect(panel.getByRole("tab", { name: "Cost", exact: true })).toHaveAttribute("aria-selected", "true");
	await expect(panel.getByText("No usage recorded for this ticket in this period.")).toBeVisible();
	expect(ticketRange).toBe("-12hr");
	await panel.getByRole("button", { name: "Close ticket" }).click();
	await expect(panel).toHaveCount(0);
	await expect(page).toHaveURL("/costs?range=-12hr#reading");
	await page.goForward();
	await expect(panel).toBeVisible();
	await expect(page).toHaveURL("/costs?range=-12hr&ticket=TASK-1&tab=cost#reading");
	await page.goBack();
	await expect(page).toHaveURL("/costs?range=-12hr#reading");
	await expect(panel).toHaveCount(0);
});

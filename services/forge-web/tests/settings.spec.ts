import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";

import { defaultMaxHandoffs, type ModelProvider } from "@forge/contracts/model-providers";
import { defaultForgeSettings, type AboutSettings } from "@forge/contracts/settings";
import { expect, test, type Page } from "@playwright/test";

import { buildInfo } from "../../../scripts/build-info.mjs";
import { MockApi } from "../dev/mock-api.ts";
import { chooseDropdown } from "./dropdown-helpers.ts";

test("Forge logs follow a visible live session and copy the latest 1,000 records", async ({ page }) => {
	await setup(page);
	await page.addInitScript(() => {
		let hidden = false;
		let clipboard = "";
		let rejectCopy = false;
		Object.defineProperty(document, "hidden", { get: () => hidden });
		Object.defineProperty(navigator, "clipboard", {
			value: {
				writeText: async (text: string) => {
					if (rejectCopy) throw new Error("Clipboard denied");
					clipboard = text;
				},
				readText: async () => clipboard,
			},
		});
		document.addEventListener("test-hide", () => {
			hidden = !hidden;
			document.dispatchEvent(new Event("visibilitychange"));
		});
		document.addEventListener("test-reject-copy", () => {
			rejectCopy = true;
		});
	});
	const streams = new Set<ServerResponse>();
	let connections = 0;
	const server = createServer((_request, response) => {
		connections++;
		streams.add(response);
		response.once("close", () => streams.delete(response));
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing log fixture listener");
	await page.route("**/api/settings/logs/events", (route) =>
		route.fulfill({
			status: 307,
			headers: { location: "http://127.0.0.1:" + address.port + "/logs" },
		}),
	);
	const waitForStreams = (count: number) => expect.poll(() => streams.size).toBe(count);
	const connect = async () => {
		await waitForStreams(1);
		const response = [...streams][0]!;
		response.writeHead(200, {
			"content-type": "text/event-stream",
			"access-control-allow-origin": "*",
			"cache-control": "no-store",
		});
		response.write("retry: 50\n\n: connected\n\n");
		return response;
	};
	const emit = (lines: string[], source = "stdout") => {
		for (const response of streams)
			response.write(
				lines.map((line) => "event: log\ndata: " + JSON.stringify({ source, line }) + "\n\n").join(""),
			);
	};

	try {
		await page.goto("/settings?view=logs");
		await expect(page.getByRole("tab", { name: "Forge logs" })).toHaveAttribute("aria-selected", "true");
		await expect(page.getByText("Connecting to Forge logs…")).toBeVisible();
		await expect(page.getByText("No logs received yet.")).toBeVisible();
		await connect();
		emit(
			[
				JSON.stringify({
					level: 50,
					time: "2026-01-01",
					msg: "Request complete",
					method: "GET",
					path: "/local-test",
					status: 500,
					err: { stack: "Error: failure\n    at test" },
				}),
			],
			"stderr",
		);
		emit(['{"malformed"']);
		const list = page.getByRole("region", { name: "Log entries" });
		const summary = list.locator("summary").first();
		await expect(summary).toContainText("GET /local-test");
		await expect(summary).toContainText("500");
		await expect(summary).toContainText("stderr");
		await expect(summary).toHaveCSS("color", "rgb(255, 180, 172)");
		await summary.focus();
		await page.keyboard.press("Enter");
		await expect(list.getByLabel("Diagnostics")).toHaveText("err\n\nerr.stack\nError: failure\n    at test");
		await expect(list.getByLabel("Diagnostics")).toHaveCSS("background-color", "rgb(53, 32, 34)");
		await expect(list.getByText('{"malformed"', { exact: true }).first()).toBeVisible();

		await page.getByRole("button", { name: "Pause", exact: true }).click();
		await expect(page.getByText("Paused", { exact: true })).toBeVisible();
		await waitForStreams(0);
		emit(["missed while paused"]);
		await page.getByRole("button", { name: "Resume", exact: true }).click();
		await expect(page.getByText("Connecting to Forge logs…")).toBeVisible();
		await connect();
		emit(["after resume"]);
		await expect(list.locator("summary").last()).toContainText("after resume");
		await page.evaluate(() => document.dispatchEvent(new Event("test-hide")));
		await expect(page.getByText("Paused", { exact: true })).toBeVisible();
		await waitForStreams(0);
		emit(["missed while hidden"]);
		await page.evaluate(() => document.dispatchEvent(new Event("test-hide")));
		const restored = await connect();
		await expect(page.getByText("Live", { exact: true })).toBeVisible();
		restored.destroy();
		await expect(page.getByText("Reconnecting to Forge logs…")).toBeVisible();
		await connect();
		await expect(page.getByText("Live", { exact: true })).toBeVisible();
		expect(connections).toBe(4);
		await expect(list.locator("summary")).toHaveCount(3);
		emit(Array.from({ length: 1001 }, (_, index) => "record " + index));
		await expect(list.locator("summary")).toHaveCount(1000);
		await expect(list.locator("summary").first()).toContainText("record 1");
		await expect(list.locator("summary").last()).toContainText("record 1000");
		const distanceFromBottom = () =>
			list.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
		await expect.poll(distanceFromBottom).toBeLessThanOrEqual(2);
		await list.evaluate((element) => {
			element.scrollTop = 200;
			element.dispatchEvent(new Event("scroll"));
		});
		emit(["record 1001"]);
		await expect(list.locator("summary").last()).toContainText("record 1001");
		expect(await distanceFromBottom()).toBeGreaterThan(1000);
		await page.getByRole("button", { name: "Copy logs" }).click();
		await expect(page.getByText("Logs copied")).toBeVisible();
		expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
			Array.from({ length: 1000 }, (_, index) => "record " + (index + 2)).join("\n"),
		);
		await page.evaluate(() => document.dispatchEvent(new Event("test-reject-copy")));
		await page.getByRole("button", { name: "Copy logs" }).click();
		await expect(page.getByText("Could not copy logs")).toBeVisible();

		await page.getByRole("tab", { name: "Model providers" }).click();
		await waitForStreams(0);
		await page.getByRole("tab", { name: "Forge logs" }).click();
		await expect(page.getByText("No logs received yet.")).toBeVisible();
	} finally {
		server.close();
		server.closeAllConnections();
	}
});

test("About tracks backend deployments independently of the loaded frontend", async ({ page }) => {
	await setup(page);
	await page.clock.install();
	const frontendBuild = buildInfo("forge-web");
	expect(frontendBuild.commitSha).toMatch(/^[a-f\d]{40}$/);
	const frontendSha = frontendBuild.commitSha!;
	const newSha = `${frontendSha.slice(0, -1)}${frontendSha.endsWith("0") ? "1" : "0"}`;
	const initial = Promise.withResolvers<void>();
	let release = initial.promise;
	let response: AboutSettings | null = {
		backend: { ...frontendBuild, codexCliVersion: "0.171.0" },
		relay: {
			status: "connected",
			build: { commitSha: newSha, packageVersion: "0.1.0" },
			clients: [
				{ workerId: "matching-worker", commitSha: frontendSha },
				{ workerId: "different-worker", commitSha: newSha },
				{ workerId: "starting-worker", commitSha: null },
			],
		},
	};
	await page.route("**/api/settings/about", async (route) => {
		await release;
		await route.fulfill(response ? { json: response } : { status: 503, json: {} });
	});
	await page.goto("/settings?view=about");
	await expect(page.getByRole("tab", { name: "About" })).toHaveAttribute("aria-selected", "true", {
		timeout: 15_000,
	});
	const frontend = page.getByRole("region", { name: "Forge frontend" });
	const backend = page.getByRole("region", { name: "Forge backend" });
	const relay = page.getByRole("region", { name: "Ollama relay" });
	const client = (id: string) => relay.locator("dl > div").filter({ hasText: id });
	await expect(frontend.getByText(frontendSha, { exact: true })).toBeVisible();
	await expect(page.getByRole("status").filter({ hasText: "Loading backend and relay" })).toBeVisible();
	initial.resolve();
	await expect(backend.getByText(frontendSha, { exact: true })).toBeVisible();
	await expect(backend.getByText("0.171.0")).toBeVisible();
	await expect(frontend.getByText("Differs from backend")).toHaveCount(0);
	await expect(relay.getByText(newSha, { exact: true })).toHaveCount(2);
	await expect(relay.getByText("Differs from backend")).toHaveCount(2);
	await expect(client("different-worker").getByText("Differs from backend")).toHaveCSS("color", "rgb(227, 179, 65)");
	await expect(client("matching-worker").getByText("Differs from backend")).toHaveCount(0);
	await expect(client("starting-worker").getByText("Unknown")).toBeVisible();

	response.backend.commitSha = newSha;
	response.relay.clients.shift();
	await page.clock.runFor(30_000);
	await expect(backend.getByText(newSha, { exact: true })).toBeVisible();
	await expect(frontend.getByText(frontendSha, { exact: true })).toBeVisible();
	await expect(frontend.getByText("Differs from backend")).toBeVisible();
	await expect(relay.getByText("Differs from backend")).toHaveCount(0);
	await expect(relay.getByText("matching-worker", { exact: true })).toHaveCount(0);

	response.relay.clients = [];
	await page.clock.runFor(30_000);
	await expect(relay.getByText("No connected clients.")).toBeVisible();
	response.relay = { status: "unconfigured", build: null, clients: [] };
	await page.clock.runFor(30_000);
	await expect(relay.getByText("Relay is unconfigured.")).toBeVisible();
	response.relay.status = "unavailable";
	await page.clock.runFor(30_000);
	await expect(relay.getByText("Relay is unavailable.")).toBeVisible();
	response = null;
	await page.clock.runFor(30_000);
	await expect(page.getByText("Backend and relay build information unavailable.")).toBeVisible();
	await expect(frontend.getByText(frontendSha, { exact: true })).toBeVisible();
	await page.getByRole("tab", { name: "Model providers" }).click();
	const next = Promise.withResolvers<void>();
	release = next.promise;
	const request = page.waitForRequest("**/api/settings/about");
	await page.getByRole("tab", { name: "About" }).click();
	await request;
	const aborted = page.waitForEvent("requestfailed", {
		predicate: (request) => request.url().endsWith("/api/settings/about"),
	});
	await page.getByRole("tab", { name: "Model providers" }).click();
	await aborted;
	next.resolve();
});

async function setup(page: Page, verified = false) {
	let settings = { ...defaultForgeSettings };
	const providers: ModelProvider[] = [];
	const writes: unknown[] = [];
	const patches: { id: string; input: Record<string, unknown> }[] = [];
	let loginRequests = 0;
	let login: Record<string, unknown> = verified
		? { connection: "available", account: { name: "owner@example.test" }, login: { state: "completed" } }
		: { connection: "available", login: { state: "idle" } };
	await page.route("**/api/projects", (route) => route.fulfill({ json: [] }));
	await page.route("**/api/task-agents", (route) => route.fulfill({ json: [] }));
	await page.route("**/api/costs?*", (route) =>
		route.fulfill({ json: new MockApi().read(new URL(route.request().url())) }),
	);
	await page.route("**/api/settings", (route) => {
		if (route.request().method() === "PUT") settings = route.request().postDataJSON();
		return route.fulfill({ json: settings });
	});
	await page.route("**/api/settings/disk-usage", (route) =>
		route.fulfill({
			json: { filesystem: null, entries: [], docker: null, pipelineBusy: false, mountCheckAvailable: true },
		}),
	);
	await page.route("**/api/accounts", (route) =>
		route.fulfill({ json: { codex: login, github: { connection: "available", login: { state: "idle" } } } }),
	);
	await page.route("**/api/accounts/codex/*", (route) => {
		loginRequests++;
		expect(providers).toHaveLength(1);
		login = route.request().url().endsWith("cancel")
			? { connection: "available", login: { state: "cancelled" } }
			: {
					connection: "available",
					login: {
						state: "pending",
						verificationUrl: "https://auth.openai.com/codex/device",
						userCode: "ABCD-1234",
					},
				};
		return route.fulfill({ json: login });
	});
	await page.route("**/api/model-providers{,/**}", (route) => {
		const request = route.request();
		const path = new URL(request.url()).pathname;
		const provider = providers.find((p) => path.includes(p.id));
		if (path.endsWith("comparison-models"))
			return route.fulfill({ json: { models: ["gpt-5.4", "gpt-6.1-terra"], defaultModel: "gpt-6.1-terra" } });
		if (path.endsWith("model-options"))
			return route.fulfill({
				json: {
					models: [
						{
							id: "model-a",
							name: "Model A",
							isDefault: true,
							supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
						},
					],
					skills: [],
				},
			});
		if (request.method() === "POST") {
			const input = request.postDataJSON();
			const value = {
				...input,
				id: `123e4567-e89b-42d3-a456-${String(426614174001 + providers.length)}`,
				retired: false,
			};
			providers.push(value);
			writes.push(input);
			return route.fulfill({ status: 201, json: value });
		}
		if (request.method() === "PATCH" && provider) {
			const input = request.postDataJSON();
			writes.push(input);
			patches.push({ id: provider.id, input });
			Object.assign(provider, input);
			if (provider.compactionThresholdTokens === null) delete provider.compactionThresholdTokens;
			if (provider.comparisonModel === null) delete provider.comparisonModel;
			return route.fulfill({ json: provider });
		}
		if (request.method() === "DELETE" && provider) {
			provider.retired = true;
			return route.fulfill({ status: 204 });
		}
		return route.fulfill({ json: providers.filter((p) => !p.retired) });
	});
	return { providers, writes, patches, settings: () => settings, loginRequests: () => loginRequests };
}

test("Disk usage shows a compact loading spinner while the usage request is pending", async ({ page }) => {
	await setup(page);
	let releaseScan: () => void = () => {};
	const scan = new Promise<void>((resolve) => {
		releaseScan = resolve;
	});
	await page.route("**/api/settings/disk-usage", async (route) => {
		await scan;
		await route.fulfill({
			json: {
				filesystem: { total: 8192, available: 4096 },
				entries: [
					{
						kind: "worktree",
						id: "ready",
						label: "Active checkout",
						bytes: 1024,
						status: "in-use",
						canDelete: false,
					},
				],
				docker: null,
				pipelineBusy: false,
				mountCheckAvailable: true,
			},
		});
	});
	await page.goto("/settings?view=disk");
	const disk = page.getByRole("region", { name: "Disk usage" });
	const spinner = disk.locator(".loading-spinner");
	await expect(spinner).toBeVisible();
	await expect(spinner).toHaveCSS("animation-name", "loading-spin");
	await expect(page.locator(".skeleton-panel")).toHaveCount(0);
	await expect(disk.getByText("Measuring disk usage…")).toBeVisible();
	releaseScan();
	await expect(spinner).toHaveCount(0);
	await expect(disk.getByText("Active checkout")).toBeVisible();
});

test("Disk usage protects active storage and confirms orphan deletion and Docker prune", async ({ page }) => {
	await setup(page);
	let removed = false;
	const actions: unknown[] = [];
	const operation = {
		id: "123e4567-e89b-42d3-a456-426614174001",
		target: "prune",
		status: "running",
		progress: "Pruning",
		failures: [],
		retained: [],
		remaining: null,
	};
	await page.route("**/api/settings/disk-usage", (route) =>
		route.fulfill({
			json: {
				filesystem: { total: 8192, available: 4096 },
				entries: [
					{
						kind: "worktree",
						id: "ready",
						label: "Active checkout",
						bytes: 1024,
						status: "in-use",
						canDelete: false,
					},
					...(removed
						? []
						: [
								{
									kind: "artifact",
									id: "artifact",
									label: "Old run",
									bytes: 2048,
									status: "orphaned",
									canDelete: true,
								},
							]),
				],
				docker: [{ type: "Images", total: 2, active: 1, size: "700MB", reclaimable: "500MB" }],
				pipelineBusy: false,
				mountCheckAvailable: true,
			},
		}),
	);
	await page.route("**/api/settings/disk-usage/cleanup", (route) => {
		actions.push(route.request().postDataJSON());
		removed = true;
		return route.fulfill({ json: { removed: 1, skipped: 0, failures: [] } });
	});
	await page.route("**/api/settings/disk-usage/docker-prune", (route) => {
		actions.push(route.request().postDataJSON());
		return route.fulfill({ status: 202, json: operation });
	});
	await page.route(`**/api/board/docker/operations/${operation.id}`, (route) =>
		route.fulfill({ json: { ...operation, status: "completed" } }),
	);
	await page.goto("/settings?view=disk");
	const disk = page.getByRole("region", { name: "Disk usage" });
	await expect(disk.getByText("4 KiB available of 8 KiB", { exact: false })).toBeVisible();
	await expect(disk.getByRole("button", { name: "Delete Active checkout" })).toBeDisabled();
	await disk.getByRole("button", { name: "Delete Old run" }).click();
	await page.getByRole("dialog", { name: "Delete Old run?" }).getByRole("button", { name: "Cancel" }).click();
	expect(actions).toEqual([]);
	await disk.getByRole("button", { name: "Delete orphaned" }).click();
	await page
		.getByRole("dialog", { name: /Delete all orphaned/ })
		.getByRole("button", { name: "Delete", exact: true })
		.click();
	await expect(disk.getByText("1 removed.")).toBeVisible();
	await expect(disk.getByText("Old run")).toHaveCount(0);
	await disk.getByRole("button", { name: "Prune unused Docker resources" }).click();
	await page
		.getByRole("dialog", { name: "Run docker system prune -a?" })
		.getByRole("button", { name: "Prune" })
		.click();
	await expect(disk.getByText("Docker prune completed.")).toBeVisible();
	expect(actions).toEqual([{ mode: "orphaned" }, { target: "prune" }]);
});

test("a confirmed Docker storage reset confirms once, shows progress, and remeasures disk usage", async ({ page }) => {
	await setup(page);
	let inventoryRequests = 0;
	const resetBodies: unknown[] = [];
	const operation = {
		id: "123e4567-e89b-42d3-a456-426614174002",
		target: "reset",
		status: "running",
		progress: "Removing nested Docker storage",
		failures: [],
		retained: [],
		remaining: null,
		reclaimedBytes: null,
	};
	let polls = 0;
	await page.route("**/api/settings/disk-usage", (route) => {
		inventoryRequests++;
		return route.fulfill({
			json: {
				filesystem: { total: 8192, available: 4096 },
				entries: [],
				docker: null,
				pipelineBusy: false,
				mountCheckAvailable: true,
				dockerResetSupported: true,
			},
		});
	});
	await page.route("**/api/settings/disk-usage/docker-reset", (route) => {
		resetBodies.push(route.request().postDataJSON());
		return route.fulfill({ status: 202, json: operation });
	});
	await page.route(`**/api/board/docker/operations/${operation.id}`, (route) => {
		polls++;
		return route.fulfill({
			json:
				polls === 1
					? operation
					: {
							...operation,
							status: "completed",
							progress: "Docker storage reset complete",
							reclaimedBytes: 512,
						},
		});
	});
	await page.goto("/settings?view=disk");
	const disk = page.getByRole("region", { name: "Disk usage" });
	const reset = disk.getByRole("button", { name: "Reset Docker storage" });
	await expect(disk.getByText("Forge Docker usage is unavailable.")).toBeVisible();
	await expect(disk.getByText("Docker storage reset is unavailable in this deployment.")).toHaveCount(0);
	await expect(reset).toBeEnabled();
	await reset.click();
	const dialog = page.getByRole("dialog", { name: "Reset Docker storage?" });
	await expect(
		dialog.getByText(
			"This permanently removes all nested Docker images, containers, volumes, and build cache. Running nested containers will be interrupted.",
		),
	).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
	await dialog.getByRole("button", { name: "Cancel" }).click();
	expect(resetBodies).toEqual([]);
	const settled = inventoryRequests;
	await reset.click();
	await dialog.getByRole("button", { name: "Reset" }).click();
	await expect(disk.getByText("Removing nested Docker storage")).toBeVisible();
	await expect(disk.getByText("Docker storage reset completed. Reclaimed 512 B.")).toBeVisible();
	expect(resetBodies).toEqual([{}]);
	await expect.poll(() => inventoryRequests).toBeGreaterThan(settled);
});

test("busy, failed, and measured Docker storage reset outcomes reach the owner", async ({ page }) => {
	await setup(page);
	const resetBodies: unknown[] = [];
	let conflict: { status: number; error: string } | undefined = {
		status: 409,
		error: "docker-reset-pipeline-busy",
	};
	let outcome: Record<string, unknown> = {};
	const operation = {
		id: "123e4567-e89b-42d3-a456-426614174003",
		target: "reset",
		status: "running",
		progress: "Removing nested Docker storage",
		failures: [],
		retained: [],
		remaining: null,
		reclaimedBytes: null,
	};
	await page.route("**/api/settings/disk-usage", (route) =>
		route.fulfill({
			json: {
				filesystem: null,
				entries: [],
				docker: null,
				pipelineBusy: false,
				mountCheckAvailable: true,
				dockerResetSupported: true,
			},
		}),
	);
	await page.route("**/api/settings/disk-usage/docker-reset", (route) => {
		resetBodies.push(route.request().postDataJSON());
		return conflict
			? route.fulfill({ status: conflict.status, json: { error: conflict.error } })
			: route.fulfill({ status: 202, json: operation });
	});
	await page.route(`**/api/board/docker/operations/${operation.id}`, (route) => route.fulfill({ json: outcome }));
	await page.goto("/settings?view=disk");
	const disk = page.getByRole("region", { name: "Disk usage" });
	const reset = disk.getByRole("button", { name: "Reset Docker storage" });
	await expect(reset).toBeEnabled();
	const submit = async () => {
		await reset.click();
		await page
			.getByRole("dialog", { name: "Reset Docker storage?" })
			.getByRole("button", { name: "Reset" })
			.click();
	};
	conflict = { status: 409, error: "docker-reset-pipeline-busy" };
	await submit();
	await expect(
		disk.getByText("A pipeline is running. Wait for it to finish before resetting Docker storage."),
	).toBeVisible();
	conflict = { status: 409, error: "docker-reset-in-progress" };
	await submit();
	await expect(
		disk.getByText("A Docker storage reset is already in progress. Refresh to follow its progress."),
	).toBeVisible();
	conflict = { status: 409, error: "docker-busy" };
	await submit();
	await expect(disk.getByText("Docker cleanup is already running. Refresh to follow its progress.")).toBeVisible();
	conflict = undefined;
	outcome = { ...operation, status: "partial", failures: ["Docker reset failed while restarting the nested daemon"] };
	await submit();
	await expect(
		disk.getByText("Docker storage reset failed. Docker reset failed while restarting the nested daemon."),
	).toBeVisible();
	outcome = { ...operation, status: "completed", reclaimedBytes: 0 };
	await submit();
	await expect(disk.getByText("Docker storage reset completed. Reclaimed 0 B.")).toBeVisible();
	outcome = { ...operation, status: "completed", reclaimedBytes: null };
	await submit();
	await expect(
		disk.getByText("Docker storage reset completed. Reclaimed storage could not be measured."),
	).toBeVisible();
	expect(resetBodies).toEqual([{}, {}, {}, {}, {}, {}]);
});

test("Docker storage reset is unavailable without supervisor support or while the pipeline is busy", async ({
	page,
}) => {
	await setup(page);
	await page.goto("/settings?view=disk");
	const disk = page.getByRole("region", { name: "Disk usage" });
	const reset = disk.getByRole("button", { name: "Reset Docker storage" });
	await expect(reset).toBeDisabled();
	await expect(disk.getByText("Docker storage reset is unavailable in this deployment.")).toBeVisible();
	await page.route("**/api/settings/disk-usage", (route) =>
		route.fulfill({
			json: {
				filesystem: null,
				entries: [],
				docker: null,
				pipelineBusy: true,
				mountCheckAvailable: true,
				dockerResetSupported: true,
			},
		}),
	);
	await page.reload();
	await expect(reset).toBeDisabled();
	await expect(disk.getByText("Docker storage reset is unavailable in this deployment.")).toHaveCount(0);
	await expect(disk.getByText("Docker prune is available when the pipeline finishes.")).toBeVisible();
});

test("a replacement OpenAI provider reuses a verified account without starting another login", async ({ page }) => {
	const f = await setup(page, true);
	await page.goto("/settings");
	for (const name of ["Original", "Replacement"]) {
		await page.getByRole("button", { name: "Add provider", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "Model provider", exact: true });
		await dialog.getByLabel("Name", { exact: true }).fill(name);
		await dialog.getByRole("button", { name: "Continue", exact: true }).click();
		await expect(dialog.getByText("Account verified.")).toBeVisible();
		await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
		expect(f.loginRequests()).toBe(0);
		if (name === "Original") {
			await page.getByRole("button", { name: "Edit Original", exact: true }).click();
			await dialog.getByRole("button", { name: "Provider actions" }).click();
			await dialog.getByRole("button", { name: "Archive provider", exact: true }).click();
			await page
				.getByRole("dialog", { name: "Remove provider", exact: true })
				.getByRole("button", { name: "Remove provider", exact: true })
				.click();
		}
	}
	expect(f.providers[0]!.retired).toBe(true);
	expect(f.providers[1]!.id).not.toBe(f.providers[0]!.id);
});

test("Settings tabs save their own fields and preserve drafts across tab changes", async ({ page }) => {
	const f = await setup(page);
	await page.setViewportSize({ width: 390, height: 900 });
	await page.goto("/settings");
	const tabs = page.getByRole("tablist", { name: "Settings sections" });
	await expect(tabs.getByRole("tab")).toHaveText([
		"Model providers",
		"Agents",
		"Git",
		"CI providers",
		"Disk usage",
		"Docker containers",
		"Forge logs",
		"About",
	]);
	await expect(page.getByRole("link", { name: "Agents", exact: true })).toHaveCount(0);
	await tabs.getByRole("tab", { name: "Agents", exact: true }).click();
	await page.getByLabel("Planning instructions").fill("Check migrations.");
	await page.getByLabel("Implementation instructions").fill("Run tests.");
	const reviewInstructions = page.getByLabel("Review agent instructions");
	await expect(reviewInstructions).toHaveValue("");
	await reviewInstructions.fill("Identify blocking findings.");
	await tabs.getByRole("tab", { name: "Git", exact: true }).click();
	await expect(page.getByRole("region", { name: "GitHub", exact: true })).toBeVisible();
	await page.getByLabel("Git name").fill("Forge Developer");
	await page.getByLabel("Git email").fill("forge@example.com");
	await page.getByRole("button", { name: "Save settings" }).click();
	await expect(page.getByText("Settings saved.", { exact: true })).toBeVisible();
	expect(f.settings()).toMatchObject({
		gitName: "Forge Developer",
		planningInstructions: "",
		reviewInstructions: "",
	});
	await page.goBack();
	await expect(page.getByLabel("Planning instructions")).toHaveValue("Check migrations.");
	await expect(reviewInstructions).toHaveValue("Identify blocking findings.");
	await page.getByRole("button", { name: "Save settings" }).click();
	await expect(page.getByText("Settings saved.", { exact: true })).toBeVisible();
	await page.reload();
	await expect(reviewInstructions).toHaveValue("Identify blocking findings.");
	await page.getByRole("link", { name: "Costs", exact: true }).click();
	await expect(page).toHaveURL("/costs");
	await expect(page.getByRole("link", { name: "Costs", exact: true })).toHaveAttribute("aria-current", "page");
	await page.getByRole("button", { name: "Cost settings", exact: true }).click();
	const costSettings = page.getByRole("dialog", { name: "Cost settings", exact: true });
	await chooseDropdown(costSettings.getByRole("combobox", { name: "Local currency" }), "EUR");
	await costSettings.getByLabel("Monthly plan price").fill("45.5");
	await costSettings.getByRole("button", { name: "Save settings" }).click();
	await expect(costSettings.getByText("Settings saved.", { exact: true })).toBeVisible();
	await costSettings.getByRole("button", { name: "Close cost settings", exact: true }).click();
	await expect(costSettings).toBeHidden();
	expect(f.settings()).toMatchObject({
		localCurrency: "EUR",
		monthlyPlanLocal: 45.5,
		gitName: "Forge Developer",
		planningInstructions: "Check migrations.",
		implementationInstructions: "Run tests.",
		reviewInstructions: "Identify blocking findings.",
	});
	await page.getByRole("link", { name: "Settings", exact: true }).click();
	await tabs.getByRole("tab", { name: "Git", exact: true }).click();
	await page.reload();
	await expect(page).toHaveURL("/settings?view=git");
	await expect(page.getByLabel("Git email")).toHaveValue("forge@example.com");
	expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("CI providers validate and persist their selection", async ({ page }) => {
	const f = await setup(page);
	await page.route("**/api/accounts", (route) =>
		route.fulfill({
			json: {
				codex: { connection: "available", login: { state: "idle" } },
				github: { connection: "available", account: { name: "forge-owner" }, login: { state: "completed" } },
			},
		}),
	);
	await page.goto("/settings");
	await page.getByRole("tab", { name: "CI providers" }).click();
	const provider = page.getByRole("combobox", { name: "CI provider" });
	const repository = page.getByLabel("GitHub repository");
	const save = page.getByRole("button", { name: "Save settings" });
	const saved = page.getByText("Settings saved.", { exact: true });
	await expect(provider).toContainText("Local (act)");
	await expect(repository).toHaveCount(0);
	await chooseDropdown(provider, "github-actions");
	await expect(page.getByText("Forge is linked to GitHub as forge-owner.", { exact: false })).toBeVisible();
	await repository.fill("https://github.com/forge-owner/ci");
	await save.click();
	await expect(page.getByText("Enter a GitHub repository as owner/repository.")).toBeVisible();
	expect(f.settings().ciProvider).toEqual({ kind: "local-act" });
	await repository.fill("  forge-owner/ci  ");
	await save.click();
	await expect(saved).toBeVisible();
	expect(f.settings().ciProvider).toEqual({ kind: "github-actions", repository: "forge-owner/ci" });
	await page.reload();
	await expect(provider).toContainText("GitHub Actions");
	await expect(repository).toHaveValue("forge-owner/ci");
	await chooseDropdown(provider, "local-act");
	await expect(repository).toHaveCount(0);
	await save.click();
	await expect(saved).toBeVisible();
	await page.reload();
	await expect(provider).toContainText("Local (act)");
	await expect(repository).toHaveCount(0);
});

test("comparison catalog failure blocks saving until retry", async ({ page }) => {
	await setup(page);
	let attempts = 0;
	await page.route("**/api/model-providers/comparison-models", (route) => {
		attempts++;
		return attempts === 1
			? route.fulfill({ status: 503, json: {} })
			: route.fulfill({ json: { models: ["gpt-5.4"], defaultModel: "gpt-5.4" } });
	});
	await page.goto("/settings");
	await page.getByRole("button", { name: "Add provider" }).click();
	const dialog = page.getByRole("dialog", { name: "Model provider" });
	await chooseDropdown(dialog.getByRole("combobox", { name: "Provider type" }), "ollama");
	await expect(dialog.getByText("Comparison models unavailable.")).toBeVisible();
	await expect(dialog.getByRole("button", { name: "Save provider" })).toBeDisabled();
	await dialog.getByRole("button", { name: "Retry" }).click();
	await expect(dialog.getByRole("combobox", { name: "Comparison model (optional)" })).toBeEnabled();
	await expect(dialog.getByRole("button", { name: "Save provider" })).toBeEnabled();
});

for (const width of [1280, 390]) {
	test(`release provider locks preserves draft at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const f = await setup(page);
		f.providers.push({
			id: "123e4567-e89b-42d3-a456-426614174001",
			name: "Custom",
			kind: "ollama",
			endpoint: "http://ollama/v1",
			retired: false,
			maxConcurrentAgents: 1,
			maxHandoffs: defaultMaxHandoffs,
		});
		let requests = 0;
		let finishRequest!: () => void;
		const pendingRequest = new Promise<void>((resolve) => {
			finishRequest = resolve;
		});
		await page.route("**/api/model-providers/*/release-concurrency-locks", async (route) => {
			requests++;
			if (requests === 1) await pendingRequest;
			await route.fulfill(requests === 1 ? { status: 500, body: "failed" } : { status: 204 });
		});
		await page.goto("/settings");
		await page.getByRole("button", { name: "Edit Custom" }).click();
		const editor = page.getByRole("dialog", { name: "Model provider" });
		await editor.getByLabel("Name", { exact: true }).fill("Draft");
		const actions = editor.getByRole("button", { name: "Provider actions" });
		expect((await actions.boundingBox())!.y).toBeLessThan(
			(await editor.getByRole("button", { name: "Save provider" }).boundingBox())!.y,
		);
		await actions.click();
		const release = editor.getByRole("button", { name: "Release concurrency locks" });
		await release.click();
		const warning = page.getByRole("dialog", { name: "Release concurrency locks for Custom?" });
		await expect(
			warning.getByText(
				"Use this only to recover from stuck concurrency locks. Work that is still running will continue. Forge may start additional work and overload this provider.",
			),
		).toBeVisible();
		await expect(warning.getByRole("button", { name: "Cancel" })).toBeFocused();
		await warning.getByRole("button", { name: "Cancel" }).click();
		await expect(actions).toBeFocused();
		await actions.click();
		await release.click();
		await page.keyboard.press("Escape");
		await expect(actions).toBeFocused();
		expect(requests).toBe(0);
		await actions.click();
		await release.click();
		await warning.getByRole("button", { name: "Release concurrency locks" }).click();
		await expect(warning.getByRole("button", { name: "Releasing…" })).toBeDisabled();
		await expect(warning.getByRole("button", { name: "Cancel" })).toBeDisabled();
		await page.keyboard.press("Escape");
		await expect(warning).toBeVisible();
		expect(requests).toBe(1);
		finishRequest();
		await expect(warning.getByRole("alert")).toBeVisible();
		await warning.getByRole("button", { name: "Release concurrency locks" }).click();
		await expect(warning).toHaveCount(0);
		await expect(page.getByText("Concurrency locks released.")).toBeVisible();
		await expect(editor.getByLabel("Name", { exact: true })).toHaveValue("Draft");
		expect(requests).toBe(2);
	});
}

test("provider slider preserves an existing custom concurrency limit", async ({ page }) => {
	const f = await setup(page);
	f.providers.push({
		id: "123e4567-e89b-42d3-a456-426614174001",
		name: "Custom",
		kind: "ollama",
		endpoint: "http://ollama/v1",
		retired: false,
		maxConcurrentAgents: 7,
		maxHandoffs: defaultMaxHandoffs,
	});
	await page.goto("/settings");
	await page.getByRole("button", { name: "Edit Custom" }).click();
	const slider = page.getByRole("slider", { name: "Max concurrent agents" });
	await expect(slider).toHaveAttribute("aria-valuetext", "7");
	await slider.fill("6");
	await expect(slider).toHaveAttribute("aria-valuetext", "10");
	await slider.fill("5");
	await expect(slider).toHaveAttribute("aria-valuetext", "7");
});

test("provider slider sets max handoffs through numeric stops and Unlimited", async ({ page }) => {
	const f = await setup(page);
	f.providers.push({
		id: "123e4567-e89b-42d3-a456-426614174002",
		name: "Unlimited local",
		kind: "ollama",
		endpoint: "http://ollama/v1",
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: null,
	});
	await page.goto("/settings");
	await page.getByRole("button", { name: "Edit Unlimited local" }).click();
	const dialog = page.getByRole("dialog", { name: "Model provider", exact: true });
	const handoffs = dialog.getByRole("slider", { name: "Max handoffs" });
	await expect(handoffs).toHaveAttribute("aria-valuetext", "Unlimited");
	await expect(handoffs).toHaveAttribute("max", "6");
	await expect(
		dialog
			.locator("label.task-agent-concurrency")
			.filter({ hasText: "Max handoffs" })
			.locator(".task-agent-concurrency-stops > span"),
	).toHaveText(["1", "2", "3", "4", "5", "10", "Unlimited"]);
	await handoffs.press("ArrowLeft");
	await expect(handoffs).toHaveAttribute("aria-valuetext", "10");
	await handoffs.press("ArrowLeft");
	await expect(handoffs).toHaveAttribute("aria-valuetext", "5");
	await handoffs.fill("2");
	await expect(handoffs).toHaveAttribute("aria-valuetext", "3");
	await chooseDropdown(dialog.getByRole("combobox", { name: "Comparison model (optional)" }), "gpt-5.4");
	await dialog.getByRole("button", { name: "Save provider", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	expect(f.writes.at(-1)).toMatchObject({ maxHandoffs: defaultMaxHandoffs });
	await page.getByRole("button", { name: "Edit Unlimited local" }).click();
	await expect(dialog.getByRole("slider", { name: "Max handoffs" })).toHaveAttribute("aria-valuetext", "3");
	await dialog.getByRole("slider", { name: "Max handoffs" }).press("End");
	await expect(dialog.getByRole("slider", { name: "Max handoffs" })).toHaveAttribute("aria-valuetext", "Unlimited");
	await dialog.getByRole("button", { name: "Save provider", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	expect(f.writes.at(-1)).toMatchObject({ maxHandoffs: null });
	await page.getByRole("button", { name: "Edit Unlimited local" }).click();
	await expect(dialog.getByRole("slider", { name: "Max handoffs" })).toHaveAttribute("aria-valuetext", "Unlimited");
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(dialog).toHaveCount(0);
});

test("per-provider max handoffs edits stay on the edited provider of the same kind", async ({ page }) => {
	const f = await setup(page);
	f.providers.push(
		{
			id: "123e4567-e89b-42d3-a456-426614174001",
			name: "Alpha local",
			kind: "ollama",
			endpoint: "http://ollama/v1",
			retired: false,
			maxConcurrentAgents: 1,
			maxHandoffs: defaultMaxHandoffs,
		},
		{
			id: "123e4567-e89b-42d3-a456-426614174002",
			name: "Beta local",
			kind: "ollama",
			endpoint: "http://ollama/v2",
			retired: false,
			maxConcurrentAgents: 1,
			maxHandoffs: 5,
		},
	);
	await page.goto("/settings");
	const dialog = page.getByRole("dialog", { name: "Model provider", exact: true });
	const handoffs = dialog.getByRole("slider", { name: "Max handoffs" });
	await page.getByRole("button", { name: "Edit Alpha local", exact: true }).click();
	await expect(handoffs).toHaveAttribute("aria-valuetext", "3");
	await handoffs.press("End");
	await expect(handoffs).toHaveAttribute("aria-valuetext", "Unlimited");
	await dialog.getByRole("button", { name: "Save provider", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	expect(f.patches).toHaveLength(1);
	expect(f.patches[0]!.id).toBe(f.providers[0]!.id);
	expect(f.patches[0]!.input).toMatchObject({ maxHandoffs: null });
	expect(f.providers[0]!.maxHandoffs).toBeNull();
	await page.getByRole("button", { name: "Edit Alpha local", exact: true }).click();
	await expect(handoffs).toHaveAttribute("aria-valuetext", "Unlimited");
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	await page.getByRole("button", { name: "Edit Beta local", exact: true }).click();
	await expect(handoffs).toHaveAttribute("aria-valuetext", "5");
	await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
	await expect(dialog).toHaveCount(0);
	expect(f.patches).toHaveLength(1);
	expect(f.providers[1]!.maxHandoffs).toBe(5);
});

for (const width of [1280, 390]) {
	test(`provider flows, comparison pricing, retirement and modal navigation at ${width}px`, async ({ page }) => {
		await page.setViewportSize({ width, height: 900 });
		const f = await setup(page);
		await page.goto("/settings");
		await page.getByRole("button", { name: "Add provider", exact: true }).click();
		const dialog = page.getByRole("dialog", { name: "Model provider", exact: true });
		await dialog.getByLabel("Name", { exact: true }).fill("Account");
		await dialog.getByRole("button", { name: "Continue", exact: true }).click();
		await expect.poll(() => f.providers.length).toBe(1);
		expect(f.writes[0]).toEqual({
			name: "Account",
			kind: "openai",
			maxConcurrentAgents: 1,
			maxHandoffs: defaultMaxHandoffs,
		});
		await expect(dialog.getByText("ABCD-1234")).toBeVisible();
		await expect(dialog.getByRole("link")).toHaveAttribute("href", "https://auth.openai.com/codex/device");
		await dialog.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
		await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
		await expect(dialog).toHaveCount(0);
		await expect(page.getByRole("heading", { name: "Account", exact: true })).toBeVisible();
		await page.getByRole("button", { name: "Add provider", exact: true }).click();
		const type = dialog.getByRole("combobox", { name: "Provider type" });
		await type.click();
		const triggerBox = (await type.boundingBox())!;
		const listBox = (await dialog.getByRole("listbox", { name: "Provider type" }).boundingBox())!;
		expect(
			Math.min(
				Math.abs(listBox.y - (triggerBox.y + triggerBox.height)),
				Math.abs(triggerBox.y - (listBox.y + listBox.height)),
			),
		).toBeLessThanOrEqual(5);
		await expect(page.getByRole("option", { name: "OpenAI account", exact: true })).toHaveAttribute(
			"aria-disabled",
			"true",
		);
		await type.press("Escape");
		await expect(dialog).toBeVisible();
		await dialog.getByLabel("Name", { exact: true }).fill("Local");
		await dialog.getByLabel("Responses API base URL").fill("http://ollama/v1");
		await chooseDropdown(dialog.getByRole("combobox", { name: "Comparison model (optional)" }), "gpt-5.4");
		await dialog.getByLabel("Automatic compaction threshold (tokens)").fill("64000");
		await dialog.getByRole("button", { name: "Save provider", exact: true }).click();
		await expect(dialog).toHaveCount(0);
		expect(f.providers[1]).toMatchObject({
			name: "Local",
			endpoint: "http://ollama/v1",
			comparisonModel: "gpt-5.4",
			compactionThresholdTokens: 64000,
		});
		expect(f.writes[1]).toMatchObject({ compactionThresholdTokens: 64000, maxHandoffs: defaultMaxHandoffs });
		await page.getByRole("button", { name: "Edit Local", exact: true }).click();
		await expect(dialog.getByLabel("Automatic compaction threshold (tokens)")).toHaveValue("64000");
		await dialog.getByLabel("Automatic compaction threshold (tokens)").fill("");
		await dialog.getByLabel("Name", { exact: true }).fill("Renamed");
		const concurrency = dialog.getByRole("slider", { name: "Max concurrent agents" });
		await expect(concurrency).toHaveAttribute("aria-valuetext", "1");
		await concurrency.fill("2");
		await expect(concurrency).toHaveAttribute("aria-valuetext", "3");
		const handoffs = dialog.getByRole("slider", { name: "Max handoffs" });
		await expect(handoffs).toHaveAttribute("aria-valuetext", "3");
		await handoffs.fill("0");
		await expect(handoffs).toHaveAttribute("aria-valuetext", "1");
		await handoffs.fill("6");
		await expect(handoffs).toHaveAttribute("aria-valuetext", "Unlimited");
		await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
		await page.getByRole("button", { name: "Keep editing", exact: true }).click();
		await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Renamed");
		await dialog.getByRole("button", { name: "Save provider", exact: true }).click();
		await expect.poll(() => f.providers.at(1)?.maxConcurrentAgents).toBe(3);
		expect(f.writes.at(-1)).toMatchObject({ compactionThresholdTokens: null, maxHandoffs: null });
		await page.getByRole("button", { name: "Edit Renamed", exact: true }).click();
		await expect(page.getByRole("dialog", { name: "Model provider", exact: true })).toBeVisible();
		await expect(page.getByRole("slider", { name: "Max handoffs" })).toHaveAttribute("aria-valuetext", "Unlimited");
		await dialog.getByRole("button", { name: "Provider actions" }).click();
		const archive = dialog.getByRole("button", { name: "Archive provider", exact: true });
		const cancel = dialog.getByRole("button", { name: "Cancel", exact: true });
		const save = dialog.getByRole("button", { name: "Save provider", exact: true });
		const footer = dialog.locator(".ticket-dialog-actions");
		await expect(footer.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
		expect((await archive.boundingBox())!.y).toBeLessThan((await cancel.boundingBox())!.y);
		expect((await cancel.boundingBox())!.x).toBeLessThan((await save.boundingBox())!.x);
		await archive.click();
		await page
			.getByRole("dialog", { name: "Remove provider", exact: true })
			.getByRole("button", { name: "Remove provider", exact: true })
			.click();
		await expect(page.getByRole("heading", { name: "Renamed", exact: true })).toHaveCount(0);
		await page.goto(`/agents?provider=${f.providers[0]!.id}`);
		await expect(page).toHaveURL(`/settings?provider=${f.providers[0]!.id}`);
		await expect(dialog.getByLabel("Name", { exact: true })).toHaveValue("Account");
		await dialog.getByRole("button", { name: "Save provider", exact: true }).click();
		await expect(dialog).toHaveCount(0);
		await page.getByRole("button", { name: "Add provider", exact: true }).click();
		await page.goBack();
		await expect(dialog).toHaveCount(0);
		await page.goForward();
		await expect(dialog).toBeVisible();
		await dialog.press("Escape");
		await expect(dialog).toHaveCount(0);
		expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
	});
}

import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { defaultForgeSettings } from "@forge/contracts/settings";
import Router from "@koa/router";
import { expect, test, vi } from "vitest";

import manifest from "../../package.json" with { type: "json" };
import { AccessService } from "../../src/auth/access-service.ts";
import type { Actor } from "../../src/auth/types.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { HttpApplication } from "../../src/http/http-application.ts";
import { createAboutReader } from "../../src/settings/about-service.ts";
import { SettingsRouter } from "../../src/settings/settings-router.ts";
import { SettingsService } from "../../src/settings/settings-service.ts";
import { SettingsStore } from "../../src/settings/settings-store.ts";

test("Forge settings are owner-only, origin-protected and persist across startup", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-settings-http-"));
	const origin = "https://forge.test";
	const access = new AccessService({ owner: "owner", origin });
	const path = join(root, "forge.sqlite");
	const db = new SqliteDatabase(path);
	const reopened = new SqliteDatabase(path);
	const publish = vi.fn(async () => {});
	const options = {
		models: [
			{
				id: "model-a",
				name: "Model A",
				isDefault: true,
				supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
			},
		],
		skills: [],
	};
	const catalog = vi.fn(async () => options);
	const store = new SettingsStore(db);
	const service = new SettingsService(store, { publish }, access, catalog);
	const backend = {
		commitSha: "a".repeat(40),
		packageVersion: manifest.version,
		codexCliVersion: manifest.dependencies["@openai/codex"],
	};
	const inventory = [{ workerId: "worker-a", contextWindow: 32_000, concurrency: 1 }];
	const relayOrigin = "http://127.0.0.1:9123";
	let configuredRelay: string | undefined;
	const fetcher = vi.fn<typeof fetch>();
	const signal = new AbortController().signal;
	const server = createServer(
		new HttpApplication({ create: () => new Router<{ actor: Actor }>() }, access)
			.create([new SettingsRouter(service, () => createAboutReader(backend, configuredRelay, fetcher, signal)())])
			.callback(),
	);
	try {
		await db.initialize();
		await store.initialize();
		// Older stored records predate both the CI provider and review instructions.
		const { ciProvider: _ciProvider, reviewInstructions: _reviewInstructions, ...legacy } = defaultForgeSettings;
		await db.run("INSERT INTO forge_settings (id, payload) VALUES (1, ?)", [JSON.stringify(legacy)]);
		await service.initialize();
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("No listener");
		const request = (method = "GET", body?: unknown, username = "owner", requestOrigin = origin, suffix = "") =>
			fetch(`http://127.0.0.1:${address.port}/api/settings${suffix}`, {
				method,
				headers: { "x-webauth-user": username, origin: requestOrigin, "content-type": "application/json" },
				...(body === undefined ? {} : { body: JSON.stringify(body) }),
			});
		const settings = {
			localCurrency: "AUD",
			monthlyPlanLocal: 30,
			planningInstructions: "Review the design.\nInclude rollout steps.",
			implementationInstructions: "Run tests.",
			reviewInstructions: "Flag blocking findings.",
			gitName: "Forge Developer",
			gitEmail: "forge@example.com",
		};
		expect((await request("GET", undefined, "other")).status).toBe(403);
		expect((await request("GET", undefined, "other", origin, "/about")).status).toBe(403);
		const about = () => request("GET", undefined, "owner", origin, "/about");
		const unconfigured = await about();
		expect(unconfigured.status).toBe(200);
		expect(unconfigured.headers.get("cache-control")).toBe("no-store");
		expect(await unconfigured.json()).toEqual({
			backend,
			relay: { status: "unconfigured", build: null, clients: [] },
		});
		expect(fetcher).not.toHaveBeenCalled();
		configuredRelay = relayOrigin;
		fetcher.mockResolvedValueOnce(Response.json({ providers: inventory }));
		expect(await (await about()).json()).toEqual({
			backend,
			relay: {
				status: "connected",
				build: { commitSha: null, packageVersion: null },
				clients: [{ workerId: "worker-a", commitSha: null }],
			},
		});
		expect(fetcher).toHaveBeenCalledWith(`${relayOrigin}/providers`, {
			signal: expect.any(AbortSignal),
			redirect: "error",
		});
		const relayBuild = { commitSha: "B".repeat(40), packageVersion: "0.1.0" };
		fetcher.mockResolvedValueOnce(
			Response.json({
				relayBuild,
				providers: [
					{ ...inventory[0], clientCommit: "invalid" },
					{ workerId: "worker-b", contextWindow: null, concurrency: null, clientCommit: "C".repeat(40) },
				],
			}),
		);
		expect(await (await about()).json()).toEqual({
			backend,
			relay: {
				status: "connected",
				build: { ...relayBuild, commitSha: "b".repeat(40) },
				clients: [
					{ workerId: "worker-a", commitSha: null },
					{ workerId: "worker-b", commitSha: "c".repeat(40) },
				],
			},
		});
		fetcher
			.mockResolvedValueOnce(Response.json({ providers: [{ workerId: "missing-capabilities" }] }))
			.mockResolvedValueOnce(new Response(null, { status: 503 }))
			.mockRejectedValueOnce(new TypeError("socket unavailable"));
		for (let i = 0; i < 3; i++) {
			expect(await (await about()).json()).toEqual({
				backend,
				relay: { status: "unavailable", build: null, clients: [] },
			});
		}
		expect((await request("GET", undefined, "other", origin, "/model-options")).status).toBe(403);
		const models = await request("GET", undefined, "owner", origin, "/model-options");
		expect(models.status).toBe(200);
		expect(await models.json()).toEqual(options);
		expect((await request("PUT", settings, "owner", "https://other.test")).status).toBe(403);
		const initial = await request();
		expect(initial.status).toBe(200);
		expect(await initial.json()).toEqual(defaultForgeSettings);
		expect((await request("PUT", { ...settings, gitEmail: "" })).status).toBe(400);
		for (const change of [{ localCurrency: "XYZ" }, { monthlyPlanLocal: -1 }, { monthlyPlanLocal: null }])
			expect((await request("PUT", { ...settings, ...change })).status).toBe(400);
		expect((await request("PUT", { ...settings, reviewInstructions: "x".repeat(4001) })).status).toBe(400);
		expect((await request("PUT", { ...settings, reviewInstructions: null })).status).toBe(400);
		const legacySave = await request("PUT", {
			...settings,
			planningInstructions: "\u0001".repeat(4000),
			implementationInstructions: "\u0001".repeat(4000),
		});
		expect(legacySave.status).toBe(200);
		expect(await legacySave.json()).toMatchObject({ ciProvider: { kind: "local-act" } });
		expect((await request("PUT", { ...settings, defaultAgentModel: "missing" })).status).toBe(400);
		expect((await request("PUT", { ...settings, defaultAgentReasoningEffort: "low" })).status).toBe(400);
		for (const repository of [
			"https://github.com/owner/repo",
			"owner:secret@github.com/repo",
			"../repo",
			"owner/..",
			"owner/.",
			"owner/repo/extra",
			"owner/%2e%2e",
			"owner/re po",
			"owner/repo?query",
			"",
		]) {
			expect(
				(await request("PUT", { ...settings, ciProvider: { kind: "github-actions", repository } })).status,
			).toBe(400);
		}
		for (const ciProvider of [
			null,
			{ kind: "unknown" },
			{ kind: "github-actions" },
			{ kind: "local-act", repository: "owner/repo" },
			{ kind: "github-actions", repository: "owner/repo", token: "secret" },
		]) {
			expect((await request("PUT", { ...settings, ciProvider })).status).toBe(400);
		}
		const configured = {
			...settings,
			localCurrency: "EUR",
			monthlyPlanLocal: 45.5,
			ciProvider: { kind: "github-actions", repository: "forge-owner/ci.repo_1" },
		};
		expect((await request("PUT", configured, "other")).status).toBe(403);
		expect(await (await request()).json()).toMatchObject({ ciProvider: { kind: "local-act" } });
		const saved = await request("PUT", {
			...configured,
			ciProvider: { ...configured.ciProvider, repository: "  forge-owner/ci.repo_1  " },
		});
		expect(saved.status).toBe(200);
		expect(await saved.json()).toEqual(configured);
		expect(await (await request()).json()).toEqual(configured);
		await db.close();
		await reopened.initialize();
		const recovered = new SettingsService(new SettingsStore(reopened), { publish }, access);
		await recovered.initialize();
		expect(recovered.get({ username: "owner" })).toEqual(configured);
		expect(publish).toHaveBeenLastCalledWith({ name: settings.gitName, email: settings.gitEmail });
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
		await Promise.all([db.close(), reopened.close()]);
		await rm(root, { recursive: true, force: true });
	}
});

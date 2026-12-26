import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";

import type { ModelProvider } from "@forge/contracts/model-providers";
import Router from "@koa/router";
import { expect, test } from "vitest";

import { AgentError } from "../agents/errors.ts";
import { AccessService } from "../auth/access-service.ts";
import { HttpApplication } from "../http/http-application.ts";
import { ModelProviderRouter } from "./model-provider-router.ts";
import { ModelProviderService } from "./model-provider-service.ts";

test("release route validates access and provider before committing and waking", async () => {
	const access = new AccessService({ owner: "owner", origin: "https://forge.test" });
	const provider: ModelProvider = {
		id: "active",
		name: "Active",
		kind: "openai",
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: 3,
	};
	const events: string[] = [];
	let fail = false;
	const service = new ModelProviderService(
		{
			list: async () => [provider],
			get: async (id) =>
				id === "active" ? provider : id === "retired" ? { ...provider, id, retired: true } : undefined,
			save: async () => {},
		},
		access,
		randomUUID,
		async () => ({ models: [], skills: [] }),
		undefined,
		() => {
			events.push("wake");
		},
		undefined,
		undefined,
		async (id) => {
			if (fail) throw new Error("write failed");
			events.push(`commit:${id}`);
		},
	);
	const server = createServer(
		new HttpApplication({ create: () => new Router() }, access)
			.create([new ModelProviderRouter(service)])
			.callback(),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	const request = (id: string, user = "owner", origin = "https://forge.test") =>
		fetch(`http://127.0.0.1:${address.port}/api/model-providers/${id}/release-concurrency-locks`, {
			method: "POST",
			headers: { "x-webauth-user": user, origin },
		});
	try {
		expect((await request("active", "other")).status).toBe(403);
		expect((await request("active", "owner", "https://other.test")).status).toBe(403);
		expect((await request("missing")).status).toBe(404);
		expect((await request("retired")).status).toBe(409);
		fail = true;
		expect((await request("active")).status).toBe(500);
		expect(events).toEqual([]);
		fail = false;
		for (let i = 0; i < 2; i++) {
			const response = await request("active");
			expect(response.status).toBe(204);
			expect(await response.text()).toBe("");
		}
		expect(events).toEqual(["commit:active", "wake", "commit:active", "wake"]);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

test("provider HTTP routes require owner/origin, expose safe records and return explicit selection errors", async () => {
	const access = new AccessService({ owner: "owner", origin: "https://forge.test" });
	const values = new Map<string, ModelProvider>();
	let catalogAvailable = true;
	const service = new ModelProviderService(
		{
			list: async () => [...values.values()].filter((p) => !p.retired),
			get: async (id) => values.get(id),
			save: async (p) => {
				values.set(p.id, p);
			},
		},
		access,
		randomUUID,
		async (p) => {
			if (p.kind === "openai") return { models: [], skills: [] };
			if (!catalogAvailable) throw new AgentError("agent-unavailable");
			expect(p).toEqual({ kind: "ollama", endpoint: "http://ollama/v1" });
			return {
				models: [{ id: "qwen:local", name: "qwen:local", isDefault: false }],
				skills: [],
				supportsAutoReview: false,
			};
		},
		undefined,
		undefined,
		async (p) => {
			if (p.kind === "ollama") throw new Error("offline");
			return "healthy";
		},
	);
	const server = createServer(
		new HttpApplication({ create: () => new Router() }, access)
			.create([new ModelProviderRouter(service)])
			.callback(),
	);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	if (!address || typeof address === "string") throw new Error("Missing port");
	const request = (path = "", method = "GET", body?: unknown, user = "owner", origin = "https://forge.test") =>
		fetch(`http://127.0.0.1:${address.port}/api/model-providers${path}`, {
			method,
			headers: { "x-webauth-user": user, origin, "content-type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	try {
		expect((await request("", "GET", undefined, "other")).status).toBe(403);
		expect((await request("", "POST", {}, "owner", "https://other.test")).status).toBe(403);
		expect(await (await request()).json()).toEqual([]);
		expect((await request("/comparison-models", "GET", undefined, "other")).status).toBe(403);
		expect(await (await request("/comparison-models")).json()).toMatchObject({
			models: expect.arrayContaining(["gpt-5.4"]),
			defaultModel: "gpt-6.1-terra",
		});
		expect((await request("/health", "GET", undefined, "other")).status).toBe(403);
		expect((await request("/relay-metrics", "GET", undefined, "other")).status).toBe(403);
		const relayMetrics = await request("/relay-metrics");
		expect(relayMetrics.headers.get("cache-control")).toBe("no-store");
		expect(await relayMetrics.json()).toEqual([]);
		expect(await (await request("/health")).json()).toEqual([]);
		expect((await request("", "POST", { name: "Secret", kind: "openai", loginId: "private" })).status).toBe(400);
		expect(
			(
				await request("", "POST", {
					name: "Bad",
					kind: "ollama",
					endpoint: "http://relay/bad/openai/v1",
					contextWindow: 100,
				})
			).status,
		).toBe(400);
		await service.reconcileRelay(
			"http://relay",
			[{ workerId: "gpu", contextWindow: 32768, concurrency: 1 }],
			() => {},
		);
		const discovered = (await (await request()).json()) as ModelProvider[];
		expect(discovered[0]).toMatchObject({
			name: "gpu",
			contextWindow: 32768,
			supportedConcurrency: 1,
			maxHandoffs: 3,
		});
		expect((await request(`/${discovered[0]!.id}`, "PATCH", { contextWindow: 10 })).status).toBe(400);
		expect(
			await (await request(`/${discovered[0]!.id}`, "PATCH", { maxConcurrentAgents: 2 })).json(),
		).toMatchObject({ contextWindow: 32768, supportedConcurrency: 1 });
		await request(`/${discovered[0]!.id}`, "DELETE");
		const created = await request("", "POST", {
			name: " Local ",
			kind: "ollama",
			endpoint: "http://ollama/v1",
			comparisonModel: "gpt-5.4",
		});
		expect(created.status).toBe(201);
		const provider = (await created.json()) as ModelProvider;
		const second = (await (await request("", "POST", { name: "OpenAI", kind: "openai" })).json()) as ModelProvider;
		expect(second).toMatchObject({ maxHandoffs: 3 });
		const unlimited = (await (
			await request("", "POST", {
				name: "Unlimited",
				kind: "ollama",
				endpoint: "http://ollama/v1",
				maxHandoffs: null,
			})
		).json()) as ModelProvider;
		expect(unlimited).toMatchObject({ maxHandoffs: null });
		await request(`/${unlimited.id}`, "DELETE");
		const health = await request("/health");
		expect(health.headers.get("cache-control")).toBe("no-store");
		expect(await health.json()).toEqual([
			{ providerId: provider.id, status: "unhealthy" },
			{ providerId: second.id, status: "healthy" },
		]);
		expect(provider).toEqual({
			id: provider.id,
			name: "Local",
			kind: "ollama",
			endpoint: "http://ollama/v1",
			comparisonModel: "gpt-5.4",
			retired: false,
			maxConcurrentAgents: 1,
			maxHandoffs: 3,
		});
		for (const maxConcurrentAgents of [0, -1, 1.5, "2"])
			expect((await request(`/${provider.id}`, "PATCH", { maxConcurrentAgents })).status).toBe(400);
		for (const maxHandoffs of [0, 6, 1.5, "3", true])
			expect((await request(`/${provider.id}`, "PATCH", { maxHandoffs })).status).toBe(400);
		expect(await (await request(`/${provider.id}`, "PATCH", { maxHandoffs: 5 })).json()).toMatchObject({
			maxHandoffs: 5,
		});
		expect((await request(`/${provider.id}`, "PATCH", { kind: "openai" })).status).toBe(400);
		expect(
			await (await request(`/${provider.id}`, "PATCH", { name: "Renamed", maxConcurrentAgents: 4 })).json(),
		).toMatchObject({
			id: provider.id,
			name: "Renamed",
			maxConcurrentAgents: 4,
			maxHandoffs: 5,
		});
		expect(await (await request(`/${provider.id}`, "PATCH", { maxHandoffs: null })).json()).toMatchObject({
			maxHandoffs: null,
		});
		expect(await (await request(`/${provider.id}`, "PATCH", { name: "Unlimited" })).json()).toMatchObject({
			name: "Unlimited",
			maxHandoffs: null,
		});
		const catalogPath = `/${provider.id}/model-options`;
		const catalog = await request(catalogPath);
		expect(catalog.status).toBe(200);
		expect(await catalog.json()).toEqual({
			models: [{ id: "qwen:local", name: "qwen:local", isDefault: false }],
			skills: [],
			supportsAutoReview: false,
		});
		catalogAvailable = false;
		const unavailable = await request(catalogPath);
		expect(unavailable.status).toBe(503);
		expect(await unavailable.json()).toEqual({ error: "agent-unavailable" });
		expect((await request(`/${provider.id}`, "DELETE")).status).toBe(204);
		expect(await (await request("/health")).json()).toEqual([{ providerId: second.id, status: "healthy" }]);
		expect((await request("", "GET")).status).toBe(200);
		const ordered = async () => (await (await request()).json()).map((p: ModelProvider) => p.name);
		const bravo = (await (
			await request("", "POST", { name: "Bravo local", kind: "ollama", endpoint: "http://bravo/v1" })
		).json()) as ModelProvider;
		expect(bravo.kind).toBe("ollama");
		const alpha = (await (
			await request("", "POST", { name: "alpha local", kind: "ollama", endpoint: "http://alpha/v1" })
		).json()) as ModelProvider;
		expect(await (await request(`/${second.id}`, "PATCH", { name: "Zulu Cloud" })).json()).toMatchObject({
			name: "Zulu Cloud",
		});
		expect(await ordered()).toEqual(["Zulu Cloud", "alpha local", "Bravo local"]);
		const renamed = (await (
			await request(`/${alpha.id}`, "PATCH", { name: "zeta local" })
		).json()) as ModelProvider;
		expect(renamed).toMatchObject({ name: "zeta local" });
		expect(await ordered()).toEqual(["Zulu Cloud", "Bravo local", "zeta local"]);
		expect((await request(`/${renamed.id}`, "DELETE")).status).toBe(204);
		expect(await ordered()).toEqual(["Zulu Cloud", "Bravo local"]);
		expect((await request("", "GET", undefined, "other")).status).toBe(403);
		expect(await (await request(`/${provider.id}/model-options`)).json()).toEqual({ error: "provider-retired" });
		expect((await request(`/${randomUUID()}`, "PATCH", { name: "Missing" })).status).toBe(404);
	} finally {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	}
});

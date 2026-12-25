import { defaultMaxHandoffs, type ModelProvider } from "@forge/contracts/model-providers";
import { expect, test, vi } from "vitest";

import { readRelayMetrics } from "./ollama-relay-metrics.ts";

test("isolates workers, validates metadata and matches the configured relay exactly", async () => {
	const provider = (name: string, endpoint = `http://relay/${name}/openai/v1`): ModelProvider => ({
		id: name,
		name,
		endpoint,
		kind: "ollama",
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: defaultMaxHandoffs,
	});
	const fetcher = vi.fn(async (url: string | URL | Request, _init?: RequestInit) => {
		if (String(url).includes("/bad/")) throw new Error("offline");
		return Response.json({
			workerId: "mac",
			freshness: "fresh",
			receivedAt: "2026-01-01T00:00:00.000Z",
			macos: {
				chipName: "M4",
				deviceModel: "Mac",
				macosVersion: "15",
				ollamaVersion: "1",
				batteryPercent: 0,
				powerWatts: 0,
				powerSource: "ac",
				serial: "secret",
			},
			gpuDataSource: "nvtop",
			gpus: [
				{ utilization: 0, memoryUsed: 0 },
				{ memoryUsed: 1, memoryTotal: 0 },
				{ memoryUsed: 2, memoryTotal: 1 },
				{ memoryUsed: -1, memoryTotal: 8 },
				{ memoryUsed: 0.5, memoryTotal: 8 },
				{ memoryUsed: 0, memoryTotal: Number.MAX_SAFE_INTEGER + 1 },
				{ memoryUsed: "0", memoryTotal: 8 },
				{ memoryUsed: 0, memoryTotal: 8 },
				{ memoryUsed: 3, memoryTotal: 16 },
			],
			hostMemory: { total: 8, free: 3 },
		});
	});
	const rows = await readRelayMetrics(
		"http://relay",
		[provider("mac"), provider("bad"), provider("other", "http://else/other/openai/v1")],
		fetcher,
	);
	expect(rows).toEqual([
		{
			providerId: "mac",
			freshness: "fresh",
			receivedAt: "2026-01-01T00:00:00.000Z",
			gpuDataSource: "nvtop",
			gpuMemory: { used: 0, total: 8 },
			macos: {
				chipName: "M4",
				deviceModel: "Mac",
				macosVersion: "15",
				ollamaVersion: "1",
				batteryPercent: 0,
				powerWatts: 0,
				powerSource: "ac",
				gpuUtilization: 0,
				memory: { total: 8, free: 3 },
			},
		},
		{ providerId: "bad", freshness: "unavailable", receivedAt: null },
	]);
	expect(fetcher).toHaveBeenCalledTimes(2);
	expect(fetcher.mock.calls[0]?.[1]).toMatchObject({ redirect: "error" });
});

test("selects the first reported utilization in device order, preserving 0 and skipping missing values", async () => {
	const provider: ModelProvider = {
		id: "mac",
		name: "mac",
		endpoint: "http://relay/mac/openai/v1",
		kind: "ollama",
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: defaultMaxHandoffs,
	};
	const receivedAt = "2026-01-01T00:00:00.000Z";
	const macos = {
		chipName: "M4",
		deviceModel: "Mac",
		macosVersion: "15",
		ollamaVersion: "1",
		batteryPercent: 0,
		powerWatts: 0,
		powerSource: "ac",
	};
	const read = async (fields: Record<string, unknown>) => {
		const rows = await readRelayMetrics("http://relay", [provider], async () =>
			Response.json({ workerId: provider.name, freshness: "fresh", receivedAt, ...fields }),
		);
		return rows[0];
	};

	const partial = await read({
		gpuDataSource: "nvtop",
		macos,
		gpus: [
			{ memoryUsed: 4, memoryTotal: 8 },
			{ utilization: 0, memoryUsed: 2, memoryTotal: 8 },
			{ utilization: 55, memoryUsed: 1, memoryTotal: 8 },
		],
		hostMemory: { total: 8, free: 3 },
	});
	expect(partial).toStrictEqual({
		providerId: provider.id,
		freshness: "fresh",
		receivedAt,
		gpuDataSource: "nvtop",
		gpuMemory: { used: 4, total: 8 },
		macos: { ...macos, gpuUtilization: 0, memory: { total: 8, free: 3 } },
	});

	const nullUtilization = await read({
		macos,
		gpus: [{ utilization: null, memoryUsed: 1, memoryTotal: 8 }],
		hostMemory: { total: 8, free: 3 },
	});
	expect(nullUtilization).toStrictEqual({
		providerId: provider.id,
		freshness: "fresh",
		receivedAt,
		gpuMemory: { used: 1, total: 8 },
		macos: { ...macos, gpuUtilization: null, memory: { total: 8, free: 3 } },
	});

	const emptyGpus = await read({ macos, gpus: [] });
	expect(emptyGpus).toStrictEqual({
		providerId: provider.id,
		freshness: "fresh",
		receivedAt,
		macos: { ...macos, gpuUtilization: null, memory: null },
	});

	expect(await read({ macos, gpus: [{ utilization: 150, memoryUsed: 0, memoryTotal: 8 }] })).toStrictEqual({
		providerId: provider.id,
		freshness: "unavailable",
		receivedAt: null,
	});
	expect(await read({ macos, gpus: [{ utilization: "0", memoryUsed: 0, memoryTotal: 8 }] })).toStrictEqual({
		providerId: provider.id,
		freshness: "unavailable",
		receivedAt: null,
	});
});

test.each([
	{
		fields: { freshness: "fresh", gpus: [{ memoryUsed: null, memoryTotal: 8 }] },
		expected: {},
	},
	{
		fields: { freshness: "stale", gpuDataSource: "nvidia-smi", gpus: [{ memoryUsed: 8, memoryTotal: 8 }] },
		expected: { gpuDataSource: "nvidia-smi", gpuMemory: { used: 8, total: 8 } },
	},
	{
		fields: { freshness: "stale", gpuDataSource: "future-collector", gpus: [{ memoryUsed: 1, memoryTotal: 8 }] },
		expected: { gpuMemory: { used: 1, total: 8 } },
	},
])("preserves valid $fields.freshness telemetry when reading $fields.gpuDataSource", async ({ fields, expected }) => {
	const provider: ModelProvider = {
		id: "worker",
		name: "worker",
		endpoint: "http://relay/worker/openai/v1",
		kind: "ollama",
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: defaultMaxHandoffs,
	};
	const receivedAt = "2026-01-01T00:00:00.000Z";
	const rows = await readRelayMetrics("http://relay", [provider], async () =>
		Response.json({ workerId: provider.name, receivedAt, ...fields }),
	);
	expect(rows).toStrictEqual([{ providerId: provider.id, freshness: fields.freshness, receivedAt, ...expected }]);
});

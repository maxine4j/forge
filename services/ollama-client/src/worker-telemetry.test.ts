import { expect, test } from "vitest";

import { workerConfig } from "./config.ts";
import { createMacosCollector, parseBattery, parseHardware, parsePower } from "./macos-telemetry.ts";
import { OllamaClient } from "./ollama-client.ts";
import {
	collectTelemetry,
	createResourceCollector,
	loadedModelMemory,
	parseNvidiaMetrics,
} from "./worker-telemetry.ts";

test("reads the running Ollama version from loopback and handles invalid responses", async () => {
	const requests: { url: string; init?: RequestInit }[] = [];
	let response = new Response(JSON.stringify({ version: "0.5.0" }));
	const request: typeof fetch = async (input, init) => {
		requests.push({ url: String(input), init });
		return response;
	};
	const client = new OllamaClient("http://127.0.0.1:11434", request);
	const signal = new AbortController().signal;
	expect(await client.version(signal)).toBe("0.5.0");
	expect(requests[0]).toEqual({
		url: "http://127.0.0.1:11434/api/version",
		init: { redirect: "error", signal },
	});
	response = new Response(JSON.stringify({ version: 123 }));
	expect(await client.version(signal)).toBeNull();
	response = new Response("unavailable", { status: 503 });
	expect(await client.version(signal)).toBeNull();
});

test("parses macOS identity, power source and fractional power readings", () => {
	expect(
		parseHardware(JSON.stringify({ SPHardwareDataType: [{ chip_type: "Apple M4", machine_name: "MacBook Pro" }] })),
	).toEqual({ chipName: "Apple M4", deviceModel: "MacBook Pro" });
	expect(
		parseHardware(JSON.stringify({ SPHardwareDataType: [{ cpu_type: "Intel Core", machine_model: "MacPro7,1" }] })),
	).toEqual({ chipName: "Intel Core", deviceModel: "MacPro7,1" });
	expect(parseHardware("invalid")).toEqual({ chipName: null, deviceModel: null });
	expect(parseBattery("Now drawing from 'Battery Power'\n -InternalBattery-0 0%; discharging")).toEqual({
		batteryPercent: 0,
		powerSource: "battery",
	});
	expect(parseBattery("Now drawing from 'AC Power'")).toEqual({ batteryPercent: null, powerSource: "ac" });
	expect(parsePower("GPU HW active residency: 12.5%\nCombined Power (CPU + GPU + ANE): 1500 mW")).toEqual({
		utilization: 12.5,
		powerWatts: 1.5,
	});
	expect(parsePower("permission denied")).toEqual({ utilization: null, powerWatts: null });
});

test("caches successful identity probes and isolates unavailable power", async () => {
	const calls: string[] = [];
	const collector = createMacosCollector(
		async (command) => {
			calls.push(command);
			if (command.endsWith("system_profiler"))
				return JSON.stringify({
					SPHardwareDataType: [
						{ chip_type: "Apple M4", machine_name: "MacBook Pro", serial_number: "secret" },
					],
				});
			if (command.endsWith("sw_vers")) return "15.2\n";
			if (command.endsWith("pmset")) return "Now drawing from 'AC Power'\n -InternalBattery-0 42.5%; charging";
			throw new Error("permission denied");
		},
		async () => "0.5.0",
		true,
		() => 0,
	);
	const signal = new AbortController().signal;
	const first = await collector(signal);
	expect(first).toEqual({
		macos: {
			chipName: "Apple M4",
			deviceModel: "MacBook Pro",
			macosVersion: "15.2",
			ollamaVersion: "0.5.0",
			batteryPercent: 42.5,
			powerSource: "ac",
			powerWatts: null,
		},
		gpus: [],
	});
	await collector(signal);
	expect(calls.filter((command) => command.endsWith("system_profiler"))).toHaveLength(1);
	expect(calls.filter((command) => command.endsWith("sw_vers"))).toHaveLength(1);
	expect(calls.filter((command) => command.endsWith("sudo"))).toHaveLength(1);
});

test("does not invoke the power probe when disabled", async () => {
	const commands: string[] = [];
	const collector = createMacosCollector(
		async (command) => {
			commands.push(command);
			if (command.endsWith("pmset"))
				return "Now drawing from 'Battery Power'\n -InternalBattery-0 75%; discharging";
			return "";
		},
		async () => null,
		false,
		() => 0,
	);
	const result = await collector(new AbortController().signal);
	expect(commands).not.toContain("/usr/bin/sudo");
	expect(result.macos).toMatchObject({ batteryPercent: 75, powerSource: "battery", powerWatts: null });
	expect(result.gpus).toEqual([]);
});

test("keeps independent macOS readings when probes fail and retries identity", async () => {
	let hardwareCalls = 0;
	const collector = createMacosCollector(
		async (command) => {
			if (command.endsWith("system_profiler")) {
				hardwareCalls++;
				return hardwareCalls === 1
					? "malformed"
					: JSON.stringify({ SPHardwareDataType: [{ cpu_type: "Intel", machine_model: "MacPro7,1" }] });
			}
			if (command.endsWith("sw_vers")) throw new Error("timed out");
			if (command.endsWith("pmset")) return "Now drawing from 'AC Power'";
			return "GPU HW active residency: 0%\nCombined Power (CPU + GPU + ANE): 0 mW";
		},
		async () => {
			throw new Error("unavailable");
		},
		true,
		() => 0,
	);
	const signal = new AbortController().signal;
	const first = await collector(signal);
	expect(first.macos).toMatchObject({
		chipName: null,
		macosVersion: null,
		ollamaVersion: null,
		batteryPercent: null,
		powerSource: "ac",
		powerWatts: 0,
	});
	expect(first.gpus).toEqual([{ utilization: 0, memoryUsed: null, memoryTotal: null }]);
	expect((await collector(signal)).macos).toMatchObject({ chipName: "Intel", deviceModel: "MacPro7,1" });
});

test("passes cancellation to every macOS probe", async () => {
	const controller = new AbortController();
	const signals: AbortSignal[] = [];
	const waitForAbort = (signal: AbortSignal): Promise<string> => {
		signals.push(signal);
		return new Promise((_, reject) =>
			signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }),
		);
	};
	const collector = createMacosCollector(
		(_command, _args, signal) => waitForAbort(signal),
		waitForAbort,
		true,
		() => 0,
	);
	const result = collector(controller.signal);
	controller.abort();
	expect((await result).macos).toMatchObject({ chipName: null, powerWatts: null, ollamaVersion: null });
	expect(signals).toHaveLength(5);
	expect(signals.every((signal) => signal.aborted)).toBe(true);
});

const env = { OLLAMA_RELAY_TOKEN: "x".repeat(32), OLLAMA_CONTEXT_LENGTH: "42" };
const options = ["--worker-id", "gpu-1", "--relay-base-url", "https://relay.example:8443/"];

test("derives an authenticated pairing target from the required CLI flags", () => {
	const config = workerConfig(env, options);
	expect(config.url.href).toBe("wss://relay.example:8443/pair");
	expect(config.workerId).toBe("gpu-1");
	expect(config.context).toBe("164000");
	expect(config.parallel).toBe("1");
	expect(workerConfig(env, [...options, "--context-window", "32000"]).context).toBe("32000");
	expect(workerConfig(env, [...options, "--num-parallel", "4"]).parallel).toBe("4");
	expect(() => workerConfig({}, options)).toThrow("OLLAMA_RELAY_TOKEN");
	for (const id of ["-gpu", "GPU", "gpu_", "gpu\n", "x".repeat(64)])
		expect(() => workerConfig(env, ["--worker-id", id, ...options.slice(2)])).toThrow("--worker-id");
	for (const url of [
		"http://relay.example",
		"https://@relay.example",
		"https://relay.example/pair",
		"https://relay.example?",
	])
		expect(() => workerConfig(env, [...options.slice(0, 3), url])).toThrow("--relay-base-url");
	expect(() => workerConfig(env, [...options, "--max-memory", "8"])).toThrow();
	for (const parallel of ["0", "-2", "1.5", "01", ""])
		expect(() => workerConfig(env, [...options, "--num-parallel", parallel])).toThrow("--num-parallel");
});

test("aggregates model memory and tolerates incomplete device probes", async () => {
	expect(
		loadedModelMemory({
			models: [
				{ size: 1000, size_vram: 700 },
				{ size: 200, size_vram: 0 },
			],
		}),
	).toEqual({
		count: 2,
		size: 1200,
		sizeVram: 700,
	});
	expect(loadedModelMemory({ models: [{ size: 1000 }] })).toBeNull();
	expect(parseNvidiaMetrics("67, 5, 10\nN/A, N/A, 20\nN/A, N/A, N/A")).toEqual([
		{ utilization: 67, memoryUsed: 5 * 1024 ** 2, memoryTotal: 10 * 1024 ** 2 },
		{ utilization: null, memoryUsed: null, memoryTotal: 20 * 1024 ** 2 },
	]);
	const unavailable = async () => {
		throw new Error("Unavailable");
	};
	expect(
		await collectTelemetry(
			32000,
			{
				hasLocalModel: async () => true,
				loadedModels: unavailable,
				resources: createResourceCollector(
					{ hostMemory: () => ({ total: 1024, free: 512 }), nvidia: unavailable },
					new AbortController().signal,
					() => 0,
				),
			},
			new AbortController().signal,
		),
	).toEqual({
		type: "telemetry",
		ready: true,
		contextWindow: 32000,
		concurrency: 1,
		hostMemory: { total: 1024, free: 512 },
		loadedModels: null,
		gpus: [],
		gpuDataSource: "unavailable",
	});
	const configured = workerConfig(env, [...options, "--context-window", "48000"]);
	const telemetry = await collectTelemetry(
		Number(configured.context),
		{
			hasLocalModel: async () => true,
			loadedModels: async () => null,
			resources: async () => ({ hostMemory: null, gpus: [], gpuDataSource: "unavailable" }),
		},
		new AbortController().signal,
		3,
	);
	expect(telemetry).toMatchObject({ contextWindow: 48000, concurrency: 3 });
});

test("prefers partial nvtop device rows and falls back to cached powermetrics while preserving host memory", async () => {
	let now = 0;
	let powerCalls = 0;
	const nvtop = [
		{ utilization: null, memoryUsed: 2147483648, memoryTotal: 8589934592 },
		{ utilization: 0, memoryUsed: 0, memoryTotal: 1024 },
	];
	let current: typeof nvtop | undefined = nvtop;
	const collector = createResourceCollector(
		{
			hostMemory: () => ({ total: 4096, free: 2048 }),
			nvtop: () => current,
			macos: createMacosCollector(
				async (command) => {
					if (!command.endsWith("sudo")) return "";
					powerCalls++;
					return now < 5000 ? "GPU HW active residency: 0%\nCombined Power (CPU + GPU + ANE): 1500 mW" : "";
				},
				async () => null,
				true,
				() => now,
			),
		},
		new AbortController().signal,
		() => now,
	);
	expect(await collector()).toMatchObject({
		gpuDataSource: "nvtop",
		gpus: nvtop,
		macos: { powerWatts: 1.5 },
		hostMemory: { total: 4096, free: 2048 },
	});
	current = undefined;
	now = 4999;
	const results = await Promise.all([collector(), collector()]);
	expect(results[0]).toEqual(results[1]);
	expect(results[0]).toMatchObject({
		gpuDataSource: "powermetrics",
		gpus: [{ utilization: 0, memoryUsed: null, memoryTotal: null }],
	});
	expect(powerCalls).toBe(1);
	now++;
	expect(await collector()).toMatchObject({ gpuDataSource: "unavailable", gpus: [], macos: { powerWatts: null } });
	expect(powerCalls).toBe(2);
});

test("passes partial nvtop device order, nulls, zeros and bytes through collectTelemetry", async () => {
	const commit = "c".repeat(40);
	const gpus = [
		{ utilization: null, memoryUsed: 2147483648, memoryTotal: 8589934592 },
		{ utilization: 0, memoryUsed: 0, memoryTotal: 1024 },
	];
	expect(
		await collectTelemetry(
			8000,
			{
				hasLocalModel: async () => false,
				loadedModels: async () => null,
				resources: createResourceCollector(
					{ hostMemory: () => null, nvtop: () => gpus },
					new AbortController().signal,
					() => 0,
				),
			},
			new AbortController().signal,
			1,
			commit,
		),
	).toEqual({
		type: "telemetry",
		ready: false,
		contextWindow: 8000,
		concurrency: 1,
		clientCommit: commit,
		hostMemory: null,
		gpus,
		gpuDataSource: "nvtop",
		loadedModels: null,
	});
});

test("throttles concurrent nvidia-smi probes and reports their provenance", async () => {
	let now = 0;
	let calls = 0;
	const gpus = parseNvidiaMetrics("0, 0, 10");
	const collector = createResourceCollector(
		{
			hostMemory: () => null,
			nvidia: async () => {
				calls++;
				return gpus;
			},
		},
		new AbortController().signal,
		() => now,
	);
	expect(await Promise.all([collector(), collector()])).toEqual([
		{ gpus, gpuDataSource: "nvidia-smi", hostMemory: null },
		{ gpus, gpuDataSource: "nvidia-smi", hostMemory: null },
	]);
	now = 4999;
	await collector();
	expect(calls).toBe(1);
	now++;
	await collector();
	expect(calls).toBe(2);
});

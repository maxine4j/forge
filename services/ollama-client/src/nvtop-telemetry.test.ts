import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";

import type { TelemetryFrame } from "@forge/backend-infrastructure/ollama/telemetry";
import { expect, test, vi } from "vitest";

import { createNvtopParser, startNvtopCollector } from "./nvtop-telemetry.ts";

const legacy = `[
  {
    "device_name": "Apple M4",
    "gpu_util": "0%",
    "mem_used": "0",
    "mem_total": "4096",
    "processes": [
      {"pid": "37", "cmdline": "ignored \\"[🙂]\\""}
    ]
  }
]
`;
const sequence = (devices: unknown[], version = 1) =>
	`\x1e${JSON.stringify({ nvtop_snapshot_format_version: version, devices })}\n`;
const idle = [{ utilization: 0, memoryUsed: 0, memoryTotal: 4096 }];
const partialLegacy = `[
  {
    "device_name": "Apple M4",
    "gpu_util": null,
    "mem_used": "2147483648",
    "mem_total": "8589934592",
    "processes": []
  },
  {
    "device_name": "Apple M4",
    "gpu_util": "0%",
    "mem_used": "0",
    "mem_total": "4096",
    "processes": []
  }
]
`;
const partialGpus = [
	{ utilization: null, memoryUsed: 2147483648, memoryTotal: 8589934592 },
	{ utilization: 0, memoryUsed: 0, memoryTotal: 4096 },
];

test("parses fragmented multiline legacy records and multiple records per chunk", () => {
	const onSample = vi.fn();
	const parse = createNvtopParser(onSample);
	const bytes = Buffer.from(legacy);
	for (const byte of bytes.subarray(0, -3)) parse(Uint8Array.of(byte));
	expect(onSample).not.toHaveBeenCalled();
	parse(Buffer.concat([bytes.subarray(-3), Buffer.from(legacy)]));
	expect(onSample.mock.calls).toEqual([[idle], [idle]]);
});

test("parses fragmented versioned records with only allowlisted GPU measurements", () => {
	const onSample = vi.fn();
	const parse = createNvtopParser(onSample);
	const first = sequence([
		{ gpu_util: 0, mem_used: 0, mem_total: 4096, temp: 1, processes: [{ cmdline: "ignored" }] },
		{ gpu_util: 50, mem_total: 512 },
		{ mem_used: 5, mem_total: 10 },
	]);
	parse(Buffer.from(first.slice(0, 16)));
	parse(Buffer.from(first.slice(16) + sequence([{ gpu_util: 100 }]) + "\x1e"));
	expect(onSample.mock.calls).toEqual([
		[
			[
				...idle,
				{ utilization: 50, memoryUsed: null, memoryTotal: 512 },
				{ utilization: null, memoryUsed: 5, memoryTotal: 10 },
			],
		],
		[[{ utilization: 100, memoryUsed: null, memoryTotal: null }]],
	]);
});

test("rejects wrong units, invalid ranges and unsupported versions while retaining valid partial fields", () => {
	const onSample = vi.fn();
	const parse = createNvtopParser(onSample);
	parse(
		Buffer.from(`[{"gpu_util":"101%","mem_used":"4 MiB","mem_total":"20"}]
[{"gpu_util":17,"mem_used":0,"mem_total":42}]
[{"gpu_util":"37%","mem_used":"-1","mem_total":"9007199254740992"}]\n`),
	);
	parse(
		Buffer.from(
			[
				sequence([{ gpu_util: 10 }], 2),
				sequence([{ gpu_util: "10%", mem_used: -1, mem_total: 1 }]),
				sequence([{ gpu_util: 101, mem_used: 2, mem_total: 1 }]),
				sequence([{ gpu_util: -1, mem_used: 0, mem_total: 128 }]),
				sequence([{ gpu_util: 1.5, mem_used: 0.5, mem_total: 1 }]),
			].join(""),
		),
	);
	expect(onSample.mock.calls).toEqual([
		[[{ utilization: 37, memoryUsed: null, memoryTotal: null }]],
		[[{ utilization: null, memoryUsed: 0, memoryTotal: 128 }]],
	]);
});

test("bounds records and GPU rows and resynchronizes after malformed and oversized frames", () => {
	const onSample = vi.fn();
	const parse = createNvtopParser(onSample);
	const oversized = "a".repeat(1024 ** 2);
	const boundary = '[{"gpu_util":"0%","ignored":""}]';
	const exactRecord = boundary.replace('""', `"${oversized.slice(boundary.length)}"`);
	parse(Buffer.from(`${exactRecord}\n[{"bad":"unterminated\n${legacy}[{"ignored":"${oversized}"}]\n${legacy}`));
	parse(Buffer.from(`\x1e{"invalid":\n${sequence([{ gpu_util: 1 }], 2)}`));
	parse(Buffer.from(sequence([{ gpu_util: 42, ignored: oversized }])));
	parse(Buffer.from(sequence(Array.from({ length: 64 }, (_, gpu_util) => ({ gpu_util })))));
	expect(onSample.mock.calls).toEqual([
		[[{ utilization: 0, memoryUsed: null, memoryTotal: null }]],
		[idle],
		[idle],
		[Array.from({ length: 32 }, (_, utilization) => ({ utilization, memoryUsed: null, memoryTotal: null }))],
	]);
});

class NvtopProcess extends EventEmitter {
	readonly stdout = new PassThrough();
	readonly kill = vi.fn(() => true);
}

const fakeClock = () => {
	let now = 0;
	let wake: (() => void) | undefined;
	let due: number;
	return {
		now: () => now,
		sleep: (ms: number, signal?: AbortSignal): Promise<void> =>
			new Promise((resolve, reject) => {
				due = now + ms;
				const cancel = () => reject(signal?.reason);
				signal?.addEventListener("abort", cancel, { once: true });
				wake = () => {
					signal?.removeEventListener("abort", cancel);
					resolve();
				};
			}),
		advance: async (ms: number) => {
			now += ms;
			if (now >= due) {
				wake?.();
				await Promise.resolve();
			}
		},
	};
};

test("a usable reading renews the deadline while unusable output cannot keep nvtop alive", async () => {
	const child = new NvtopProcess();
	const clock = fakeClock();
	const collector = startNvtopCollector(() => child, clock.now, clock.sleep);
	await clock.advance(4_000);
	child.stdout.write(legacy);
	expect(collector.snapshot()).toEqual(idle);
	await clock.advance(1_000);
	child.stdout.write('[{"mem_used":"1"}]\n');
	await clock.advance(3_999);
	expect(collector.snapshot()).toEqual(idle);
	await clock.advance(1);
	expect(collector.snapshot()).toBeUndefined();
	expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
	child.stdout.write(legacy);
	expect(collector.snapshot()).toBeUndefined();
	const reaped = vi.fn();
	void collector.stop().then(reaped);
	await Promise.resolve();
	expect(reaped).not.toHaveBeenCalled();
	child.emit("exit");
	child.emit("close");
	await collector.stop();
	expect(reaped).toHaveBeenCalledOnce();
});

test.each(["timeout", "exit", "error", "stdout error"])("clears the collector permanently on %s", async (cause) => {
	const child = new NvtopProcess();
	const clock = fakeClock();
	const collector = startNvtopCollector(() => child, clock.now, clock.sleep);
	if (cause === "timeout") {
		child.stdout.write("no usable readings");
		await clock.advance(5_000);
	} else if (cause === "exit") {
		child.stdout.write(legacy);
		expect(collector.snapshot()).toEqual(idle);
		child.emit("exit", 1);
	} else if (cause === "error") {
		child.emit("error", Object.assign(new Error("nvtop missing"), { code: "ENOENT" }));
	} else {
		child.stdout.emit("error", new Error("unreadable pipe"));
	}
	child.stdout.write(legacy);
	expect(collector.snapshot()).toBeUndefined();
	child.emit("close");
	await collector.stop();
	expect(child.kill).toHaveBeenCalledTimes(cause === "exit" ? 0 : 1);
});

test("startWorker shares one nvtop subprocess across pairings and reaps it on shutdown", async () => {
	const sockets: RelaySocket[] = [];
	const children: ReturnType<typeof spawn>[] = [];
	const reports: TelemetryFrame[] = [];
	let nvtopOutput: Promise<unknown> | undefined;
	class RelaySocket extends EventEmitter {
		constructor() {
			super();
			sockets.push(this);
		}
		send(message: string, done: () => void) {
			reports.push(JSON.parse(message) as TelemetryFrame);
			done();
		}
		terminate() {
			this.emit("close");
		}
	}
	const launch = vi.fn((command: string, _args: string[], options: Parameters<typeof spawn>[2]) => {
		const script = command === "nvtop" ? `process.stdout.write(${JSON.stringify(partialLegacy)});` : "";
		const child = spawn(process.execPath, ["-e", `${script} setInterval(() => {}, 1000)`], options);
		if (command === "nvtop") nvtopOutput = once(child.stdout!, "data");
		children.push(child);
		return child;
	});
	vi.doMock("node:child_process", () => ({
		spawn: launch,
		execFile: (_command: string, _args: string[], _options: unknown, done: (error: null, result: object) => void) =>
			done(null, { stdout: "" }),
	}));
	vi.doMock("node:net", () => ({
		connect: () => {
			const socket = new EventEmitter();
			queueMicrotask(() => socket.emit("error", { code: "ECONNREFUSED" }));
			return socket;
		},
	}));
	vi.doMock("ws", () => ({ WebSocket: RelaySocket }));
	vi.doMock("./config.ts", () => ({
		workerConfig: () => ({
			url: new URL("wss://localhost/pair"),
			token: "test-only",
			workerId: "gpu-1",
			context: "4096",
			parallel: "1",
			ollamaAddress: "127.0.0.1:11434",
		}),
	}));
	const platform = process.platform;
	Object.defineProperty(process, "platform", { value: "darwin" });
	vi.stubEnv("OLLAMA_RELAY_TOKEN", "test-only");
	vi.stubEnv("OLLAMA_RELAY_URL", "https://localhost");
	vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ models: [{ name: "local" }] })));
	const lifetime = new AbortController();
	let worker: Promise<void> | undefined;
	try {
		const { startWorker } = await import("./worker-start.ts");
		worker = startWorker(lifetime.signal);
		await vi.waitFor(() => expect(sockets).toHaveLength(1));
		const nvtop = children[1]!;
		const reaped = vi.fn();
		nvtop.once("close", reaped);
		await nvtopOutput;
		sockets[0]!.emit("open");
		await vi.waitFor(() => expect(reports).toHaveLength(1));
		sockets[0]!.terminate();
		await vi.waitFor(() => expect(sockets).toHaveLength(2));
		sockets[1]!.emit("open");
		await vi.waitFor(() => expect(reports).toHaveLength(2));
		expect(reports.map(({ gpuDataSource, gpus }) => ({ gpuDataSource, gpus }))).toEqual([
			{ gpuDataSource: "nvtop", gpus: partialGpus },
			{ gpuDataSource: "nvtop", gpus: partialGpus },
		]);
		expect(launch).toHaveBeenCalledTimes(2);
		expect(launch).toHaveBeenNthCalledWith(
			2,
			"nvtop",
			["--loop", "-d", "10"],
			expect.objectContaining({
				stdio: ["ignore", "pipe", "ignore"],
			}),
		);
		const childEnv = launch.mock.calls[1]?.[2] as { env: NodeJS.ProcessEnv };
		expect(childEnv.env).not.toHaveProperty("OLLAMA_RELAY_TOKEN");
		expect(childEnv.env).not.toHaveProperty("OLLAMA_RELAY_URL");
		lifetime.abort();
		await worker;
		expect(reaped).toHaveBeenCalledOnce();
		expect(nvtop.signalCode).toBe("SIGKILL");
	} finally {
		lifetime.abort();
		await worker;
		Object.defineProperty(process, "platform", { value: platform });
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.doUnmock("node:child_process");
		vi.doUnmock("node:net");
		vi.doUnmock("ws");
		vi.doUnmock("./config.ts");
	}
});

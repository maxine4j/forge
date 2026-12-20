import { describe, expect, it } from "vitest";

import { readTelemetry } from "./telemetry.ts";

const sample = {
	type: "telemetry",
	ready: true,
	contextWindow: 64000,
	hostMemory: { total: 100, free: 50 },
	loadedModels: { count: 1, size: 40, sizeVram: 20 },
	gpus: [{ utilization: null, memoryUsed: null, memoryTotal: null }],
};
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));

describe("telemetry frames", () => {
	it("accepts unavailable device counters and discards extra properties", () => {
		expect(readTelemetry(encode({ ...sample, token: "secret" }))).toEqual(sample);
		expect(readTelemetry(encode({ ...sample, concurrency: 2 }))).toEqual({ ...sample, concurrency: 2 });
		const clientCommit = "0123456789abcdef".repeat(2) + "01234567";
		expect(readTelemetry(encode({ ...sample, clientCommit }))).toEqual({ ...sample, clientCommit });
	});
	it.each(["nvtop", "powermetrics", "nvidia-smi", "unavailable"])(
		"retains the GPU data source %s",
		(gpuDataSource) => {
			const report = { ...sample, gpuDataSource };
			expect(readTelemetry(encode(report))).toEqual(report);
		},
	);
	it("omits absent or unrecognized GPU data sources while retaining the sample", () => {
		for (const gpuDataSource of [undefined, "future-collector", null, 0, ["nvtop"]]) {
			const report = readTelemetry(encode({ ...sample, gpuDataSource }));
			expect(report).not.toHaveProperty("gpuDataSource");
			expect(report).toEqual(sample);
		}
	});
	it("rejects malformed and unbounded reports", () => {
		for (const value of [
			{ ...sample, contextWindow: 0 },
			{ ...sample, clientCommit: "latest" },
			...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, null].map((concurrency) => ({ ...sample, concurrency })),
			{ ...sample, loadedModels: { count: -1, size: 0, sizeVram: 0 } },
			{ ...sample, gpus: [{ utilization: 101, memoryUsed: null, memoryTotal: null }] },
			{ ...sample, gpus: Array(33).fill(sample.gpus[0]) },
			{ ...sample, padding: "x".repeat(8192) },
		])
			expect(() => readTelemetry(encode(value))).toThrow();
	});
	it("validates and allowlists optional macOS readings", () => {
		const macos = {
			chipName: "Apple M4",
			deviceModel: "MacBook Pro",
			macosVersion: "15.0",
			ollamaVersion: "0.1",
			batteryPercent: 0,
			powerWatts: 0.5,
			powerSource: "ac",
		};
		expect(readTelemetry(encode({ ...sample, macos: { ...macos, serialNumber: "secret" } })).macos).toEqual(macos);
		for (const invalid of [
			{ batteryPercent: -1 },
			{ batteryPercent: 101 },
			{ powerWatts: -1 },
			{ chipName: "x".repeat(257) },
			{ powerSource: "unknown" },
		])
			expect(() => readTelemetry(encode({ ...sample, macos: { ...macos, ...invalid } }))).toThrow();
	});
});

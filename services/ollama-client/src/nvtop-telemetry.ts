import { Buffer } from "node:buffer";
import type { Readable } from "node:stream";

import type { TelemetryFrame } from "@forge/backend-infrastructure/ollama/telemetry";
import type { ISleep } from "@forge/backend-infrastructure/sleep";

type Gpus = TelemetryFrame["gpus"];
interface NvtopProcess {
	stdout: Readable;
	once(event: "error" | "exit" | "close", listener: () => void): unknown;
	kill(signal: "SIGKILL"): boolean;
}
const maxRecordBytes = 1024 ** 2;
const freshnessMs = 5_000;
const recordSeparator = 0x1e;

const object = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === "object" && !Array.isArray(value);

const measurement = (value: unknown, unit: RegExp | undefined, max: number): number | null => {
	if (unit && typeof value === "string" && unit.test(value)) value = Number.parseInt(value, 10);
	else if (unit) return null;
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= max ? value : null;
};

const normalize = (value: unknown, legacy: boolean): Gpus | undefined => {
	const devices = legacy
		? value
		: object(value) && value["nvtop_snapshot_format_version"] === 1
			? value["devices"]
			: undefined;
	if (!Array.isArray(devices)) return undefined;
	const gpus: Gpus = [];
	let usable = false;
	for (const device of devices as unknown[]) {
		if (!object(device)) continue;
		const utilization = measurement(device["gpu_util"], legacy ? /^\d+%$/u : undefined, 100);
		let memoryUsed = measurement(device["mem_used"], legacy ? /^\d+$/u : undefined, Number.MAX_SAFE_INTEGER);
		let memoryTotal = measurement(device["mem_total"], legacy ? /^\d+$/u : undefined, Number.MAX_SAFE_INTEGER);
		if (memoryUsed !== null && memoryTotal !== null && memoryUsed > memoryTotal) {
			memoryUsed = null;
			memoryTotal = null;
		}
		if (utilization === null && memoryUsed === null && memoryTotal === null) continue;
		const row = { utilization, memoryUsed, memoryTotal };
		const usableRow = utilization !== null || (memoryUsed !== null && memoryTotal !== null);
		if (gpus.length < 32) gpus.push(row);
		else if (usableRow) gpus[31] = row;
		usable ||= usableRow;
		if (gpus.length === 32 && usable) break;
	}
	return usable ? gpus : undefined;
};

export const createNvtopParser = (onSample: (gpus: Gpus) => void) => {
	const buffer = Buffer.allocUnsafe(maxRecordBytes);
	let format: "legacy" | "sequence" | "discardLegacy" | "discardSequence" | undefined;
	let length = 0;
	let depth = 0;
	let quoted = false;
	let escaped = false;
	let lineStart = true;

	const reset = (nextFormat?: typeof format) => {
		format = nextFormat;
		length = 0;
		depth = 0;
		quoted = false;
		escaped = false;
	};
	const finish = () => {
		let value: unknown;
		const legacy = format === "legacy";
		try {
			value = JSON.parse(buffer.toString("utf8", 0, length));
		} catch (error) {
			if (!(error instanceof SyntaxError)) throw error;
		} finally {
			reset();
		}
		const gpus = normalize(value, legacy);
		if (gpus) onSample(gpus);
	};
	return (chunk: Uint8Array): void => {
		for (const byte of chunk) {
			if (byte === recordSeparator) {
				if (format === "sequence" && length > 0) finish();
				reset("sequence");
				lineStart = false;
				continue;
			}
			// Legacy snapshots start with an unindented array. Nested process arrays are indented.
			if (
				byte === 0x5b
				&& (format === undefined || (lineStart && (format === "legacy" || format === "discardLegacy")))
			)
				reset("legacy");
			lineStart = byte === 0x0a;
			if (format !== "legacy" && format !== "sequence") continue;
			if (format === "sequence" && lineStart && depth === 0 && !quoted) {
				finish();
				reset("discardSequence");
				continue;
			}
			if (length === maxRecordBytes) {
				reset(format === "legacy" ? "discardLegacy" : "discardSequence");
				continue;
			}
			buffer[length++] = byte;
			if (quoted) {
				if (escaped) escaped = false;
				else if (byte === 0x5c) escaped = true;
				else if (byte === 0x22) quoted = false;
			} else if (byte === 0x22) quoted = true;
			else if (byte === 0x5b || byte === 0x7b) depth++;
			else if (byte === 0x5d || byte === 0x7d) {
				depth--;
				if (format === "legacy" && depth === 0) finish();
			}
		}
	};
};

export const startNvtopCollector = (spawn: () => NvtopProcess, now: () => number, sleep: ISleep) => {
	let child: NvtopProcess;
	try {
		child = spawn();
	} catch {
		return { snapshot: () => undefined, stop: async () => {} };
	}

	const watchdog = new AbortController();
	let deadline = now() + freshnessMs;
	let latest: Gpus | undefined;
	const clear = () => {
		latest = undefined;
		watchdog.abort();
	};
	const terminate = () => {
		if (watchdog.signal.aborted) return;
		clear();
		child.kill("SIGKILL");
	};
	const closed = new Promise<void>((resolve) => {
		child.once("error", terminate);
		child.once("exit", clear);
		child.once("close", () => {
			clear();
			resolve();
		});
	});
	const expire = () => {
		if (now() >= deadline) terminate();
	};
	const parse = createNvtopParser((gpus) => {
		expire();
		if (watchdog.signal.aborted) return;
		latest = gpus;
		deadline = now() + freshnessMs;
	});
	child.stdout.once("error", terminate);
	child.stdout.on("data", (chunk: Buffer) => {
		if (!watchdog.signal.aborted) parse(chunk);
	});
	void (async () => {
		while (!watchdog.signal.aborted) {
			await sleep(Math.max(0, deadline - now()), watchdog.signal);
			expire();
		}
	})().catch(terminate);
	return {
		snapshot: () => {
			expire();
			return latest;
		},
		stop: () => {
			terminate();
			return closed;
		},
	};
};

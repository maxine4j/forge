import { Writable } from "node:stream";

import { expect, test, vi } from "vitest";

import { createLogger, createProcessLogs, type ProcessLogLine } from "./logger.ts";

test("taps both writers only while subscribed and preserves their arguments, callbacks and backpressure", async () => {
	const output = vi.fn();
	const stdout = new Writable({
		highWaterMark: 1,
		write(chunk: Buffer, _encoding, done) {
			output(chunk.toString());
			queueMicrotask(done);
		},
	});
	const stderr = new Writable({ write: (_, _encoding, done) => done() });
	const write = vi.spyOn(stdout, "write");
	const originalError = stderr.write;
	const logs = createProcessLogs({ stdout, stderr });
	stdout.write("before\n");
	const first = vi.fn<(entry: ProcessLogLine) => void>();
	const second = vi.fn<(entry: ProcessLogLine) => void>();
	const detach = logs.subscribe(first);
	const detachSecond = logs.subscribe(second);
	const bytes = Buffer.from("🙂\r\n");
	stdout.write(bytes.subarray(0, 2));
	stderr.write("error\r");
	stdout.write(bytes.subarray(2, -1));
	const callback = vi.fn();
	expect(stdout.write("\n", "utf8", callback)).toBe(false);
	expect(write).toHaveBeenLastCalledWith("\n", "utf8", callback);
	await new Promise<void>((resolve) => stdout.write("", () => resolve()));
	expect(callback).toHaveBeenCalledOnce();
	stderr.write(new Uint8Array([10]));
	expect(first.mock.calls.flat()).toEqual([
		{ source: "stdout", line: "🙂" },
		{ source: "stderr", line: "error" },
	]);
	expect(second.mock.calls).toEqual(first.mock.calls);
	detach();
	createLogger("fixture", stdout).info("pino");
	expect(second.mock.lastCall?.[0].line).toContain('"msg":"pino"');
	expect(first).toHaveBeenCalledTimes(2);
	await new Promise<void>((resolve) => stdout.write("discard me", () => resolve()));
	detachSecond();
	expect(stdout.write).toBe(write);
	expect(stderr.write).toBe(originalError);
	const next = vi.fn();
	const stop = logs.subscribe(next);
	stdout.write("fresh\n");
	expect(next).toHaveBeenCalledExactlyOnceWith({ source: "stdout", line: "fresh" });
	expect(output).toHaveBeenCalledWith("discard me");
	stop();
});

test("frames at most 16 KiB and reports one omission per oversized line", () => {
	const writer = () => new Writable({ write: (_, _encoding, done) => done() });
	const stdout = writer();
	const listener = vi.fn();
	const detach = createProcessLogs({ stdout, stderr: writer() }).subscribe(listener);
	const maximum = "a".repeat(16 * 1024);
	stdout.write(maximum + "\r");
	stdout.write("\n" + maximum + "x");
	stdout.write(maximum);
	expect(listener).toHaveBeenCalledTimes(1);
	stdout.write("\n\nnormal\n");
	expect(listener.mock.calls.map(([entry]) => entry.line)).toEqual([
		maximum,
		"[Log line omitted: exceeds 16 KiB]",
		"",
		"normal",
	]);
	detach();
});

import { expect, test } from "vitest";

import { presentForgeLog } from "./forge-log-presenter.ts";

test("maps Pino levels and presents timestamp, message and HTTP fields", () => {
	for (const [level, label] of [
		[10, "trace"],
		[20, "debug"],
		[30, "info"],
		[40, "warn"],
		[50, "error"],
		[60, "fatal"],
		[25, "unknown"],
		["WARNING", "warn"],
	]) {
		expect(presentForgeLog(JSON.stringify({ level })).level).toBe(label);
	}
	expect(
		presentForgeLog(
			'{"time":"2026-01-01T00:00:00Z","msg":"Request completed","method":"GET","path":"/health","status":200,"durationMs":3}',
		),
	).toMatchObject({
		time: "2026-01-01T00:00:00Z",
		message: "Request completed",
		request: "GET /health",
		status: "200",
		context: '{\n  "durationMs": 3\n}',
	});
	expect(presentForgeLog('{"timestamp":1234,"message":"fallback"}')).toMatchObject({
		time: "1234",
		message: "fallback",
	});
});

test("extracts all error forms and nested stacks and keeps plain or malformed lines as text", () => {
	const log = presentForgeLog(
		JSON.stringify({
			err: {
				message: "outer",
				stack: "Error: outer\n    at launch",
				cause: { stack: "Error: nested\n    at boot" },
			},
			error: "ordinary error",
			failure: { errors: [{ message: "related" }] },
			nested: { stack: "nested context stack", retries: 2 },
		}),
	);
	for (const detail of [
		"err.cause.stack",
		"\n    at launch",
		"\n    at boot",
		"ordinary error",
		"related",
		"nested context stack",
	])
		expect(log.diagnostics).toContain(detail);
	expect(log.context).not.toContain("stack");
	expect(log.context).toContain('"retries": 2');
	for (const line of ["plain text", '{"malformed":', "[]"])
		expect(presentForgeLog(line)).toMatchObject({ message: line, level: "unknown", context: line });
});

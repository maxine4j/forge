import { EventEmitter } from "node:events";

import { expect, it, vi } from "vitest";
import type { WebSocket } from "ws";

import { workerConfig } from "./config.ts";
import { useWorkerDashboard, WorkerDashboard } from "./worker-dashboard.ts";
import { WorkerSession } from "./worker-session.ts";
import type { ResourceSnapshot } from "./worker-telemetry.ts";

const settings = {
	url: new URL("wss://user:secret@localhost/pair?token=secret#secret"),
	workerId: "test-worker",
	context: "32000",
	parallel: "2",
	ollamaAddress: "127.0.0.1:11434",
	powerProbe: true,
};

const terminalFixture = () => {
	const output = Object.assign(new EventEmitter(), { columns: 80, rows: 24 });
	const terminal = { alternateScreenBuffer: vi.fn(), hideCursor: vi.fn(), clear: vi.fn(), moveTo: vi.fn() };
	const sleep = vi.fn(
		(_ms: number, signal?: AbortSignal) =>
			new Promise<void>((_resolve, reject) => {
				signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			}),
	);
	const dashboard = new WorkerDashboard(terminal, output, settings, sleep);
	terminal.clear.mockImplementation(() => terminal.moveTo.mockClear());
	const lines = () => terminal.moveTo.mock.calls.map(([, , , text]) => text as string);
	dashboard.open();
	return { dashboard, output, terminal, lines, sleep };
};

const readings = (utilization: number | null, memoryUsed: number | null = null): ResourceSnapshot => ({
	hostMemory: { total: 100, free: 70 },
	gpus: [{ utilization, memoryUsed, memoryTotal: 100 }],
	gpuDataSource: "nvtop",
});

it("selects the dashboard only for an interactive terminal without --plain", () => {
	expect(useWorkerDashboard(false, true, true, "xterm-256color")).toBe(true);
	expect(useWorkerDashboard(false, true, true, "tmux-256color")).toBe(true);
	expect(useWorkerDashboard(true, true, true, "xterm")).toBe(false);
	expect(useWorkerDashboard(false, false, true, "xterm")).toBe(false);
	expect(useWorkerDashboard(false, true, false, "xterm")).toBe(false);
	expect(useWorkerDashboard(false, true, true, "dumb")).toBe(false);
	expect(useWorkerDashboard(false, true, true)).toBe(false);
	const args = ["--worker-id", "test", "--relay-base-url", "https://localhost"];
	const env = { OLLAMA_RELAY_TOKEN: "a".repeat(48) };
	expect(workerConfig(env, args).plain).toBe(false);
	expect(workerConfig(env, [...args, "--plain"]).plain).toBe(true);
});

it("uses two upper panes, keeps logs below, and restores the plot after resize", () => {
	const { dashboard, output, terminal, lines } = terminalFixture();
	dashboard.setRelay("paired");
	dashboard.setInference(true);
	dashboard.record(readings(0, 0));
	dashboard.destination.write(JSON.stringify({ time: "2026-12-19T12:00:00Z", level: 30, msg: "Paired" }));
	expect(lines()).toEqual(
		expect.arrayContaining([
			"Relay: paired",
			"Inference: active",
			"Context: 32000",
			"Parallelism: 2",
			"Ollama: 127.0.0.1:11434",
			"Power probe: on",
			"Origin: https://localhost",
			"GPU source: nvtop",
			"12:00:00 INFO Paired",
		]),
	);
	expect(lines().join("\n")).not.toContain("secret");
	expect(terminal.moveTo).toHaveBeenCalledWith(52, 1, "%s", "Relay: paired");
	expect(terminal.moveTo).toHaveBeenCalledWith(1, 13, "%s", "Logs");
	expect(lines().filter((line) => line.endsWith("  0%"))).toHaveLength(2);
	output.rows = 12;
	output.columns = 40;
	output.emit("resize");
	expect(lines()).toContain("Relay: paired");
	expect(lines()).toContain("12:00:00 INFO Paired");
	expect(lines().some((line) => line.includes("1s/column"))).toBe(false);
	expect(
		terminal.moveTo.mock.calls.every(([column, row, , text]) => column === 1 && row <= 12 && text.length < 40),
	).toBe(true);
	output.rows = 24;
	output.columns = 80;
	output.emit("resize");
	expect(lines()).toContain("GPU memory · 1s/column");
});

it("breaks the traces at gaps and clears just memory history when its source changes", () => {
	const { dashboard, lines } = terminalFixture();
	dashboard.record(readings(0));
	dashboard.record();
	expect(lines()).toContain("GPU unavailable");
	expect(lines()).toContain("System RAM unavailable");
	dashboard.record(readings(100));
	expect(
		lines()
			.slice(3, 7)
			.map((line) => line.slice(-3)),
	).toEqual(["  ●", "   ", "   ", "●  "]);
	dashboard.record(readings(100, 0));
	expect(lines()).toContain("GPU memory · 1s/column");
	expect(
		lines()
			.slice(8, 12)
			.map((line) => line.slice(-3)),
	).toEqual(["   ", "   ", "   ", "  ●"]);
	expect(lines()[3]?.slice(-4)).toBe("  ●●");
	dashboard.record(readings(null));
	expect(lines()).toContain("System RAM · 1s/column");
	expect(lines().slice(8, 12).join("").match(/●/gu)).toHaveLength(1);
});

it("bounds and sanitizes the rendered logs", () => {
	const { dashboard, lines, output } = terminalFixture();
	output.rows = 430;
	for (let i = 0; i <= 200; i++) {
		dashboard.destination.write(JSON.stringify({ level: 40, msg: `Log ${i}\u001b\n\u009b` }));
	}
	const logs = lines().filter((line) => line.includes("WARN"));
	expect(logs).toHaveLength(200);
	expect(logs[0]).toBe(" WARN Log 1   ");
	expect(logs.at(-1)).toBe(" WARN Log 200   ");
});

it("retains only the latest 120 readings in each trace", () => {
	const { dashboard, output, lines } = terminalFixture();
	output.columns = 160;
	dashboard.record(readings(0));
	for (let index = 0; index < 120; index++) dashboard.record(readings(100));
	expect(lines().slice(3, 7).join("").match(/●/gu)).toHaveLength(120);
	expect(lines()[6]).not.toContain("●");
	expect(lines().slice(8, 12).join("").match(/●/gu)).toHaveLength(120);
});

it("stops polling and restores the terminal and resize listener once", () => {
	const { dashboard, terminal, output, sleep } = terminalFixture();
	const collect = vi.fn(async () => readings(0));
	dashboard.watch(collect);
	expect(output.listenerCount("resize")).toBe(1);
	expect(sleep.mock.calls[0]?.[0]).toBe(1000);
	const signal = sleep.mock.calls[0]?.[1];
	dashboard.close();
	dashboard.close();
	const renders = terminal.clear.mock.calls.length;
	output.emit("resize");
	expect(terminal.clear).toHaveBeenCalledTimes(renders);
	expect(output.listenerCount("resize")).toBe(0);
	expect(signal?.aborted).toBe(true);
	expect(terminal.alternateScreenBuffer.mock.calls).toEqual([[true], [false]]);
	expect(terminal.hideCursor.mock.calls).toEqual([[true], [false]]);
});

it.each(["success", "failure", "cancel", "disconnect"] as const)("clears inference activity on %s", async (exit) => {
	const socket = Object.assign(new EventEmitter(), {
		send: vi.fn((_data, done: () => void) => done()),
		terminate: vi.fn(),
	});
	const activity = vi.fn();
	const infer = vi.fn((_body: Buffer, signal: AbortSignal) => {
		if (exit === "success") return Promise.resolve(new Response(null));
		if (exit === "failure") return Promise.reject(new Error("fixture"));
		return new Promise<Response>((_resolve, reject) => {
			signal.addEventListener("abort", () => reject(signal.reason), { once: true });
		});
	});
	const worker = new WorkerSession(
		socket as unknown as WebSocket,
		{
			infer,
			listModels: async () => new Response(null),
		},
		activity,
	);
	const send = (type: string, id: number) => socket.emit("message", Buffer.from(JSON.stringify({ type, id })), false);
	send("list-models", 1);
	await worker.settle();
	expect(activity).not.toHaveBeenCalled();
	send("request", 2);
	expect(activity).not.toHaveBeenCalled();
	socket.emit("message", Buffer.from("{}"), true);
	expect(activity.mock.calls).toEqual([[true]]);
	if (exit === "cancel") send("cancel", 2);
	if (exit === "disconnect") socket.emit("close");
	await worker.settle();
	expect(activity.mock.calls).toEqual([[true], [false]]);
});

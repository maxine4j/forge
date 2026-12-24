#!/usr/bin/env node
// TASK-230 heap benchmark: measures retained heap of one CodexAgentClient as settled thread count grows.
// Run from anywhere: node --expose-gc services/forge/tests/settled-view-heap.mjs
// The parent spawns child runs; children need --experimental-transform-types because the client
// uses TypeScript parameter properties that strip-only mode rejects.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const VARIANTS = ["settle", "release"];
const RUNS = 3;
const CHECKPOINTS = ["100", "500", "1000"];

if (process.env.FORGE_HEAP_CHILD) {
	await runChild();
} else {
	await main();
}

async function main() {
	const snapshotDir = process.env.FORGE_HEAP_SNAPSHOTS;
	if (snapshotDir) await mkdir(snapshotDir, { recursive: true });
	const table = [];
	for (const variant of VARIANTS) {
		const samples = new Map();
		for (let run = 0; run < RUNS; run++) {
			const rows = await runOnce(variant, run, snapshotDir);
			for (const row of rows) {
				if (!samples.has(row.checkpoint)) samples.set(row.checkpoint, []);
				samples.get(row.checkpoint).push(row);
			}
		}
		for (const checkpoint of ["warmup", ...CHECKPOINTS]) {
			const rows = samples.get(checkpoint) ?? [];
			const heapUsed = median(rows.map((row) => row.heapUsed));
			const views = median(rows.map((row) => row.views));
			const journals = median(rows.map((row) => row.journals));
			table.push({ variant, checkpoint, heapUsed, views, journals });
		}
	}
	console.log(`settled-view heap benchmark: ${RUNS} runs per variant, median heapUsed after explicit GC`);
	const base = (variant, checkpoint) =>
		table.find((row) => row.variant === variant && row.checkpoint === checkpoint)?.heapUsed;
	for (const row of table) {
		const first = base(row.variant, "warmup");
		const growth = row.heapUsed - first;
		console.log(
			`${row.variant.padEnd(8)} ${String(row.checkpoint).padEnd(8)} heapUsed=${(row.heapUsed / 1048576).toFixed(1)}MiB delta-from-warmup=${(growth / 1048576).toFixed(1)}MiB medianViews=${row.views} medianJournals=${row.journals}`,
		);
	}
}

function runOnce(variant, run, snapshotDir) {
	return new Promise((resolve, reject) => {
		const child = spawn(
			process.execPath,
			["--expose-gc", "--experimental-transform-types", join(here, "settled-view-heap.mjs")],
			{
				env: {
					...process.env,
					FORGE_HEAP_CHILD: "1",
					FORGE_HEAP_VARIANT: variant,
					FORGE_HEAP_SNAPSHOTS: snapshotDir ?? "",
				},
				stdio: ["ignore", "pipe", "inherit"],
			},
		);
		let buffer = "";
		const rows = [];
		child.stdout.on("data", (chunk) => {
			buffer += chunk;
			let index;
			while ((index = buffer.indexOf("\n")) >= 0) {
				const line = buffer.slice(0, index).trim();
				buffer = buffer.slice(index + 1);
				if (line) rows.push(JSON.parse(line));
			}
		});
		child.on("error", reject);
		child.on("exit", (code) => (code === 0 ? resolve(rows) : reject(new Error(`child exited with ${code}`))));
	});
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = Math.floor(sorted.length / 2);
	return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

async function runChild() {
	const variant = process.env.FORGE_HEAP_VARIANT;
	const { CodexAgentClient } = await import("../src/codex/codex-agent-client.ts");
	const snapshotDir = process.env.FORGE_HEAP_SNAPSHOTS;
	const v8 = await import("node:v8");

	let notify = () => {};
	let sequence = 0;
	const rpc = async (method, params) => {
		if (method === "thread/start")
			return {
				model: "runtime-default",
				thread: {
					id: `codex-${++sequence}`,
					historyMode: "paginated",
					turns: [],
					status: { type: "idle" },
					cwd: params.cwd,
				},
			};
		if (method === "thread/resume" || method === "thread/read")
			return {
				thread: {
					id: "codex-1",
					cwd: "/data/worktrees/one",
					historyMode: "paginated",
					status: { type: "idle" },
					turns: [],
				},
			};
		if (method === "thread/turns/list")
			return { data: [{ id: "old", status: "completed", items: [] }], nextCursor: null };
		if (method === "thread/items/list") return { data: [], nextCursor: null };
		return {};
	};
	const connection = {
		executionEpoch: () => 0,
		initialize: async () => {},
		restart: async () => {},
		close: async () => {},
		request: rpc,
		respond: () => {},
		subscribe: (listener) => {
			notify = listener;
			return () => {};
		},
		subscribeRequests: () => () => {},
	};
	const client = new CodexAgentClient(
		connection,
		async (path) => path,
		(() => {
			let n = 0;
			return () => `request-${++n}`;
		})(),
	);
	const TEXT = 4000;

	let settled = 0;
	// A released checkout blocks further runtime requests, so the release variant rotates paths.
	let path = "/data/worktrees/one";
	const settleOne = async () => {
		const threadId = await client.start(path);
		const text = `${String(settled).padStart(5, "0")}${"x".repeat(TEXT)}`;
		notify("turn/completed", {
			threadId,
			turn: {
				id: `turn-${settled}`,
				status: "completed",
				items: [{ id: `item-${settled}`, type: "agentMessage", text }],
			},
		});
		settled++;
	};
	const sample = async (checkpoint) => {
		for (let i = 0; i < 3; i++) global.gc();
		await new Promise((resolve) => setTimeout(resolve, 0));
		const counts = client.cacheStats();
		const expected = variant === "settle" && checkpoint !== "warmup" ? 32 : 0;
		assert.equal(counts.views, expected, `${variant} at ${checkpoint}: resident views`);
		assert.equal(counts.journals, expected, `${variant} at ${checkpoint}: resident journals`);
		if (snapshotDir) v8.writeHeapSnapshot(join(snapshotDir, `${variant}-${checkpoint}.heapsnapshot`));
		console.log(
			JSON.stringify({ variant, checkpoint, settled, ...counts, heapUsed: process.memoryUsage().heapUsed }),
		);
	};

	await sample("warmup");
	for (const checkpoint of CHECKPOINTS) {
		if (variant === "release") path = `${path}-${checkpoint}`;
		while (settled < checkpoint) await settleOne();
		if (variant === "release") await client.releaseWorktree(path, async () => {});
		await sample(String(checkpoint));
	}
	await connection.close?.();
}

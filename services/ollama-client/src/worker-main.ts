#!/usr/bin/env node

import { run } from "@forge/backend-infrastructure/process-main";
import { sleep } from "@forge/backend-infrastructure/sleep";

import { workerConfig } from "./config.ts";
import { useWorkerDashboard, WorkerDashboard } from "./worker-dashboard.ts";
import { startWorker } from "./worker-start.ts";

// The installer stamps the downloaded bundle with its source commit.
declare function forgeInstalledClientCommit(): string;

const clientCommit = typeof forgeInstalledClientCommit === "function" ? forgeInstalledClientCommit() : undefined;
run("ollama-relay-worker", async (signal) => {
	const config = workerConfig(process.env, process.argv.slice(2));
	if (!useWorkerDashboard(config.plain, process.stdin.isTTY, process.stdout.isTTY, process.env["TERM"])) {
		await startWorker(signal, clientCommit, config);
		return;
	}

	const { default: terminalKit } = await import("terminal-kit");
	if (signal.aborted) return;
	// Terminal Kit installs process hooks even when it never owns stdin. Forge owns cleanup.
	const events = ["exit", "asyncExit", "beforeExit"] as const;
	const listeners = events.map((event) => process.rawListeners(event));
	const terminal = (() => {
		try {
			return terminalKit.createTerminal({
				generic: "xterm",
				stdout: { write: (text) => process.stdout.write(text) },
			});
		} finally {
			events.forEach((event, index) => {
				for (const listener of process.rawListeners(event)) {
					if (!listeners[index]?.includes(listener)) process.removeListener(event, listener as () => void);
				}
			});
		}
	})();
	const dashboard = new WorkerDashboard(terminal, process.stdout, config, sleep);
	const restore = () => dashboard.close();
	// The shared process runner logs fatal errors to stdout before aborting.
	process.prependListener("uncaughtException", restore);
	process.prependListener("unhandledRejection", restore);
	try {
		dashboard.open();
		await startWorker(signal, clientCommit, config, dashboard);
	} finally {
		process.removeListener("uncaughtException", restore);
		process.removeListener("unhandledRejection", restore);
		restore();
	}
});

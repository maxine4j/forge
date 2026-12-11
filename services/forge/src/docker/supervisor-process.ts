import { spawn, type Serializable, type SpawnOptions } from "node:child_process";

import type { ISleep } from "@forge/backend-infrastructure/sleep";

export interface SupervisedProcess {
	done: Promise<number>;
	stop(timeoutMs: number): Promise<void>;
	/** Parent-side send on the private IPC channel, present only when the child was spawned with one. */
	send?(message: unknown): boolean;
	/** Subscribes to unvalidated child messages. */
	onMessage?(handler: (value: unknown) => void): void;
}

/** Direct children retain inherited logging and tini reaps orphaned descendants. */
export const supervisorProcess = (
	command: string,
	args: string[],
	options: SpawnOptions & { channel?: boolean },
	sleep: ISleep,
): SupervisedProcess => {
	const { channel = false, ...spawnOptions } = options;
	const child = spawn(command, args, {
		...spawnOptions,
		stdio: channel ? ["inherit", "inherit", "inherit", "ipc"] : "inherit",
	});
	let exited = false;
	const done = new Promise<number>((resolve) => {
		child.on("error", () => {
			exited = true;
			resolve(1);
		});
		child.on("exit", (code) => {
			exited = true;
			resolve(code ?? 1);
		});
	});
	return {
		done,
		// The private IPC channel exists only when the child was spawned with one.
		send: channel ? (message: unknown) => child.connected && child.send(message as Serializable) : undefined,
		onMessage: channel ? (handler: (value: unknown) => void) => void child.on("message", handler) : undefined,
		stop: async (timeoutMs) => {
			if (exited) return;
			child.kill("SIGTERM");
			const timer = new AbortController();
			await Promise.race([done, sleep(timeoutMs, timer.signal).catch(() => {})]);
			timer.abort();
			if (!exited) child.kill("SIGKILL");
			await done;
		},
	};
};

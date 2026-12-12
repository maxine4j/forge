import type { ISleep } from "@forge/backend-infrastructure/sleep";

import { dockerRuntimeRoots, dockerVolumeMount } from "./docker-runtime-state.ts";
import type { SupervisedProcess } from "./supervisor-process.ts";

export type { SupervisedProcess };

/** Grace periods for a supervisor-owned reset: graceful stop, quiescence and daemon readiness. */
const stopTimeoutMs = 20_000;
const quiescentTimeoutMs = 10_000;
const readyTimeoutMs = 60_000;
const pollIntervalMs = 250;

export type DockerResetPhase = "shutdown" | "roots" | "stop" | "quiescent" | "wipe" | "readiness";
/** Reset stages a caller may observe while a replacement daemon is prepared. */
export type DockerResetProgress = "stop" | "wipe" | "restart";
export class DockerResetError extends Error {
	constructor(
		readonly phase: DockerResetPhase,
		message: string,
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = "DockerResetError";
	}
}
export interface ISupervisorRuntime {
	reset(): Promise<void>;
	docker(): SupervisedProcess;
	forge(): SupervisedProcess;
	warn(message: string): void;
	/** Mount points visible to the supervisor, read from its mount table. */
	mounts(): Promise<string[]>;
	/** True when the path is a symbolic link rather than the expected directory. */
	isSymbolicLink(path: string): Promise<boolean>;
	/** True once the nested daemon socket answers a request. */
	ready(): Promise<boolean>;
	/** Allocated bytes below the nested data root; null when the measurement is unavailable. */
	measure(): Promise<number | null>;
	sleep: ISleep;
}
/** Docker loss never stops Forge. Shutdown drains Forge before stopping the daemon. */
export class DockerSupervisor {
	private docker: SupervisedProcess | undefined;
	private forge: SupervisedProcess | undefined;
	private stopping = false;
	private resetting = Promise.resolve();
	constructor(private readonly runtime: ISupervisorRuntime) {}
	async start(onExit: (code: number) => void): Promise<void> {
		try {
			await this.verifyRoots({ includeDescendants: true });
			await this.runtime.reset();
			if (this.stopping) return;
			this.docker = this.runtime.docker();
			this.observe(this.docker);
		} catch {
			this.runtime.warn("Docker startup failed; Forge remains available");
		}
		if (this.stopping) return;
		this.forge = this.runtime.forge();
		void this.forge.done.then((code) => {
			if (!this.stopping) onExit(code);
		});
	}
	/** Serialized replacement of the nested daemon; resolves with reclaimed bytes or null. */
	async resetDocker(progress?: (phase: DockerResetProgress) => void): Promise<number | null> {
		if (this.stopping) throw new DockerResetError("shutdown", "Docker shutdown started");
		const operation = this.resetting.then(
			() => this.performReset(progress),
			() => this.performReset(progress),
		);
		this.resetting = operation.then(
			() => {},
			() => {},
		);
		return operation;
	}
	async stop(): Promise<void> {
		this.stopping = true;
		await this.resetting;
		try {
			await this.forge?.stop(18_000);
		} finally {
			await this.docker?.stop(7_000);
		}
	}
	private observe(process: SupervisedProcess): void {
		void process.done.then(() => {
			if (!this.stopping) this.runtime.warn("Docker unavailable; Forge remains available");
		});
	}
	private async performReset(progress?: (phase: DockerResetProgress) => void): Promise<number | null> {
		this.assertRunning();
		progress?.("stop");
		await this.verifyRoots({ includeDescendants: false });
		const current = this.docker;
		if (current) await this.stopDaemon(current);
		this.assertRunning();
		await this.awaitQuiescence();
		await this.verifyRoots({ includeDescendants: true });
		progress?.("wipe");
		const before = await this.usage();
		try {
			await this.runtime.reset();
		} catch (error) {
			throw new DockerResetError("wipe", "Docker runtime disposal failed", { cause: error });
		}
		this.assertRunning();
		const replacement = this.runtime.docker();
		this.docker = replacement;
		this.observe(replacement);
		progress?.("restart");
		await this.awaitReadiness();
		const after = await this.usage();
		return before === null || after === null ? null : Math.max(0, before - after);
	}
	/** An unusable measurement reports unavailable rather than failing the reset. */
	private async usage(): Promise<number | null> {
		try {
			const measured = await this.runtime.measure();
			if (measured === null || !Number.isFinite(measured) || measured < 0) return null;
			return measured;
		} catch (error) {
			this.runtime.warn(`Docker data root measurement failed: ${String(error)}`);
			return null;
		}
	}
	private assertRunning(): void {
		if (this.stopping) throw new DockerResetError("shutdown", "Docker shutdown started");
	}
	/** Running containers can have layer mounts below the data root until dockerd stops. */
	private async verifyRoots({ includeDescendants }: { includeDescendants: boolean }): Promise<void> {
		for (const path of [dockerVolumeMount, ...dockerRuntimeRoots]) {
			if (await this.runtime.isSymbolicLink(path))
				throw new DockerResetError("roots", `Docker runtime path is a symbolic link: ${path}`);
		}
		const mounts = await this.runtime.mounts();
		for (const root of dockerRuntimeRoots) {
			if (mounts.some((mount) => mount === root || (includeDescendants && mount.startsWith(`${root}/`))))
				throw new DockerResetError("roots", `Docker runtime root carries a mount: ${root}`);
		}
	}
	private async stopDaemon(process: SupervisedProcess): Promise<void> {
		const controller = new AbortController();
		try {
			const timedOut = this.runtime.sleep(stopTimeoutMs, controller.signal).then(
				() => true,
				() => false,
			);
			const stopped = process.stop(stopTimeoutMs).then(
				() => false,
				() => false,
			);
			if (await Promise.race([stopped, timedOut]))
				throw new DockerResetError("stop", "Docker daemon did not stop in time");
		} finally {
			controller.abort();
		}
	}
	/** The retired daemon must stop serving before its storage is removed. */
	private async awaitQuiescence(): Promise<void> {
		const quiesced = await this.poll(async () => !(await this.runtime.ready()), quiescentTimeoutMs);
		if (!quiesced) throw new DockerResetError("quiescent", "Docker daemon still serving after stop");
	}
	private async awaitReadiness(): Promise<void> {
		const ready = await this.poll(() => this.runtime.ready(), readyTimeoutMs);
		if (!ready) throw new DockerResetError("readiness", "Replacement daemon never became ready");
	}
	/** Bounded polling measured with the injected sleep, so tests control elapsed time. */
	private async poll(probe: () => Promise<boolean>, budgetMs: number): Promise<boolean> {
		let elapsed = 0;
		while (!(await probe())) {
			if (this.stopping) throw new DockerResetError("shutdown", "Docker shutdown started");
			if (elapsed >= budgetMs) return false;
			await this.runtime.sleep(pollIntervalMs);
			elapsed += pollIntervalMs;
		}
		return true;
	}
}

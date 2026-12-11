import { expect, test, vi } from "vitest";

import {
	DockerResetError,
	DockerSupervisor,
	type ISupervisorRuntime,
	type SupervisedProcess,
} from "./docker-supervisor.ts";

interface HarnessOptions {
	/** Whether the running daemon serves on its socket. */
	ready?: boolean;
	/** Whether a replacement daemon serves once spawned. */
	readyAfterSpawn?: boolean;
	/** Daemon stop outcome; "timeout" never completes the stop request. */
	stop?: "exit" | "timeout";
	wipe?: () => Promise<void>;
	symlink?: boolean;
	mount?: string;
	sleep?: () => Promise<void>;
}
/** Yield to the macrotask queue so a resolving stop beats the sleep-based stop timeout, as in production. */
const yieldToEventLoop = async (): Promise<void> => {
	await new Promise((resolve) => setImmediate(resolve));
};
/** Deterministic supervisor runtime: instant sleeps and an explicitly controlled daemon. */
const harness = (options: HarnessOptions = {}) => {
	const calls: string[] = [];
	let serving = options.ready ?? true;
	const runtime: ISupervisorRuntime = {
		reset: async () => {
			calls.push("wipe");
			await options.wipe?.();
		},
		docker: () => {
			calls.push("spawn");
			if (options.readyAfterSpawn ?? true) serving = true;
			return { done: new Promise<number>(() => {}), stop: stopDaemon } as SupervisedProcess;
		},
		forge: () => ({ done: new Promise<number>(() => {}), stop: async () => void calls.push("forge-stop") }),
		warn: vi.fn(),
		mounts: async () => (options.mount === undefined ? [] : [options.mount]),
		isSymbolicLink: async () => options.symlink ?? false,
		ready: async () => serving,
		sleep: options.sleep ?? yieldToEventLoop,
	};
	async function stopDaemon(): Promise<void> {
		calls.push("stop");
		if (options.stop === "timeout") return new Promise<void>(() => {});
		serving = false;
	}
	const supervisor = new DockerSupervisor(runtime);
	return { supervisor, calls, runtime };
};

test("resets ephemeral state first; Docker failure leaves Forge alive; shutdown orders Forge before Docker", async () => {
	const calls: string[] = [];
	let dockerExit!: (code: number) => void;
	const process = (name: string): SupervisedProcess => ({
		done:
			name === "docker"
				? new Promise((resolve) => {
						dockerExit = resolve;
					})
				: new Promise(() => {}),
		stop: async (timeout) => {
			calls.push(`${name}:${timeout}`);
		},
	});
	const warn = vi.fn();
	const exit = vi.fn();
	const supervisor = new DockerSupervisor({
		reset: async () => {
			calls.push("reset");
		},
		docker: () => {
			calls.push("docker");
			return process("docker");
		},
		forge: () => {
			calls.push("forge");
			return process("forge");
		},
		warn,
		mounts: async () => [],
		isSymbolicLink: async () => false,
		ready: async () => false,
		sleep: async () => {},
	});
	await supervisor.start(exit);
	dockerExit(1);
	await Promise.resolve();
	expect(warn).toHaveBeenCalledOnce();
	expect(exit).not.toHaveBeenCalled();
	await supervisor.stop();
	expect(calls).toEqual(["reset", "docker", "forge", "forge:18000", "docker:7000"]);
});

test("Docker preparation failure still launches Forge; early shutdown prevents launching children", async () => {
	const forge = vi.fn(() => ({ done: new Promise<number>(() => {}), stop: async () => {} }));
	const runtime = {
		reset: async () => {
			throw new Error("read only");
		},
		docker: vi.fn(),
		forge,
		warn: vi.fn(),
		mounts: async () => [],
		isSymbolicLink: async () => false,
		ready: async () => false,
		sleep: async () => {},
	};
	const supervisor = new DockerSupervisor(runtime);
	await supervisor.start(vi.fn());
	expect(forge).toHaveBeenCalledOnce();
	await supervisor.stop();
	forge.mockClear();
	const early = new DockerSupervisor(runtime);
	await early.stop();
	await early.start(vi.fn());
	expect(forge).not.toHaveBeenCalled();
});

test("each committed completion replaces the daemon in order and only after the previous cycle", async () => {
	const first = harness();
	await first.supervisor.start(vi.fn());
	first.calls.length = 0;
	const cycles = await Promise.all([first.supervisor.resetDocker(), first.supervisor.resetDocker()]);
	expect(cycles).toEqual([undefined, undefined]);
	expect(first.calls).toEqual(["stop", "wipe", "spawn", "stop", "wipe", "spawn"]);
	await first.supervisor.stop();
	expect(first.calls.slice(-2)).toEqual(["forge-stop", "stop"]);
});

test("a stop timeout fails the reset and leaves the runtime intact", async () => {
	const failed = harness({ stop: "timeout" });
	await failed.supervisor.start(vi.fn());
	failed.calls.length = 0;
	await expect(failed.supervisor.resetDocker()).rejects.toMatchObject({ phase: "stop" });
	expect(failed.calls).toEqual(["stop"]);
	expect(failed.supervisor).toBeInstanceOf(DockerSupervisor);
});

test("an unsafe deletion root fails the reset before touching the daemon", async () => {
	for (const unsafe of [{ symlink: true }, { mount: "/var/lib/forge-dind/docker" }, { mount: "/run/forge-docker" }]) {
		const blocked = harness(unsafe);
		await expect(blocked.supervisor.resetDocker()).rejects.toThrow(DockerResetError);
		expect(blocked.calls).toEqual([]);
	}
});

test("a reset allows the parent volume and waits for container layer mounts to clear before wiping", async () => {
	const current = harness();
	current.runtime.mounts = async () => [
		"/var/lib/forge-dind",
		...(current.calls.includes("spawn") && !current.calls.includes("stop")
			? ["/var/lib/forge-dind/docker/overlay2/layer/merged"]
			: []),
	];
	await current.supervisor.start(vi.fn());
	await current.supervisor.resetDocker();
	expect(current.calls).toEqual(["wipe", "spawn", "stop", "wipe", "spawn"]);
});

test("a descendant mount that remains after shutdown blocks deletion", async () => {
	const descendant = "/var/lib/forge-dind/docker/overlay2/layer/merged";
	const blocked = harness();
	blocked.runtime.mounts = async () => (blocked.calls.includes("spawn") ? [descendant] : []);
	await blocked.supervisor.start(vi.fn());
	await expect(blocked.supervisor.resetDocker()).rejects.toMatchObject({ phase: "roots" });
	expect(blocked.calls).toEqual(["wipe", "spawn", "stop"]);
});

test("startup refuses to clear a mounted descendant", async () => {
	const blocked = harness({ mount: "/var/lib/forge-dind/docker/overlay2/layer/merged" });
	await blocked.supervisor.start(vi.fn());
	expect(blocked.calls).toEqual([]);
	expect(blocked.runtime.warn).toHaveBeenCalledWith("Docker startup failed; Forge remains available");
});

test("a failed disposal or missing replacement readiness fails the reset", async () => {
	const wiped = harness({ ready: false, wipe: async () => Promise.reject(new Error("read only")) });
	await expect(wiped.supervisor.resetDocker()).rejects.toMatchObject({ phase: "wipe" });
	const unreadiness = harness({ readyAfterSpawn: false });
	await unreadiness.supervisor.start(vi.fn());
	unreadiness.calls.length = 0;
	await expect(unreadiness.supervisor.resetDocker()).rejects.toMatchObject({ phase: "readiness" });
	expect(unreadiness.calls).toEqual(["stop", "wipe", "spawn"]);
});

test("shutdown during a reset stops requesting replacements", async () => {
	const calls: string[] = [];
	let polls = 0;
	let supervisor!: DockerSupervisor;
	const runtime: ISupervisorRuntime = {
		reset: async () => void calls.push("wipe"),
		docker: () => {
			calls.push("spawn");
			return { done: new Promise<number>(() => {}), stop: async () => void calls.push("stop") };
		},
		forge: () => ({ done: new Promise<number>(() => {}), stop: async () => void calls.push("forge-stop") }),
		warn: vi.fn(),
		mounts: async () => [],
		isSymbolicLink: async () => false,
		ready: async () => false,
		sleep: async () => {
			if (++polls === 3) void supervisor.stop();
			await yieldToEventLoop();
		},
	};
	supervisor = new DockerSupervisor(runtime);
	await supervisor.start(vi.fn());
	calls.length = 0;
	await expect(supervisor.resetDocker()).rejects.toMatchObject({ phase: "shutdown" });
	const spawned = calls.filter((call) => call === "spawn").length;
	await supervisor.stop();
	expect(calls.filter((call) => call === "spawn")).toHaveLength(spawned);
	expect(calls.slice(-2)).toEqual(["forge-stop", "stop"]);
});

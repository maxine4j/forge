import { request, type IncomingMessage } from "node:http";

import * as files from "@forge/backend-infrastructure/file";
import { createLogger } from "@forge/backend-infrastructure/logger";
import { sleep } from "@forge/backend-infrastructure/sleep";

import { DOCKER_SOCKET } from "./docker/docker-command.ts";
import { applicationResetChannel, parseResetMessage } from "./docker/docker-reset-channel.ts";
import { dockerDataRoot, DockerRuntimeState, mountPoints } from "./docker/docker-runtime-state.ts";
import { DockerResetError, DockerSupervisor, type SupervisedProcess } from "./docker/docker-supervisor.ts";
import { supervisorProcess } from "./docker/supervisor-process.ts";
import { Lifecycle } from "./http/lifecycle.ts";
import { start } from "./start.ts";

const log = createLogger("ForgeProcess");
const lifecycle = new Lifecycle();
let stopping = false;
const stop = async (exitCode: number): Promise<void> => {
	if (exitCode) process.exitCode = exitCode;
	if (stopping) return;
	stopping = true;
	try {
		await lifecycle.shutdown();
	} catch (err) {
		process.exitCode = 1;
		log.error({ err }, "Forge cleanup failed");
	}
	process.exit(process.exitCode ?? exitCode);
};
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => {
		log.info({ signal }, "Forge stopping");
		void stop(0);
	});
for (const event of ["uncaughtException", "unhandledRejection"] as const)
	process.on(event, (err: unknown) => {
		log.fatal({ failure: err, event }, "Forge fatal failure");
		void stop(1);
	});
const options = process.argv.includes("--container-git-config") ? { containerGitConfig: "/run/forge/gitconfig" } : {};
/** True once the nested daemon answers a ping on its socket. */
const daemonReady = async (socketPath: string): Promise<boolean> => {
	const response = await new Promise<IncomingMessage | undefined>((resolve) => {
		const pending = request({ socketPath, path: "/_ping", method: "GET" }, (received) => {
			received.resume();
			resolve(received);
		});
		pending.setTimeout(2000, () => pending.destroy());
		pending.once("error", () => resolve(undefined));
		pending.end();
	});
	return response !== undefined;
};
const reportResetFailure = (ticketId: string, error: unknown) =>
	log.warn(
		{ ticketId, phase: error instanceof DockerResetError ? error.phase : undefined, err: error },
		"Nested Docker reset failed",
	);
/** Answers one application reset request only after the replacement daemon is serving. */
const answerResetRequest = (child: SupervisedProcess, supervisor: DockerSupervisor) => (value: unknown) => {
	const message = parseResetMessage(value);
	if (message?.type !== "docker-reset") return;
	void supervisor.resetDocker().then(
		() => {
			if (!child.send?.({ type: "docker-reset-complete", ticketId: message.ticketId }))
				log.warn({ ticketId: message.ticketId }, "Docker reset acknowledgement lost");
		},
		(error: unknown) => {
			reportResetFailure(message.ticketId, error);
			child.send?.({ type: "docker-reset-failed", ticketId: message.ticketId });
		},
	);
};
const launch = async () => {
	if (!process.argv.includes("--supervise-docker"))
		return start(
			lifecycle,
			typeof process.send === "function"
				? {
						...options,
						containerLifetime: options.containerGitConfig
							? process.env["FORGE_SUPERVISED_CONTAINER_LIFETIME"]
							: undefined,
						dockerReset: applicationResetChannel(
							(message) => void process.send?.(message),
							(handler) => {
								const listen = (value: unknown) => {
									const message = parseResetMessage(value);
									if (message) handler(message);
								};
								process.on("message", listen);
								return () => {
									process.off("message", listen);
								};
							},
						),
					}
				: options,
		);
	if (process.getuid?.() !== 0) throw new Error("Docker supervisor requires root");
	process.setgroups?.([]);
	// Tini launches this supervisor once. The supervisor launches one Forge child
	// and exits with it, so this startup cannot inherit a live Forge from this namespace.
	const containerLifetime =
		options.containerGitConfig && process.ppid === 1
			? await Promise.all([
					files.readFile("/proc/1/stat"),
					files.readFile("/proc/sys/kernel/random/boot_id"),
					files.stat("/proc/self/ns/pid"),
				])
					.then(([init, boot, namespace]) => {
						const started = /^1 \(tini\) [A-Z] (?:\S+ ){18}(\d+) /.exec(init ?? "")?.[1];
						const bootId = boot?.trim();
						if (started && bootId && /^[\da-f-]{36}$/.test(bootId))
							return `${bootId}:${namespace.ino}:${started}`;
						return undefined;
					})
					.catch(() => undefined)
			: undefined;
	const runtimeState = new DockerRuntimeState(files);
	const supervisor = new DockerSupervisor({
		reset: () => runtimeState.reset(),
		docker: () =>
			supervisorProcess(
				"dind",
				[
					"dockerd",
					"--config-file=/etc/forge-docker.json",
					"--host=unix:///run/forge/docker.sock",
					"--group=agent",
					`--data-root=${dockerDataRoot}`,
					"--exec-root=/run/forge-docker",
					"--pidfile=/run/forge-docker.pid",
					"--storage-driver=overlay2",
				],
				{},
				sleep,
			),
		forge: () => {
			const child = supervisorProcess(
				process.execPath,
				[process.argv[1]!, ...process.argv.slice(2).filter((arg) => arg !== "--supervise-docker")],
				{
					uid: 1000,
					gid: 1000,
					channel: true,
					env: { ...process.env, FORGE_SUPERVISED_CONTAINER_LIFETIME: containerLifetime },
				},
				sleep,
			);
			child.onMessage?.(answerResetRequest(child, supervisor));
			return child;
		},
		warn: (message) => log.warn(message),
		mounts: async () => mountPoints((await files.readFile("/proc/self/mountinfo")) ?? ""),
		isSymbolicLink: async (path) => {
			try {
				return (await files.lstat(path)).isSymbolicLink();
			} catch (error) {
				if (files.isFileError(error, "ENOENT")) return false;
				throw error;
			}
		},
		ready: () => daemonReady(DOCKER_SOCKET),
		sleep,
	});
	lifecycle.register(() => supervisor.stop());
	await supervisor.start((code) => {
		void stop(code);
	});
};
void launch().catch((err: unknown) => {
	log.fatal({ failure: err }, "Forge startup failed");
	void stop(1);
});

import { request, type IncomingMessage } from "node:http";

import * as files from "@forge/backend-infrastructure/file";
import { createLogger, createProcessLogs } from "@forge/backend-infrastructure/logger";
import { sleep } from "@forge/backend-infrastructure/sleep";

import { DOCKER_SOCKET } from "./docker/docker-command.ts";
import {
	applicationResetChannel,
	type DockerResetMessage,
	type DockerResetPhase,
	parseResetMessage,
} from "./docker/docker-reset-channel.ts";
import { dockerDataRoot, dockerDataRootUsage, DockerRuntimeState, mountPoints } from "./docker/docker-runtime-state.ts";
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
/** Failure phases cross the channel as the three reset stages; the raw error stays in the log. */
const resetStage = (error: unknown): DockerResetPhase => {
	const phase = error instanceof DockerResetError ? error.phase : undefined;
	if (phase === "wipe" || phase === "roots") return "wipe";
	if (phase === "readiness") return "restart";
	return "stop";
};
/** Raw failure diagnostics stay in the supervisor log. */
const reportResetFailure = (message: Extract<DockerResetMessage, { type: "docker-reset" }>, error: unknown) =>
	log.warn({ requestId: message.requestId, ticketId: message.ticketId, err: error }, "Nested Docker reset failed");
/** Answers one application reset request with progress and one terminal message per request ID. */
const answerResetRequest = (child: SupervisedProcess, supervisor: DockerSupervisor) => (value: unknown) => {
	const message = parseResetMessage(value);
	if (message?.type !== "docker-reset") return;
	const reply = (outgoing: DockerResetMessage) => {
		if (!child.send?.(outgoing))
			log.warn({ requestId: message.requestId, ticketId: message.ticketId }, "Docker reset acknowledgement lost");
	};
	void supervisor
		.resetDocker((phase) => reply({ type: "docker-reset-progress", requestId: message.requestId, phase }))
		.then(
			(reclaimedBytes) =>
				reply({
					type: "docker-reset-complete",
					requestId: message.requestId,
					ticketId: message.ticketId,
					reclaimedBytes,
				}),
			(error: unknown) => {
				reportResetFailure(message, error);
				reply({
					type: "docker-reset-failed",
					requestId: message.requestId,
					ticketId: message.ticketId,
					phase: resetStage(error),
				});
			},
		);
};
const launch = async () => {
	if (!process.argv.includes("--supervise-docker")) {
		const applicationOptions = { ...options, processLogs: createProcessLogs(process) };
		return start(
			lifecycle,
			typeof process.send === "function"
				? {
						...applicationOptions,
						containerLifetime: options.containerGitConfig
							? process.env["FORGE_SUPERVISED_CONTAINER_LIFETIME"]
							: undefined,
						dockerReset: applicationResetChannel(
							(message) => process.send?.(message) ?? false,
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
							(handler) => {
								const listen = () => handler();
								process.on("disconnect", listen);
								process.on("error", listen);
								return () => {
									process.off("disconnect", listen);
									process.off("error", listen);
								};
							},
						),
					}
				: applicationOptions,
		);
	}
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
		measure: () => dockerDataRootUsage(files),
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

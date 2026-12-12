import type { IDockerResetChannel } from "./docker/docker-reset-channel.ts";
import type { IGitRuntime } from "./repositories/git-transport.ts";
export interface StartOptions {
	/** Alternate composition tests can control the CLI boundary without changing HTTP/TLS policy. */
	git?: IGitRuntime;
	/** Identity file included by the container's system Git configuration. */
	containerGitConfig?: string;
	/** Kernel identity of the supervised container's PID namespace lifetime. */
	containerLifetime?: string;
	/** Private parent-child channel that requests nested Docker resets in supervised runs. */
	dockerReset?: IDockerResetChannel;
}

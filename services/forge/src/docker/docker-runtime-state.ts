export const dockerVolumeMount = "/var/lib/forge-dind";
export const dockerDataRoot = `${dockerVolumeMount}/docker`;

/** Directory roots the supervisor may delete recursively; never persistent Forge storage. */
export const dockerRuntimeRoots = [dockerDataRoot, "/run/forge-docker"] as const;

/** Mount points from a mount table, decoding the kernel's octal escapes. */
export const mountPoints = (content: string): string[] =>
	content
		.split("\n")
		.map((line) =>
			line
				.split(" ")
				.at(4)
				?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8))),
		)
		.filter((mount): mount is string => mount !== undefined);

export interface IDockerRuntimeFiles {
	rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
}

/** Startup disposal is limited to fixed Docker roots, never persistent Forge storage. */
export class DockerRuntimeState {
	constructor(private readonly files: IDockerRuntimeFiles) {}
	async reset(): Promise<void> {
		for (const path of [...dockerRuntimeRoots, "/run/forge-docker.pid", "/run/forge/docker.sock"])
			await this.files.rm(path, { recursive: true, force: true });
	}
}

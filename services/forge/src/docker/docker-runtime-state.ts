import { isFileError } from "@forge/backend-infrastructure/file";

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

/** The metadata the data-root measurement reads; the injected filesystem adapter satisfies it. */
export interface DockerEntryStat {
	blocks: number;
	ino: number;
	dev: number;
	isSymbolicLink(): boolean;
	isDirectory(): boolean;
}
export interface IDockerRuntimeFiles {
	rm(path: string, options: { recursive: boolean; force: boolean }): Promise<void>;
	/** Metadata for one path, without following a symbolic link. */
	lstat(path: string): Promise<DockerEntryStat>;
	/** Immediate child names of a directory. */
	readdir(path: string): Promise<string[]>;
}

/** Startup disposal is limited to fixed Docker roots, never persistent Forge storage. */
export class DockerRuntimeState {
	constructor(private readonly files: IDockerRuntimeFiles) {}
	async reset(): Promise<void> {
		for (const path of [...dockerRuntimeRoots, "/run/forge-docker.pid", "/run/forge/docker.sock"])
			await this.files.rm(path, { recursive: true, force: true });
	}
}

/**
 * Allocated bytes below the nested daemon's data root, counting each hard-linked inode once.
 * A missing root measures zero; an unreadable, unsafe or incomplete scan reports null.
 */
export const dockerDataRootUsage = async (files: IDockerRuntimeFiles): Promise<number | null> => {
	let root: DockerEntryStat;
	try {
		root = await files.lstat(dockerDataRoot);
	} catch (error) {
		// A missing data root holds no nested Docker storage; another failure hides the real total.
		return isFileError(error, "ENOENT") ? 0 : null;
	}
	if (root.isSymbolicLink() || !root.isDirectory()) return null;
	try {
		const counted = new Set<number>();
		const directories = [dockerDataRoot];
		let bytes = 0;
		while (directories.length) {
			const directory = directories.pop()!;
			for (const name of await files.readdir(directory)) {
				const entry = await files.lstat(`${directory}/${name}`);
				// Symlink targets and entries on another device live outside the tree this root owns.
				if (entry.isSymbolicLink() || entry.dev !== root.dev) continue;
				if (counted.has(entry.ino)) continue;
				counted.add(entry.ino);
				bytes += entry.blocks * 512;
				if (entry.isDirectory()) directories.push(`${directory}/${name}`);
			}
		}
		return bytes;
	} catch {
		return null;
	}
};

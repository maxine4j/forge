import { watch as watchFiles } from "node:fs";
import fs from "node:fs/promises";
import { format, parse, sep } from "node:path";

export type { Stats as FileStats, StatsFs as FilesystemStats } from "node:fs";

/** Recursive checkout notifications; watcher errors invalidate the consumer's state. */
export const watch = (path: string, changed: (path?: string) => void): (() => void) => {
	const watcher = watchFiles(path, { recursive: true }, (_event, file) => changed(file ?? undefined));
	watcher.on("error", () => changed());
	return () => watcher.close();
};

export interface FileWriteOptions {
	mode?: number;
	flag?: string;
}
export type FileWriter = (path: string, data: string | Uint8Array, options?: FileWriteOptions) => Promise<void>;
export const writeFile: FileWriter = async (path, data, options) => {
	await fs.writeFile(path, data, options);
};

export type FileReader = (path: string) => Promise<string | undefined>;
export const readFile: FileReader = async (path: string) => {
	try {
		return await fs.readFile(path, "utf-8");
	} catch (error) {
		if (isFileError(error, "ENOENT")) return undefined;
		throw error;
	}
};

/** Raw adapter failures stay inside clients/stores, which sanitize their public errors. */
export const isFileError = (error: unknown, code: string): boolean =>
	typeof error === "object" && error !== null && "code" in error && error.code === code;

export const readFileBytes = (path: string): Promise<Buffer> => fs.readFile(path);
export async function* readLines(path: string): AsyncIterable<string> {
	const handle = await fs.open(path, "r");
	try {
		yield* handle.readLines();
	} finally {
		await handle.close();
	}
}
export const mkdir = async (path: string, options?: { recursive?: boolean; mode?: number }): Promise<void> => {
	await fs.mkdir(path, options);
};
export const { stat, lstat, statfs, realpath, rename, rm, mkdtemp, readdir, chmod, symlink } = fs;

export interface AtomicFileWriteOptions {
	mode?: number;
	/** Apply the requested mode before publishing, independently of the process umask. */
	exactMode?: boolean;
}
export type AtomicFileWriter = (
	path: string,
	data: string | Uint8Array,
	options?: AtomicFileWriteOptions,
) => Promise<void>;

export const createAtomicFileWriter =
	(files: Pick<typeof fs, "mkdtemp" | "writeFile" | "chmod" | "rename" | "rm">): AtomicFileWriter =>
	async (path, data, options) => {
		const directory = await files.mkdtemp(format({ ...parse(path), base: ".forge-write-" }));
		const temporary = `${directory}${sep}file`;
		const mode = options?.mode ?? 0o600;
		try {
			await files.writeFile(temporary, data, { flag: "wx", mode: options?.exactMode ? 0o600 : mode });
			if (options?.exactMode) await files.chmod(temporary, mode);
			await files.rename(temporary, path);
		} finally {
			// Preserve the result of the rename or the original publication error.
			await files.rm(directory, { recursive: true, force: true }).catch(() => {});
		}
	};

/** Replaces a file atomically using a private staging directory. The parent must exist. */
export const atomicWriteFile = createAtomicFileWriter(fs);

/** Existing files are never overwritten; false means another creator already owns the path. */
export const createFileIfMissing = async (
	path: string,
	data: string | Uint8Array,
	options?: { mode?: number },
): Promise<boolean> => {
	try {
		await fs.writeFile(path, data, { flag: "wx", mode: options?.mode ?? 0o600 });
		return true;
	} catch (error) {
		if (isFileError(error, "EEXIST")) return false;
		throw error;
	}
};

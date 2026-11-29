import { isAbsolute, join, relative } from "node:path";

import { isFileError, type FileStats, type FilesystemStats } from "@forge/backend-infrastructure/file";
import { workspaceIdSchema } from "@forge/contracts";
import type { DiskEntry, DiskUsage } from "@forge/contracts/settings";

const caches = [
	["playwright", "Playwright browsers", ".cache/ms-playwright"],
	["pnpm", "pnpm store", ".local/share/pnpm/store"],
	["pnpm-cache", "pnpm cache", ".cache/pnpm"],
	["npm", "npm download cache", ".npm/_cacache"],
	["node", "Node download cache", ".cache/node"],
	["node-gyp", "node-gyp cache", ".cache/node-gyp"],
] as const;
const protectedData = [
	["codex-sessions", "Codex session history", ["codex/sessions", "codex/archived_sessions"]],
	["codex-cache", "Codex caches and scratch files", ["codex/cache", "codex/.tmp", "codex/tmp"]],
	["codex-other", "Codex plugins and shell snapshots", ["codex/plugins", "codex/shell_snapshots"]],
	["repositories", "Git repositories", ["repositories"]],
	["database", "Forge database", ["forge.sqlite", "forge.sqlite-wal", "forge.sqlite-shm"]],
] as const;
const directories = { worktree: "worktrees", artifact: "artifacts" } as const;
type ResourceKind = keyof typeof directories;
type FileReader = (path: string) => Promise<string | undefined>;
interface IStorageFiles {
	lstat(path: string): Promise<FileStats>;
	statfs(path: string): Promise<FilesystemStats>;
	realpath(path: string): Promise<string>;
	readdir(path: string): Promise<string[]>;
	readFile: FileReader;
	rm(path: string, options: { recursive: true; force: true }): Promise<void>;
}
export interface IDiskFiles {
	entries(kind: ResourceKind): Promise<string[]>;
	claim(id: string): Promise<string | undefined>;
	hasCache(id: string): boolean;
	isBound(kind: ResourceKind | "cache", id: string, sources: readonly string[]): boolean;
	fixed(): Promise<DiskEntry[]>;
	filesystem(): Promise<DiskUsage["filesystem"]>;
	size(kind: ResourceKind, id: string): Promise<number | null>;
	verifyWorktreeRemoval(id: string): Promise<void>;
	remove(kind: "artifact" | "cache", id: string): Promise<boolean>;
}

export class DiskFiles implements IDiskFiles {
	constructor(
		private readonly root: string,
		private readonly files: IStorageFiles,
	) {}

	async entries(kind: ResourceKind): Promise<string[]> {
		const path = await this.path(directories[kind]);
		if (!path || !(await this.files.lstat(path)).isDirectory()) return [];
		const entries: string[] = [];
		for (const name of await this.files.readdir(path)) {
			if (!workspaceIdSchema.safeParse(name).success) continue;
			const meta = await this.metadata(join(path, name));
			if (meta?.isDirectory()) entries.push(name);
		}
		return entries;
	}
	async claim(id: string): Promise<string | undefined> {
		const path = await this.path(join("worktrees", `.${workspaceIdSchema.parse(id)}.claim`));
		if (!path || !(await this.files.lstat(path)).isFile()) return undefined;
		return this.files.readFile(path);
	}
	hasCache(id: string): boolean {
		return caches.some(([key]) => key === id);
	}
	isBound(kind: ResourceKind | "cache", id: string, sources: readonly string[]): boolean {
		const location =
			kind === "cache"
				? caches.find(([key]) => key === id)?.at(2)
				: join(directories[kind], workspaceIdSchema.parse(id));
		if (!location) return false;
		const path = join(this.root, location);
		const contains = (parent: string, child: string) => {
			const difference = relative(parent, child);
			return (
				difference === "" || (difference !== ".." && !difference.startsWith("../") && !isAbsolute(difference))
			);
		};
		return sources.some((source) => isAbsolute(source) && (contains(source, path) || contains(path, source)));
	}
	async fixed(): Promise<DiskEntry[]> {
		const result: DiskEntry[] = [];
		for (const [id, label, location] of caches) {
			const bytes = await this.measure([location]);
			result.push({ kind: "cache", id, label, bytes, status: "shared", canDelete: bytes !== null && bytes > 0 });
		}
		for (const [id, label, paths] of protectedData) {
			result.push({
				kind: "data",
				id,
				label,
				bytes: await this.measure(paths),
				status: "protected",
				canDelete: false,
			});
		}
		return result;
	}
	async filesystem(): Promise<DiskUsage["filesystem"]> {
		try {
			const stats = await this.files.statfs(this.root);
			return { total: stats.blocks * stats.bsize, available: stats.bavail * stats.bsize };
		} catch {
			return null;
		}
	}
	async size(kind: ResourceKind, id: string): Promise<number | null> {
		return this.measure([join(directories[kind], workspaceIdSchema.parse(id))]);
	}
	async verifyWorktreeRemoval(id: string): Promise<void> {
		const path = await this.path(join(directories.worktree, workspaceIdSchema.parse(id)));
		if (path) await this.verifyRemoval(path);
	}
	async remove(kind: "artifact" | "cache", id: string): Promise<boolean> {
		const location =
			kind === "artifact"
				? join(directories.artifact, workspaceIdSchema.parse(id))
				: caches.find(([key]) => key === id)?.at(2);
		if (!location) throw new Error("Unknown disk cleanup target");
		const path = await this.path(location);
		if (!path) return false;
		await this.verifyRemoval(path);
		await this.files.rm(path, { recursive: true, force: true });
		return true;
	}
	private async verifyRemoval(path: string): Promise<void> {
		const root = await this.files.lstat(path);
		if (!root.isDirectory() || root.dev !== (await this.files.lstat(this.root)).dev)
			throw new Error("Expected directory on the Forge filesystem");
		const canonical = await this.files.realpath(path);
		const mounts = await this.files.readFile("/proc/self/mountinfo");
		for (const line of mounts?.split("\n") ?? []) {
			const mount = line
				.split(" ")
				.at(4)
				?.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
			if (mount === canonical || mount?.startsWith(`${canonical}/`)) throw new Error("Mounted storage");
		}
	}
	private async measure(paths: readonly string[]): Promise<number | null> {
		try {
			const seen = new Set<string>();
			let bytes = 0;
			for (const location of paths) {
				const path = await this.path(location);
				if (path) bytes += await this.walk(path, seen, (await this.files.lstat(path)).dev);
			}
			return bytes;
		} catch {
			return null;
		}
	}
	private async walk(path: string, seen: Set<string>, device: number): Promise<number> {
		const meta = await this.metadata(path);
		if (!meta || meta.dev !== device) return 0;
		if (!meta.isDirectory() && meta.nlink > 1) {
			const key = `${meta.dev}:${meta.ino}`;
			if (seen.has(key)) return 0;
			seen.add(key);
		}
		let bytes = meta.blocks * 512;
		if (meta.isDirectory()) {
			const children = await this.files.readdir(path).catch((error: unknown) => {
				if (isFileError(error, "ENOENT")) return [];
				throw error;
			});
			for (const name of children) bytes += await this.walk(join(path, name), seen, device);
		}
		return bytes;
	}
	private async path(location: string): Promise<string | undefined> {
		let path = this.root;
		const segments = location.split("/");
		for (const [index, segment] of segments.entries()) {
			path = join(path, segment);
			const meta = await this.metadata(path);
			if (!meta) return undefined;
			if (meta.isSymbolicLink() || (index < segments.length - 1 && !meta.isDirectory()))
				throw new Error("Unexpected storage path");
		}
		return path;
	}
	private async metadata(path: string): Promise<FileStats | undefined> {
		try {
			return await this.files.lstat(path);
		} catch (error) {
			if (isFileError(error, "ENOENT")) return undefined;
			throw error;
		}
	}
}

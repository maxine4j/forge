import { tmpdir } from "node:os";
import { join } from "node:path";

import { isFileError, type lstat, type mkdtemp, type rm } from "@forge/backend-infrastructure/file";

import { GitError, type IGitAlternateIndexTransport } from "../repositories/git-transport.ts";

export interface RemoteTestOverlayFile {
	path: string;
	content: string;
}

export interface CapturedRemoteTestSnapshot {
	commitSha: string;
	ref: string;
}

type SnapshotFiles = { lstat: typeof lstat; mkdtemp: typeof mkdtemp; rm: typeof rm };

function snapshotRef(jobId: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(jobId)) throw new Error("Invalid remote test job ID.");
	return `refs/forge/remote-tests/${jobId}`;
}

// Git uses NUL-delimited paths. Latin-1 lets us inspect records without losing non-UTF-8 path bytes.
function indexRecords(output: Buffer): string[] {
	return output.toString("latin1").split("\0").slice(0, -1);
}

function pathsOverlap(first: string, second: string): boolean {
	return first === second || first.startsWith(`${second}/`) || second.startsWith(`${first}/`);
}

export class RemoteTestSnapshot {
	constructor(
		private readonly git: IGitAlternateIndexTransport,
		private readonly files: SnapshotFiles,
		private readonly temporaryDirectory = tmpdir(),
	) {}

	/** Captures the index and working files during the call. Concurrent editors can still change the files. */
	async capture(
		worktreePath: string,
		jobId: string,
		overlay: readonly RemoteTestOverlayFile[],
	): Promise<CapturedRemoteTestSnapshot> {
		const ref = snapshotRef(jobId);
		const context = ["-C", worktreePath, "-c", "core.fsmonitor=false"];
		if ((await this.git.run([...context, "rev-parse", "--show-prefix"])).trim() !== "") {
			throw new Error("Capture must start at the root of the managed worktree.");
		}
		const parent = (
			await this.git.run([...context, "rev-parse", "--verify", "HEAD^{commit}"]).catch((cause: unknown) => {
				throw new Error("The managed worktree needs a HEAD commit before it can be captured.", { cause });
			})
		).trim();
		const sparse = await this.git.run([
			...context,
			"config",
			"--type=bool",
			"--default=false",
			"--get",
			"core.sparseCheckout",
		]);
		const entries = indexRecords(await this.git.runBytes([...context, "ls-files", "-v", "--stage", "-z"]));
		if (sparse.trim() === "true" || entries.some((entry) => /^[Ss] /u.test(entry))) {
			throw new Error(
				"Sparse worktrees are unsupported. Disable sparse checkout and clear skip-worktree entries before retrying.",
			);
		}
		if (entries.some((entry) => !entry.slice(0, entry.indexOf("\t")).endsWith(" 0"))) {
			throw new Error(
				"The worktree index has unmerged entries. Resolve and stage the conflicts before retrying.",
			);
		}
		const parentModes = await this.git.runBytes([
			...context,
			"ls-tree",
			"-r",
			"-z",
			"--format=%(objectmode)",
			parent,
		]);
		if (
			entries.some((entry) => entry.slice(2).startsWith("160000 "))
			|| indexRecords(parentModes).includes("160000")
		) {
			throw new Error("Submodules are unsupported. Use a worktree whose commit and index contain no submodules.");
		}

		const temporary = await this.files.mkdtemp(join(this.temporaryDirectory, "forge-remote-test-"));
		let tree: string;
		try {
			const indexPath = join(temporary, "index");
			const run = (args: string[], input?: string | Buffer) =>
				this.git.runWithIndex(
					indexPath,
					[...context, "-c", "core.splitIndex=false", "-c", "core.ignoreStat=false", ...args],
					input,
				);
			// Seed the entries without copying stat data or assume-unchanged flags. Git must read the working files.
			if (entries.length > 0) {
				await run(
					["update-index", "-z", "--index-info"],
					Buffer.from(entries.map((entry) => `${entry.slice(2)}\0`).join(""), "latin1"),
				);
			}
			await run(["add", "--all"]).catch((cause: unknown) => {
				throw new Error(
					"Git could not stage the snapshot. Check for unreadable files or embedded Git repositories and retry.",
					{ cause },
				);
			});
			const staged = indexRecords(await run(["ls-files", "--stage", "-z"]));
			if (staged.some((entry) => entry.startsWith("160000 "))) {
				throw new Error(
					"Embedded Git repositories are unsupported. Move them outside the worktree or ignore them before retrying.",
				);
			}
			const paths = staged.map((entry) => entry.slice(entry.indexOf("\t") + 1));
			await this.checkEmbeddedRepositories(worktreePath, paths);
			await this.checkOverlay(worktreePath, paths, overlay);
			for (const file of overlay) {
				const blob = (await run(["hash-object", "-w", "--stdin"], file.content)).toString("ascii").trim();
				await run(["update-index", "--add", "--cacheinfo", `100644,${blob},${file.path}`]);
			}
			tree = (await run(["write-tree"])).toString("ascii").trim();
		} finally {
			await this.files.rm(temporary, { recursive: true, force: true });
		}

		const commitSha = (
			await this.git.run([
				...context,
				"-c",
				"user.name=Forge",
				"-c",
				"user.email=forge@localhost",
				"-c",
				"commit.gpgSign=false",
				"commit-tree",
				tree,
				"-p",
				parent,
				"-m",
				"Forge remote test snapshot",
			])
		).trim();
		await this.git.run([...context, "update-ref", "--stdin"], `option no-deref\ncreate ${ref} ${commitSha}\n`);
		return { commitSha, ref };
	}

	/** Deletes the local anchor if it still identifies this snapshot. */
	async cleanup(worktreePath: string, jobId: string, commitSha: string): Promise<void> {
		const ref = snapshotRef(jobId);
		if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commitSha) || /^0+$/u.test(commitSha)) {
			throw new Error("Invalid remote test snapshot commit.");
		}
		try {
			await this.git.run(["-C", worktreePath, "update-ref", "--no-deref", "-d", ref, commitSha]);
		} catch (cause) {
			try {
				await this.git.run(["-C", worktreePath, "show-ref", "--exists", ref]);
			} catch (error) {
				if (error instanceof GitError && error.exitCode === 2) return;
			}
			throw cause;
		}
	}

	private async checkEmbeddedRepositories(worktreePath: string, paths: readonly string[]): Promise<void> {
		const checked = new Set<string>();
		for (const path of paths) {
			for (let slash = path.lastIndexOf("/"); slash >= 0; slash = path.lastIndexOf("/", slash - 1)) {
				const directory = path.slice(0, slash);
				if (checked.has(directory)) break;
				checked.add(directory);
				const marker = Buffer.concat([
					Buffer.from(`${worktreePath}/`),
					Buffer.from(`${directory}/.git`, "latin1"),
				]);
				if (await this.statIfPresent(marker)) {
					throw new Error(
						"Embedded Git repositories are unsupported. Move them outside the worktree or untrack and ignore them before retrying.",
					);
				}
			}
		}
	}

	private async checkOverlay(
		worktreePath: string,
		paths: readonly string[],
		overlay: readonly RemoteTestOverlayFile[],
	): Promise<void> {
		const generated: string[] = [];
		for (const { path } of overlay) {
			const parts = path.split("/");
			if (
				// oxlint-disable-next-line eslint/no-control-regex
				/[\\\x00-\x1f\x7f]/u.test(path)
				|| parts.some((part) => !part || /^\.{1,2}$/u.test(part) || /^\.git$/iu.test(part))
			) {
				throw new Error("Invalid generated snapshot path.");
			}
			const bytes = Buffer.from(path).toString("latin1");
			if (
				paths.some((existing) => pathsOverlap(existing, bytes))
				|| generated.some((existing) => pathsOverlap(existing, bytes))
			) {
				throw new Error(`Generated snapshot path collides with an existing path: ${path}`);
			}
			let current = worktreePath;
			for (const [index, part] of parts.entries()) {
				current = join(current, part);
				const stat = await this.statIfPresent(current);
				if (!stat) break;
				if (index === parts.length - 1 || !stat.isDirectory()) {
					throw new Error(`Generated snapshot path collides with an existing path: ${path}`);
				}
			}
			generated.push(bytes);
		}
	}

	private async statIfPresent(path: string | Buffer) {
		try {
			return await this.files.lstat(path);
		} catch (error) {
			if (isFileError(error, "ENOENT") || isFileError(error, "ENOTDIR")) return undefined;
			throw error;
		}
	}
}

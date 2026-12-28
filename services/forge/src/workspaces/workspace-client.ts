import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";

import { isFileError } from "@forge/backend-infrastructure/file";
import {
	filePathSchema,
	gitShaSchema,
	treePathSchema,
	workspaceSchema,
	type CreateWorkspaceFile,
	type SaveWorkspaceFile,
	type WorkspaceFile,
	type WorkspaceTree,
} from "@forge/contracts";
import type { TicketCheckpoint } from "@forge/contracts/tickets";

import type { IGitTransport } from "../repositories/git-transport.ts";
import type { IRepositoryClient } from "../repositories/repository-client.ts";
import { TicketError } from "../tickets/errors.ts";
import { WorkspaceError, WorktreeRecoveryError } from "./errors.ts";
import type { IWorkspaceFiles, WorkspaceRecord } from "./types.ts";

export interface IWorkspaceClient {
	/** Preceded by durable SQLite intent. Idempotent; never resets a branch or deletes data. */
	prepare(record: WorkspaceRecord): Promise<string>;
	verify(record: WorkspaceRecord, requireIdle?: boolean): Promise<void>;
	/** Removes a clean owned checkout and its branch only after the recorded squash commit is on main. */
	removeMerged(
		record: WorkspaceRecord,
		candidate: string,
		merged?: string,
		preserveLocalFiles?: boolean,
	): Promise<void>;
	/** Discards owned ticket work after confirmed agent settlement and clears empty claims from incomplete allocations. */
	removeAbandoned(record: WorkspaceRecord): Promise<void>;
	/** Verified internal runtime path; never a public response field. */
	location(record: WorkspaceRecord, requireIdle?: boolean): Promise<string>;
	recoverTicketCheckout?(record: WorkspaceRecord): Promise<string>;
	head(record: WorkspaceRecord): Promise<string>;
	tree(record: WorkspaceRecord, path: string): Promise<WorkspaceTree>;
	read(record: WorkspaceRecord, path: string): Promise<WorkspaceFile>;
	createFile(record: WorkspaceRecord, input: CreateWorkspaceFile): Promise<WorkspaceFile>;
	saveFile(record: WorkspaceRecord, input: SaveWorkspaceFile): Promise<WorkspaceFile>;
	stage(record: WorkspaceRecord, paths: string[], unstage: boolean): Promise<void>;
	commit(record: WorkspaceRecord, message: string, expectedHead: string): Promise<string>;
	checkpoint(record: WorkspaceRecord, message: string): Promise<TicketCheckpoint>;
	assertGitIdle(path: string): Promise<void>;
	repositoryLocation(record: WorkspaceRecord): Promise<string>;
	checkoutExists?(record: WorkspaceRecord): Promise<boolean>;
	ticketCheckout?(record: WorkspaceRecord): Promise<string>;
}
export class WorkspaceClient implements IWorkspaceClient {
	constructor(
		private readonly dataDirectory: string,
		private readonly files: IWorkspaceFiles,
		private readonly git: IGitTransport,
		private readonly repositories: IRepositoryClient,
		private readonly releaseWorktree?: (path: string) => Promise<void>,
		private readonly withWorktreeReleased?: (path: string, operation: () => Promise<void>) => Promise<void>,
	) {}
	async prepare(record: WorkspaceRecord): Promise<string> {
		return this.boundary(async () => {
			this.validateRecord(record);
			await this.repositories.verify(record.projectId);
			const root = join(this.dataDirectory, "worktrees");
			await this.files.mkdir(root, { recursive: true, mode: 0o700 });
			await this.requireDirectory(root);
			await this.files.chmod(root, 0o700);
			const path = this.path(record);
			const claim = this.claim(record);
			if (!(await this.exists(claim))) {
				if (await this.exists(path)) throw new Error("Unclaimed worktree");
				if (
					(
						await this.git.run([
							"-C",
							this.repository(record),
							"for-each-ref",
							"--format=%(refname)",
							`refs/heads/${record.branch}`,
						])
					).trim()
				)
					throw new Error("Unclaimed workspace branch");
				await this.files.createFileIfMissing(claim, this.identity(record));
			}
			await this.requireClaim(record);
			if (await this.exists(path)) {
				await this.verify(record);
				return this.base(record);
			}
			let startingCommit =
				record.baseSha
				?? (
					await this.git.run([
						"-C",
						this.repository(record),
						"for-each-ref",
						"--format=%(objectname)",
						"refs/heads/main",
					])
				).trim();
			if (!startingCommit) {
				const branches = await this.git.run([
					"-C",
					this.repository(record),
					"for-each-ref",
					"--format=%(refname)",
					"refs/",
				]);
				if (branches.trim()) throw new Error("Nonempty repository has no main branch");
				const tree = (
					await this.git.run(["-C", this.repository(record), "hash-object", "-w", "-t", "tree", "/dev/null"])
				).trim();
				startingCommit = (
					await this.git.run([
						"-C",
						this.repository(record),
						"-c",
						"user.name=Forge",
						"-c",
						"user.email=forge@localhost",
						"commit-tree",
						tree,
						"-m",
						"Initialize project",
					])
				).trim();
				gitShaSchema.parse(startingCommit);
				await this.git.run([
					"-C",
					this.repository(record),
					"update-ref",
					"refs/heads/main",
					startingCommit,
					"0".repeat(40),
				]);
			}
			gitShaSchema.parse(startingCommit);
			await this.files.createFileIfMissing(this.baseMarker(record), startingCommit);
			const base = await this.base(record);
			const existing = (
				await this.git.run([
					"-C",
					this.repository(record),
					"for-each-ref",
					"--format=%(refname)",
					`refs/heads/${record.branch}`,
				])
			).trim();
			await this.git.run([
				"-C",
				this.repository(record),
				"worktree",
				"add",
				"--lock",
				"--reason",
				`Forge workspace ${record.id}`,
				...(existing ? [path, record.branch] : ["-b", record.branch, path, base]),
			]);
			await this.files.chmod(path, 0o700);
			await this.verify(record);
			return this.base(record);
		});
	}
	async verify(record: WorkspaceRecord, requireIdle = false): Promise<void> {
		await this.boundary(async () => {
			await this.verifyOwnership(record);
			if (requireIdle) await this.assertGitIdle(this.path(record));
			const branch = await this.currentBranch(record);
			if (branch !== `refs/heads/${record.branch}`) throw new Error("Worktree identity changed");
		});
	}
	private async verifyOwnership(record: WorkspaceRecord): Promise<void> {
		this.validateRecord(record);
		await this.repositories.verify(record.projectId);
		await this.requireDirectory(join(this.dataDirectory, "worktrees"));
		await this.requireClaim(record);
		await this.base(record);
		const path = this.path(record);
		await this.requireDirectory(path);
		const metadata = await this.files.lstat(join(path, ".git"));
		if (!metadata.isFile() || metadata.isSymbolicLink()) throw new Error("Not an owned linked worktree");
		const common = (
			await this.git.run(["-C", path, "rev-parse", "--path-format=absolute", "--git-common-dir"])
		).trim();
		if (resolve(common) !== (await this.files.realpath(this.repository(record))))
			throw new Error("Worktree repository changed");
	}
	async recoverTicketCheckout(record: WorkspaceRecord): Promise<string> {
		return this.boundary(async () => {
			await this.verifyOwnership(record);
			const path = this.path(record);
			const git = (...args: string[]) => this.git.run(["--no-optional-locks", "-C", path, ...args]);
			const branch = `refs/heads/${record.branch}`;
			const attached = (await git("rev-parse", "--symbolic-full-name", "HEAD")).trim();
			if (attached === branch) return path;
			if (attached !== "HEAD")
				throw new WorktreeRecoveryError(
					"The task worktree is attached to a different branch. Reattach the task branch.",
				);
			try {
				await this.assertGitIdle(path);
			} catch (cause) {
				if (!(cause instanceof TicketError)) throw cause;
				throw new WorktreeRecoveryError("A Git operation is in progress. Finish or abort it before retrying.", {
					cause,
				});
			}
			const registeredPath = await this.files.realpath(path);
			const gitDir = (await git("rev-parse", "--absolute-git-dir")).trim();
			const backlink = (await this.files.readFile(join(gitDir, "gitdir")))?.trim();
			if (!backlink || resolve(gitDir, backlink) !== join(registeredPath, ".git"))
				throw new WorktreeRecoveryError("The repository links this Git metadata to a different checkout.");
			const worktrees = (await git("worktree", "list", "--porcelain", "-z"))
				.split("\0\0")
				.map((entry) => entry.split("\0"));
			if (!worktrees.some(([entry]) => entry === `worktree ${registeredPath}` || entry === `worktree ${path}`))
				throw new WorktreeRecoveryError(
					"The task checkout is missing from the repository’s linked worktree list.",
				);
			const refs = await git("for-each-ref", "--format=%(refname)%00%(objectname)%00%(worktreepath)", branch);
			const tip = refs
				.split("\n")
				.map((line) => line.split("\0"))
				.find(([ref]) => ref === branch);
			if (!tip)
				throw new WorktreeRecoveryError("The task branch is missing. Restore the branch before retrying.");
			if (tip[2] || worktrees.some((entry) => entry.includes(`branch ${branch}`)))
				throw new WorktreeRecoveryError(
					"The task branch is checked out elsewhere. Release it before retrying.",
				);
			const head = gitShaSchema.parse((await git("rev-parse", "--verify", "HEAD")).trim());
			if (head !== tip[1])
				throw new WorktreeRecoveryError(
					"Detached HEAD differs from the task branch tip. Review both commits before reattaching the task branch.",
				);
			if ((await git("status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none")).trim())
				throw new WorktreeRecoveryError(
					"The detached task worktree has local changes. Preserve them before reattaching the task branch.",
				);
			// Compare both refs in one transaction, and change only HEAD. Checkout hooks,
			// index refreshes and file updates are unnecessary at this exact commit.
			try {
				await this.git.run(
					["-C", path, "update-ref", "--stdin"],
					`start\nverify ${branch} ${head}\nsymref-update HEAD ${branch} oid ${head}\nprepare\ncommit\n`,
				);
			} catch (cause) {
				throw new WorktreeRecoveryError(
					"Git could not reattach HEAD. Check whether HEAD or the task branch changed or is locked, then retry.",
					{ cause },
				);
			}
			return path;
		});
	}
	async location(record: WorkspaceRecord, requireIdle = false): Promise<string> {
		await this.verify(record, requireIdle);
		return this.path(record);
	}
	async repositoryLocation(record: WorkspaceRecord): Promise<string> {
		this.validateRecord(record);
		await this.repositories.verify(record.projectId);
		return this.repository(record);
	}
	async checkoutExists(record: WorkspaceRecord): Promise<boolean> {
		this.validateRecord(record);
		return this.exists(this.path(record));
	}
	async ticketCheckout(record: WorkspaceRecord): Promise<string> {
		const path = await this.location(record);
		const branch = (await this.git.run(["--no-optional-locks", "-C", path, "symbolic-ref", "-q", "HEAD"])).trim();
		if (branch !== `refs/heads/${record.branch}`) throw new Error("Worktree is not attached to its branch");
		return path;
	}
	async assertGitIdle(path: string): Promise<void> {
		const gitDir = (await this.git.run(["-C", path, "rev-parse", "--absolute-git-dir"])).trim();
		const markers = [
			"MERGE_HEAD",
			"rebase-merge",
			"rebase-apply",
			"CHERRY_PICK_HEAD",
			"REVERT_HEAD",
			"sequencer",
			"BISECT_START",
		];
		if (
			(await Promise.all(markers.map((marker) => this.exists(join(gitDir, marker))))).some(Boolean)
			|| (await this.git.run(["-C", path, "ls-files", "--unmerged", "-z"]))
		)
			throw new TicketError("ticket-git-in-progress");
	}
	async checkpoint(record: WorkspaceRecord, message: string): Promise<TicketCheckpoint> {
		const path = this.path(record);
		const branch = `refs/heads/${record.branch}`;
		const git = (...args: string[]) => this.git.run(["-C", path, ...args]);
		await this.verify(record, true);
		const assertAttached = async () => {
			if ((await git("rev-parse", "--symbolic-full-name", "HEAD")).trim() !== branch)
				throw new TicketError("ticket-ref-changed");
		};
		await assertAttached();
		const head = gitShaSchema.parse((await git("rev-parse", "--verify", branch)).trim());
		await git("add", "-A");
		const tree = (await git("write-tree")).trim();
		await this.assertGitIdle(path);
		await assertAttached();
		if (tree === (await git("rev-parse", `${head}^{tree}`)).trim()) {
			if ((await git("rev-parse", "--verify", branch)).trim() !== head)
				throw new TicketError("ticket-ref-changed");
			return { outcome: "unchanged", sha: head };
		}
		const sha = await this.writeCommit(record, message, head, tree).catch((cause: unknown) => {
			if (cause instanceof WorkspaceError && cause.code === "workspace-conflict")
				throw new TicketError("ticket-ref-changed", { cause });
			throw cause;
		});
		return { outcome: "committed", sha };
	}
	async removeMerged(
		record: WorkspaceRecord,
		candidate: string,
		merged?: string,
		preserveLocalFiles = false,
	): Promise<void> {
		return this.removeOwned(record, candidate, merged, preserveLocalFiles);
	}
	async removeAbandoned(record: WorkspaceRecord): Promise<void> {
		return this.removeOwned(record);
	}
	/** Explicit storage cleanup discards the checkout while preserving its branch and recovery markers. */
	async purgeCheckout(record: WorkspaceRecord): Promise<void> {
		await this.boundary(async () => {
			await this.verify(record, true);
			const path = await this.files.realpath(this.path(record));
			const remove = async () => {
				await this.verify(record, true);
				await this.git.run(["-C", this.repository(record), "worktree", "remove", "--force", "--force", path]);
			};
			if (this.withWorktreeReleased) await this.withWorktreeReleased(path, remove);
			else await remove();
		});
	}
	private async removeOwned(
		record: WorkspaceRecord,
		candidate?: string,
		merged?: string,
		preserveLocalFiles = false,
	): Promise<void> {
		await this.boundary(async () => {
			this.validateRecord(record);
			if (candidate !== undefined) gitShaSchema.parse(candidate);
			if (merged !== undefined) gitShaSchema.parse(merged);
			await this.repositories.verify(record.projectId);
			const repo = ["-C", this.repository(record)];
			const branch = `refs/heads/${record.branch}`;
			const refs = await this.git.run([...repo, "for-each-ref", "--format=%(refname) %(objectname)", branch]);
			const tip = refs
				.split("\n")
				.find((line) => line.startsWith(`${branch} `))
				?.slice(branch.length + 1);
			const path = this.path(record);
			const claim = this.claim(record);
			const root = dirname(path);
			const rootExists = await this.exists(root);
			if (!rootExists && !candidate) {
				if (tip) throw new Error("Missing workspace ownership");
				return;
			}
			if (rootExists) await this.requireDirectory(root);
			const registeredPath = rootExists ? join(await this.files.realpath(root), record.id) : path;
			const worktrees = await this.git.run([...repo, "worktree", "list", "--porcelain", "-z"]);
			const entries = worktrees.split("\0\0").map((entry) => entry.split("\0"));
			const entry = entries.find(
				([first]) => first === `worktree ${path}` || first === `worktree ${registeredPath}`,
			);
			if (entries.some((other) => other !== entry && other.includes(`branch ${branch}`)))
				throw new Error("Merged workspace branch is checked out elsewhere");
			const exists = await this.exists(path);
			if (!candidate && !tip && !entry && !exists) {
				if (!(await this.exists(claim))) return;
				const meta = await this.files.lstat(claim);
				// A failed exclusive write can leave an empty claim before Git allocation begins.
				if (
					meta.isFile()
					&& meta.size === 0
					&& !record.baseSha
					&& !(await this.exists(this.baseMarker(record)))
				) {
					await this.files.rm(claim, { force: true });
					return;
				}
			}
			// The persisted workspace identifies the branch. Deleting files requires
			// the linked checkout, its ownership markers and the usual Git checks.
			if (!candidate || (entry && exists)) {
				await this.requireClaim(record);
				if (candidate) await this.base(record);
			}
			if (candidate && !entry && !tip) return;
			if (candidate && tip && tip !== candidate) throw new Error("Merged workspace branch changed");
			const main = candidate
				? gitShaSchema.parse((await this.git.run([...repo, "rev-parse", "refs/heads/main"])).trim())
				: undefined;
			// A squash merge replaces the branch tip on main, so only the recorded squash commit proves the merge.
			if (candidate && main)
				await this.git.run([...repo, "merge-base", "--is-ancestor", merged ?? candidate, main]);

			if (entry) {
				if (
					!tip
					|| (candidate
						? !entry.includes(`branch ${branch}`) || !entry.includes(`HEAD ${candidate}`)
						: !exists && !entry.includes(`branch ${branch}`))
				)
					throw new Error("Merged worktree identity changed");
				const checkCheckout = async () => {
					await this.verify(record, preserveLocalFiles);
					if (
						candidate
						&& (
							await this.git.run([
								"-C",
								path,
								"status",
								"--porcelain",
								"--untracked-files=all",
								...(preserveLocalFiles ? ["--ignored"] : []),
							])
						).trim()
					)
						throw new Error("Merged worktree has local changes");
				};
				if (exists) await checkCheckout();
				const locked = entry.some((field) => field === "locked" || field.startsWith("locked "));
				// Settlement and ownership checks precede runtime release. Failure preserves files for retry.
				await this.releaseWorktree?.(registeredPath);
				if (exists && preserveLocalFiles) {
					await checkCheckout();
					if ((await this.head(record)) !== candidate) throw new Error("Merged workspace branch changed");
				}
				if (locked) await this.git.run([...repo, "worktree", "unlock", path]);
				try {
					await this.git.run([...repo, "worktree", "remove", ...(!candidate ? ["--force"] : []), path]);
				} catch (cause) {
					if (locked)
						await this.git.run([
							...repo,
							"worktree",
							"lock",
							"--reason",
							`Forge workspace ${record.id}`,
							path,
						]);
					throw cause;
				}
			} else if (!candidate && exists) {
				throw new Error("Merged worktree is unregistered");
			}
			if (tip)
				await this.git.run(
					[...repo, "update-ref", "--stdin"],
					`start\n${main ? `verify refs/heads/main ${main}\n` : ""}delete ${branch} ${tip}\nprepare\ncommit\n`,
				);
		});
	}
	async head(record: WorkspaceRecord): Promise<string> {
		return this.boundary(async () => {
			await this.verify(record);
			return gitShaSchema.parse((await this.git.run(["-C", this.path(record), "rev-parse", "HEAD"])).trim());
		});
	}
	async tree(record: WorkspaceRecord, path: string): Promise<WorkspaceTree> {
		return this.boundary(async () => {
			if (!treePathSchema.safeParse(path).success) throw new WorkspaceError("invalid-request");
			const target = await this.safePath(record, path, false);
			await this.requireDirectory(target);
			const names = (await this.files.readdir(target)).sort();
			const entries: WorkspaceTree["entries"] = [];
			let truncated = false;
			for (const name of names) {
				const relative = path ? `${path}/${name}` : name;
				if (!filePathSchema.safeParse(relative).success) continue;
				const meta = await this.files.lstat(join(target, name));
				if (meta.isSymbolicLink() || (!meta.isFile() && !meta.isDirectory())) continue;
				if (entries.length === 1000) {
					truncated = true;
					break;
				}
				entries.push({
					name,
					path: relative,
					kind: meta.isDirectory() ? "directory" : "file",
					lastChangedAt: new Date(meta.mtimeMs).toISOString(),
				});
			}
			return { path, entries, truncated };
		});
	}
	async read(record: WorkspaceRecord, path: string): Promise<WorkspaceFile> {
		return this.boundary(async () => {
			const target = await this.safePath(record, path, false);
			return this.readText(target, path);
		});
	}
	async createFile(record: WorkspaceRecord, input: CreateWorkspaceFile): Promise<WorkspaceFile> {
		return this.boundary(async () => {
			this.validateContent(input.content);
			const path = await this.safePath(record, input.path, true);
			if (!(await this.files.createFileIfMissing(path, input.content))) throw new WorkspaceError("file-conflict");
			return this.readText(path, input.path);
		});
	}
	async saveFile(record: WorkspaceRecord, input: SaveWorkspaceFile): Promise<WorkspaceFile> {
		return this.boundary(async () => {
			this.validateContent(input.content);
			const path = await this.safePath(record, input.path, false);
			const current = await this.readText(path, input.path);
			if (current.version !== input.version) throw new WorkspaceError("file-conflict");
			const metadata = await this.files.lstat(path);
			await this.files.atomicWriteFile(path, input.content, { mode: metadata.mode & 0o777 });
			return this.readText(path, input.path);
		});
	}
	async stage(record: WorkspaceRecord, paths: string[], unstage: boolean): Promise<void> {
		await this.boundary(async () => {
			for (const path of paths) {
				const target = await this.safePath(record, path, true, true);
				if ((await this.exists(target)) && !(await this.files.lstat(target)).isFile())
					throw new WorkspaceError("file-unsupported");
			}
			await this.git.run([
				"--literal-pathspecs",
				"-C",
				this.path(record),
				...(unstage ? ["restore", "--staged"] : ["add", "--all"]),
				"--",
				...paths,
			]);
		});
	}
	async commit(record: WorkspaceRecord, message: string, expectedHead: string): Promise<string> {
		return this.boundary(async () => {
			if ((await this.head(record)) !== expectedHead) throw new WorkspaceError("workspace-conflict");
			const names = (
				await this.git.run([
					"-C",
					this.path(record),
					"diff",
					"--cached",
					"--name-only",
					"-z",
					"--no-ext-diff",
					"--no-textconv",
					"--",
				])
			)
				.split("\0")
				.filter(Boolean);
			if (!names.length) throw new WorkspaceError("workspace-conflict");
			if (names.some((name) => !filePathSchema.safeParse(name).success))
				throw new WorkspaceError("file-unsupported");
			const tree = (await this.git.run(["-C", this.path(record), "write-tree"])).trim();
			await this.writeCommit(record, message, expectedHead, tree);
			return this.head(record);
		});
	}
	private async writeCommit(
		record: WorkspaceRecord,
		message: string,
		expectedHead: string,
		tree: string,
	): Promise<string> {
		const commit = gitShaSchema.parse(
			(
				await this.git.run([
					"-C",
					this.path(record),
					"-c",
					"user.name=Forge",
					"-c",
					"user.email=forge@localhost",
					"-c",
					"commit.gpgSign=false",
					"commit-tree",
					tree,
					"-p",
					expectedHead,
					"-m",
					message,
				])
			).trim(),
		);
		try {
			await this.git.run([
				"-C",
				this.path(record),
				"update-ref",
				"--no-deref",
				`refs/heads/${record.branch}`,
				commit,
				expectedHead,
			]);
		} catch (cause) {
			throw new WorkspaceError("workspace-conflict", { cause });
		}
		return commit;
	}
	private async base(record: WorkspaceRecord): Promise<string> {
		const meta = await this.files.lstat(this.baseMarker(record));
		if (!meta.isFile() || meta.isSymbolicLink()) throw new Error("Expected immutable workspace base");
		const base = gitShaSchema.parse(await this.files.readFile(this.baseMarker(record)));
		if (record.baseSha && record.baseSha !== base) throw new Error("Workspace base mismatch");
		return base;
	}
	private path(record: WorkspaceRecord): string {
		return join(this.dataDirectory, "worktrees", record.id);
	}
	private repository(record: WorkspaceRecord): string {
		return join(this.dataDirectory, "repositories", `${record.projectId}.git`);
	}
	private claim(record: WorkspaceRecord): string {
		return join(this.dataDirectory, "worktrees", `.${record.id}.claim`);
	}
	private baseMarker(record: WorkspaceRecord): string {
		return join(this.dataDirectory, "worktrees", `.${record.id}.base`);
	}
	private identity(record: WorkspaceRecord): string {
		return JSON.stringify({ id: record.id, projectId: record.projectId, branch: record.branch });
	}
	private async currentBranch(record: WorkspaceRecord): Promise<string> {
		const branch = (
			await this.git.run(["-C", this.path(record), "rev-parse", "--symbolic-full-name", "HEAD"])
		).trim();
		if (branch !== "HEAD") return branch;
		for (const rebase of ["rebase-merge", "rebase-apply"]) {
			const path = (
				await this.git.run([
					"-C",
					this.path(record),
					"rev-parse",
					"--path-format=absolute",
					"--git-path",
					`${rebase}/head-name`,
				])
			).trim();
			if (!(await this.exists(path))) continue;
			await this.requireDirectory(dirname(path));
			const meta = await this.files.lstat(path);
			if (!meta.isFile() || meta.isSymbolicLink()) throw new Error("Invalid rebase identity");
			return (await this.files.readFile(path))?.trim() ?? "HEAD";
		}
		return branch;
	}
	private validateRecord(record: WorkspaceRecord): void {
		workspaceSchema.parse(record);
		if (record.branch !== `forge/workspace/${record.id}`) throw new Error("Unexpected workspace branch");
	}
	private async requireClaim(record: WorkspaceRecord): Promise<void> {
		const meta = await this.files.lstat(this.claim(record));
		if (
			!meta.isFile()
			|| meta.isSymbolicLink()
			|| (await this.files.readFile(this.claim(record))) !== this.identity(record)
		)
			throw new Error("Workspace ownership mismatch");
	}
	private async exists(path: string): Promise<boolean> {
		try {
			await this.files.lstat(path);
			return true;
		} catch (cause) {
			if (isFileError(cause, "ENOENT")) return false;
			throw cause;
		}
	}
	private async requireDirectory(path: string): Promise<void> {
		const meta = await this.files.lstat(path);
		if (!meta.isDirectory() || meta.isSymbolicLink()) throw new Error("Expected directory");
	}
	private async safePath(
		record: WorkspaceRecord,
		relative: string,
		allowMissing: boolean,
		allowMissingParents = false,
	): Promise<string> {
		if (relative !== "" && !filePathSchema.safeParse(relative).success) throw new WorkspaceError("invalid-request");
		await this.verify(record);
		let path = this.path(record);
		const parts = relative ? relative.split("/") : [];
		for (const [index, part] of parts.entries()) {
			path = join(path, part);
			try {
				const meta = await this.files.lstat(path);
				if (meta.isSymbolicLink()) throw new WorkspaceError("file-unsupported");
				if (index < parts.length - 1 && !meta.isDirectory()) throw new WorkspaceError("file-unsupported");
			} catch (cause) {
				if (isFileError(cause, "ENOENT")) {
					if (allowMissingParents) return join(path, ...parts.slice(index + 1));
					if (allowMissing && index === parts.length - 1) return path;
					throw new WorkspaceError("file-not-found");
				}
				throw cause;
			}
		}
		if (relative && dirname(path) === path) throw new WorkspaceError("invalid-request");
		return path;
	}
	private async readText(path: string, relative: string): Promise<WorkspaceFile> {
		const meta = await this.files.lstat(path);
		if (!meta.isFile() || meta.isSymbolicLink() || meta.size > 262144) throw new WorkspaceError("file-unsupported");
		const bytes = await this.files.readFileBytes(path);
		if (bytes.length > 262144 || bytes.includes(0)) throw new WorkspaceError("file-unsupported");
		let content: string;
		try {
			content = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch {
			throw new WorkspaceError("file-unsupported");
		}
		return { path: relative, content, version: createHash("sha256").update(bytes).digest("hex") };
	}
	private validateContent(content: string): void {
		if (Buffer.byteLength(content) > 262144 || content.includes("\0") || !content.isWellFormed())
			throw new WorkspaceError("file-unsupported");
	}
	private async boundary<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (cause) {
			if (cause instanceof WorkspaceError || cause instanceof TicketError) throw cause;
			throw new WorkspaceError("workspace-unavailable", { cause });
		}
	}
}

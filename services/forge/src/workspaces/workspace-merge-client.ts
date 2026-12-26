import { gitShaSchema } from "@forge/contracts";

import type { IAgentWorkspaces } from "../agents/agent-service.ts";
import type { Actor } from "../auth/types.ts";
import { GitError, type IGitTransport } from "../repositories/git-transport.ts";
import { TicketError } from "../tickets/errors.ts";
import type { TicketMergeLocation } from "./types.ts";

export interface TicketMergeResult {
	/** "rebase" means local main diverged from the branch history; main was not updated. */
	status: "merged" | "rebase";
	/** Squashed commit that advanced local main; set when status is "merged". */
	sha?: string;
}

interface ReviewedMerge {
	baseSha: string;
	/** Persist the prepared squash SHA before the ref transaction can advance main. */
	recordIntent(mergeSha: string): Promise<void>;
}

export interface ITicketMergeClient {
	/** Read-only recovery check for a candidate already reachable from local main. */
	isMerged(actor: Actor, workspaceId: string, candidate: string, repository?: string): Promise<boolean>;
	/** Squashes the verified branch onto main as one commit. Verifies both refs atomically; throws TicketError. */
	merge(
		actor: Actor,
		workspaceId: string,
		candidate: string,
		manual?: TicketMergeLocation,
		reviewed?: ReviewedMerge,
	): Promise<TicketMergeResult>;
	/** Verify the current candidate and capture the local main commit for review. */
	reviewBase(actor: Actor, workspaceId: string, candidate: string): Promise<{ sha: string; diverged: boolean }>;
	/** Requires clean, committed work on the owned branch, outside an unfinished rebase. */
	candidate(actor: Actor, workspaceId: string, manual?: TicketMergeLocation): Promise<string>;
	base(actor: Actor, workspaceId: string): Promise<string>;
}

export class WorkspaceMergeClient implements ITicketMergeClient {
	constructor(
		private readonly workspaces: IAgentWorkspaces,
		private readonly git: IGitTransport,
	) {}
	async isMerged(actor: Actor, workspaceId: string, candidate: string, repository?: string): Promise<boolean> {
		try {
			gitShaSchema.parse(candidate);
			if (repository) return await this.isAncestor(repository, candidate, "refs/heads/main");
			const { path } = await this.workspaces.resolve(actor, workspaceId);
			const base = gitShaSchema.parse(
				(await this.git.run(["-C", path, "merge-base", "refs/heads/main", candidate])).trim(),
			);
			return base === candidate;
		} catch (cause) {
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
	private async isAncestor(path: string, ancestor: string, tip: string): Promise<boolean> {
		try {
			await this.git.run(["-C", path, "merge-base", "--is-ancestor", ancestor, tip]);
			return true;
		} catch (cause) {
			if (cause instanceof GitError && cause.exitCode === 1) return false;
			throw cause;
		}
	}
	async base(actor: Actor, workspaceId: string): Promise<string> {
		const { workspace } = await this.workspaces.resolve(actor, workspaceId);
		if (!workspace.baseSha) throw new TicketError("ticket-unavailable");
		return workspace.baseSha;
	}
	async reviewBase(actor: Actor, workspaceId: string, candidate: string) {
		if ((await this.candidate(actor, workspaceId)) !== candidate) throw new TicketError("ticket-ref-changed");
		const { path } = await this.workspaces.resolve(actor, workspaceId);
		const sha = gitShaSchema.parse(
			(await this.git.run(["-C", path, "rev-parse", "--verify", "refs/heads/main"])).trim(),
		);
		return { sha, diverged: !(await this.isAncestor(path, sha, candidate)) };
	}
	async candidate(actor: Actor, workspaceId: string, manual?: TicketMergeLocation): Promise<string> {
		try {
			const { path, workspace } = manual ?? (await this.workspaces.resolve(actor, workspaceId));
			await manual?.assertGitIdle();
			const branch = (
				await this.git.run([
					"-C",
					path,
					...(manual ? ["rev-parse", "--symbolic-full-name"] : ["symbolic-ref"]),
					"HEAD",
				])
			).trim();
			const head = gitShaSchema.parse(
				(await this.git.run(["-C", path, "rev-parse", "--verify", "HEAD^{commit}"])).trim(),
			);
			if (branch !== `refs/heads/${workspace.branch}`)
				throw new TicketError(manual ? "ticket-ref-changed" : "ticket-conflict");
			if ((await this.git.run(["-C", path, "status", "--porcelain", "--untracked-files=all"])).trim())
				throw new TicketError(manual ? "ticket-worktree-dirty" : "ticket-conflict");
			if (
				manual
				&& (!workspace.baseSha
					|| head === workspace.baseSha
					|| !(await this.isAncestor(path, workspace.baseSha, head)))
			)
				throw new TicketError("ticket-no-commits");
			return head;
		} catch (cause) {
			if (cause instanceof TicketError) throw cause;
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
	async merge(
		actor: Actor,
		workspaceId: string,
		candidate: string,
		manual?: TicketMergeLocation,
		reviewed?: ReviewedMerge,
	): Promise<TicketMergeResult> {
		try {
			if ((await this.candidate(actor, workspaceId, manual)) !== candidate)
				throw new TicketError(manual || reviewed ? "ticket-ref-changed" : "ticket-conflict");
			const { path, workspace } = manual ?? (await this.workspaces.resolve(actor, workspaceId));
			if ((await this.git.run(["-C", path, "status", "--porcelain", "--untracked-files=all"])).trim())
				throw new TicketError(manual ? "ticket-worktree-dirty" : "ticket-conflict");
			const readRef = async (ref: string) =>
				gitShaSchema.parse((await this.git.run(["-C", path, "rev-parse", "--verify", ref])).trim());
			const branch = `refs/heads/${workspace.branch}`;
			let main = await readRef("refs/heads/main");
			for (let attempt = 0; ; attempt++) {
				if (reviewed && main !== reviewed.baseSha) return { status: "rebase" };
				if ((await readRef(branch)) !== candidate)
					throw new TicketError(manual || reviewed ? "ticket-ref-changed" : "ticket-conflict");
				const base = await this.git.run(["-C", path, "merge-base", main, candidate]).then(
					(value) => gitShaSchema.parse(value.trim()),
					(cause: unknown) => {
						if (manual && cause instanceof GitError && cause.exitCode === 1) return undefined;
						throw cause;
					},
				);
				// Git may already contain the candidate if Forge restarted before saving Done.
				if (!manual && !reviewed && base === candidate) return { status: "merged", sha: main };
				if (base !== main && base !== candidate) {
					// A squash merge leaves the branch tip unreachable from main, so diverged
					// history with an identical tip tree has already landed on main.
					if (!manual && !reviewed && (await this.tree(path, main)) === (await this.tree(path, candidate)))
						return { status: "merged", sha: main };
					return { status: "rebase" };
				}
				await manual?.assertGitIdle();
				// Squash the branch tree onto current main: exactly one new commit with Forge identity.
				const merged = base === candidate ? main : await this.squash(path, main, candidate);
				await reviewed?.recordIntent(merged);
				try {
					const mainUpdate =
						base === candidate
							? `verify refs/heads/main ${main}`
							: `update refs/heads/main ${merged} ${main}`;
					const noDeref = manual || reviewed ? "option no-deref\n" : "";
					await this.git.run(
						["-C", path, "update-ref", "--stdin"],
						`start\n${noDeref}verify ${branch} ${candidate}\n${noDeref}${mainUpdate}\nprepare\ncommit\n`,
					);
					return { status: "merged", sha: merged };
				} catch (cause) {
					if ((manual || reviewed) && (!(cause instanceof GitError) || cause.exitCode === undefined))
						throw cause;
					const latest = await readRef("refs/heads/main");
					if (manual) {
						if (latest !== candidate && (latest !== main || (await readRef(branch)) !== candidate))
							throw new TicketError("ticket-ref-changed", { cause });
						throw cause;
					}
					if (reviewed && (await readRef(branch)) !== candidate)
						throw new TicketError("ticket-ref-changed", { cause });
					if (main === latest || attempt >= 2) throw cause;
					main = latest;
				}
			}
		} catch (cause) {
			if (cause instanceof TicketError) throw cause;
			throw new TicketError("ticket-unavailable", { cause });
		}
	}
	private async tree(path: string, revision: string): Promise<string> {
		return gitShaSchema.parse(
			(await this.git.run(["-C", path, "rev-parse", "--verify", `${revision}^{tree}`])).trim(),
		);
	}
	private async squash(path: string, main: string, candidate: string): Promise<string> {
		const tree = await this.tree(path, candidate);
		const message = (await this.git.run(["-C", path, "log", "-1", "--format=%B", candidate])).trim();
		return gitShaSchema.parse(
			(
				await this.git.run([
					"-C",
					path,
					"-c",
					"user.name=Forge",
					"-c",
					"user.email=forge@localhost",
					"-c",
					"commit.gpgSign=false",
					"commit-tree",
					tree,
					"-p",
					main,
					"-m",
					message,
				])
			).trim(),
		);
	}
}

import { join } from "node:path";

import type * as files from "@forge/backend-infrastructure/file";
import { branchNameSchema, gitShaSchema } from "@forge/contracts";

import { GitError, type IGitTransport } from "./git-transport.ts";
import type { IRepositoryClient } from "./repository-client.ts";
import type { UpstreamRecoveryTarget, UpstreamSyncDrift, UpstreamSyncResult } from "./types.ts";

export interface IUpstreamSyncClient {
	/** Compares upstream's default branch. Throws if either ref or the remote is unavailable. */
	status(id: string): Promise<UpstreamSyncDrift>;
	/**
	 * Updates the captured branch by expected head. Force mode resets Forge's default branch and never pushes.
	 * A non-force call with `landedSha`, the commit Forge recorded as the ticket's merge, pushes only when that
	 * commit is already on local `main`; a merge that never landed stays unpublished.
	 */
	sync(id: string, force?: boolean, landedSha?: string): Promise<UpstreamSyncResult>;
}

export class UpstreamSyncClient implements IUpstreamSyncClient {
	constructor(
		private readonly dataDirectory: string,
		private readonly repositories: IRepositoryClient,
		private readonly git: IGitTransport,
		private readonly remote: IGitTransport,
		private readonly hookFiles: Pick<typeof files, "mkdtemp" | "writeFile" | "chmod" | "rm">,
	) {}
	async status(id: string): Promise<UpstreamSyncDrift> {
		const { directory, branch, localHead, remoteHead } = await this.capture(id, false);
		return { branch, ...(await this.countDrift(directory, localHead, remoteHead)) };
	}
	async sync(id: string, force = false, landedSha?: string): Promise<UpstreamSyncResult> {
		const { directory, url, branch, ref, localHead, remoteHead } = await this.capture(id, force);
		if (landedSha !== undefined) {
			if (force || branch !== "main") return { outcome: "changed" };
			try {
				await this.git.run([
					"-C",
					directory,
					"merge-base",
					"--is-ancestor",
					gitShaSchema.parse(landedSha),
					localHead,
				]);
			} catch {
				return { outcome: "changed" };
			}
		}
		if (force) {
			return (await this.updateBranch(directory, ref, localHead, remoteHead))
				? { outcome: "synced", head: remoteHead, branch }
				: { outcome: "changed" };
		}
		const { ahead, behind } = await this.countDrift(directory, localHead, remoteHead);
		let head = localHead;
		if (behind > 0) {
			if (ahead === 0) head = remoteHead;
			else {
				const merged = await this.merge(directory, branch, localHead, remoteHead);
				if (merged === "unrelated") return { outcome: "conflict" };
				if (merged === "conflict") {
					const sharedDefault = await this.defaultBranch(directory).catch(() => undefined);
					return {
						outcome: "conflict",
						...(sharedDefault === branch && { target: { url, branch, localHead, remoteHead } }),
					};
				}
				head = merged;
			}
		}
		const localUpdated = head !== localHead;
		if (!(await this.updateBranch(directory, ref, localHead, head))) return { outcome: "changed" };
		if (ahead > 0) {
			try {
				await this.push(directory, url, head, ref);
			} catch {
				return { outcome: "push-failed", head, localUpdated };
			}
		}
		return { outcome: "synced", head, branch };
	}
	async matches(id: string, target: UpstreamRecoveryTarget): Promise<boolean> {
		try {
			const current = await this.capture(id, false);
			return (
				current.url === target.url
				&& current.branch === target.branch
				&& current.localHead === target.localHead
				&& current.remoteHead === target.remoteHead
				&& (await this.defaultBranch(current.directory)) === target.branch
			);
		} catch {
			return false;
		}
	}
	async publish(
		id: string,
		target: UpstreamRecoveryTarget,
		path: string,
		assertIdle: () => Promise<void>,
		beginPublication: () => Promise<void>,
	): Promise<UpstreamSyncResult> {
		const { branch, localHead, remoteHead, url } = target;
		const directory = join(this.dataDirectory, "repositories", `${id}.git`);
		const ref = `refs/heads/${branch}`;
		if (!(await this.matches(id, target))) return { outcome: "changed" };
		await assertIdle();
		const head = await this.branchHead(path, "HEAD");
		await this.git.run(["-C", directory, "merge-base", "--is-ancestor", remoteHead, head]);
		if (
			await this.git.run([
				"-C",
				path,
				"status",
				"--porcelain=v1",
				"--untracked-files=all",
				"--ignore-submodules=none",
			])
		)
			throw new GitError();
		const hooks = await this.hookFiles.mkdtemp(join(this.dataDirectory, ".upstream-push-"));
		try {
			// A normal push can otherwise fast-forward even if upstream rewound after our last read.
			const hook = join(hooks, "pre-push");
			await this.hookFiles.writeFile(
				hook,
				`#!/bin/sh\nread local_ref local_sha remote_ref remote_sha || exit 1\n[ "$local_sha" = "${head}" ] && [ "$remote_sha" = "${gitShaSchema.parse(remoteHead)}" ]\n`,
			);
			await this.hookFiles.chmod(hook, 0o700);
			await beginPublication();
			if (!(await this.updateBranch(directory, ref, localHead, head))) return { outcome: "changed" };
			try {
				if (!(await this.matches(id, { ...target, localHead: head }))) throw new GitError();
				await this.push(directory, url, head, ref, hooks);
			} catch {
				return { outcome: "push-failed", head, localUpdated: head !== localHead };
			}
			return { outcome: "synced", branch, head };
		} finally {
			await this.hookFiles.rm(hooks, { recursive: true, force: true }).catch(() => {});
		}
	}
	private async push(directory: string, url: string, head: string, ref: string, hooks?: string): Promise<void> {
		await this.remote.run([
			"-C",
			directory,
			...(hooks ? ["-c", `core.hooksPath=${hooks}`] : []),
			"push",
			"--no-follow-tags",
			"--recurse-submodules=no",
			url,
			`${head}:${ref}`,
		]);
	}
	private async capture(id: string, force: boolean) {
		await this.repositories.verify(id);
		const directory = join(this.dataDirectory, "repositories", `${id}.git`);
		const url = await this.repositories.upstreamUrl(id);
		const localDefault = force ? await this.defaultBranch(directory) : undefined;
		const localDefaultHead =
			localDefault === undefined ? undefined : await this.branchHead(directory, `refs/heads/${localDefault}`);
		const remoteRef = await this.remote.run(["ls-remote", "--symref", url, "HEAD"]);
		const upstreamBranch = branchNameSchema.parse(/^ref: refs\/heads\/([^\s]+)\tHEAD$/mu.exec(remoteRef)?.at(1));
		const branch = localDefault ?? upstreamBranch;
		const ref = `refs/heads/${branch}`;
		await this.git.run(["check-ref-format", ref]);
		if (branch !== upstreamBranch) await this.git.run(["check-ref-format", `refs/heads/${upstreamBranch}`]);
		const remoteHead = gitShaSchema.parse(/^([0-9a-f]+)\tHEAD$/mu.exec(remoteRef)?.at(1));
		const localHead = localDefaultHead ?? (await this.branchHead(directory, ref));
		try {
			await this.git.run(["-C", directory, "cat-file", "-e", `${remoteHead}^{commit}`]);
		} catch (error) {
			if (!(error instanceof GitError) || error.exitCode === undefined) throw error;
			await this.remote.run([
				"-C",
				directory,
				"fetch",
				"--no-tags",
				"--no-recurse-submodules",
				"--no-write-fetch-head",
				"--refmap=",
				url,
				remoteHead,
			]);
		}
		return { directory, url, branch, ref, localHead, remoteHead };
	}
	private async countDrift(directory: string, localHead: string, remoteHead: string) {
		const counts = await this.git.run([
			"-C",
			directory,
			"rev-list",
			"--left-right",
			"--count",
			`${localHead}...${remoteHead}`,
		]);
		const match = /^(\d+)\t(\d+)$/u.exec(counts.trim());
		const ahead = Number(match?.at(1));
		const behind = Number(match?.at(2));
		if (!Number.isSafeInteger(ahead) || !Number.isSafeInteger(behind)) throw new GitError();
		return { ahead, behind };
	}
	private async updateBranch(directory: string, ref: string, expected: string, head: string): Promise<boolean> {
		try {
			if (head !== expected) await this.git.run(["-C", directory, "update-ref", ref, head, expected]);
		} catch (error) {
			if ((await this.branchHead(directory, ref)) !== expected) return false;
			throw error;
		}
		return (await this.branchHead(directory, ref)) === head;
	}
	private async defaultBranch(directory: string): Promise<string> {
		const target = (await this.git.run(["-C", directory, "symbolic-ref", "HEAD"])).trim();
		return branchNameSchema.parse(/^refs\/heads\/([^\s]+)$/u.exec(target)?.at(1));
	}
	private async branchHead(directory: string, ref: string): Promise<string> {
		return gitShaSchema.parse(
			(await this.git.run(["-C", directory, "rev-parse", "--verify", `${ref}^{commit}`])).trim(),
		);
	}
	private async merge(directory: string, branch: string, localHead: string, remoteHead: string): Promise<string> {
		try {
			await this.git.run(["-C", directory, "merge-base", localHead, remoteHead]);
		} catch (error) {
			if (error instanceof GitError && error.exitCode === 1) return "unrelated";
			throw error;
		}
		let tree: string;
		try {
			tree = gitShaSchema.parse(
				(await this.git.run(["-C", directory, "merge-tree", "--write-tree", localHead, remoteHead])).trim(),
			);
		} catch (error) {
			if (error instanceof GitError && error.exitCode === 1) return "conflict";
			throw error;
		}
		return gitShaSchema.parse(
			(
				await this.git.run([
					"-C",
					directory,
					"-c",
					"user.name=Forge",
					"-c",
					"user.email=forge@localhost",
					"-c",
					"commit.gpgSign=false",
					"commit-tree",
					tree,
					"-p",
					localHead,
					"-p",
					remoteHead,
					"-m",
					`Merge upstream ${branch}`,
				])
			).trim(),
		);
	}
}

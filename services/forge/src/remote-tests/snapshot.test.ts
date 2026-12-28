import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { afterEach, beforeEach, expect, it } from "vitest";

import { GitTransport } from "../repositories/git-transport.ts";
import { RemoteTestSnapshot } from "./snapshot.ts";

let directory: string;
let worktree: string;
let temporary: string;
let git: GitTransport;
let snapshot: RemoteTestSnapshot;

const run = (...args: string[]) => git.run(["-C", worktree, ...args]);
const write = (path: string, content: string | Uint8Array) => files.writeFile(join(worktree, path), content);
const overlay = [{ path: ".github/workflows/remote-test.yml", content: "name: Remote test\n" }];

async function liveState() {
	const indexPath = (await run("rev-parse", "--path-format=absolute", "--git-path", "index")).trim();
	const entries = await files.readdir(worktree, { recursive: true, withFileTypes: true });
	return {
		index: await files.readFileBytes(indexPath),
		head: await run("rev-parse", "HEAD"),
		branch: await run("symbolic-ref", "HEAD"),
		status: await run("--no-optional-locks", "status", "--porcelain=v1", "--untracked-files=all", "--ignored"),
		files: await Promise.all(
			entries.map(async (entry) => {
				const path = join(entry.parentPath, entry.name);
				return {
					path,
					mode: (await files.lstat(path)).mode,
					content: entry.isFile() || entry.isSymbolicLink() ? await files.readFileBytes(path) : undefined,
				};
			}),
		),
	};
}

beforeEach(async () => {
	directory = await files.mkdtemp(join(tmpdir(), "forge-snapshot-fixture-"));
	git = new GitTransport();
	worktree = join(directory, "source");
	temporary = join(directory, "temporary");
	await files.mkdir(worktree);
	await files.mkdir(temporary);
	await run("init", "-b", "main");
	await write(".gitignore", "*.ignored\n");
	await write("mixed", "committed\n");
	await write("deleted", "committed\n");
	await write("staged-deleted", "committed\n");
	await write("program", "#!/bin/sh\n");
	await run("add", "--all");
	await run("-c", "user.name=Fixture", "-c", "user.email=fixture@localhost", "commit", "-m", "Base");
	const linked = join(directory, "linked");
	await run("worktree", "add", "-b", "ticket", linked);
	worktree = linked;
	snapshot = new RemoteTestSnapshot(git, files, temporary);
});

afterEach(async () => {
	await git.close();
	await files.rm(directory, { recursive: true, force: true });
});

it("captures the working copy and staged ignored files in a synthetic commit", async () => {
	await write("mixed", "staged\n");
	await run("add", "mixed");
	await run("update-index", "--assume-unchanged", "mixed");
	await write("mixed", "unstaged\n");
	await write("staged.ignored", "forced\n");
	await run("add", "--force", "staged.ignored");
	await write("staged.ignored", "working ignored content\n");
	await write("untracked.ignored", "ignored\n");
	await files.rm(join(worktree, "deleted"));
	await run("rm", "staged-deleted");
	await files.chmod(join(worktree, "program"), 0o755);
	await files.symlink("mixed", join(worktree, "link"));
	const binary = Buffer.from([0, 255, 128, 13, 10]);
	await write("binary", binary);
	await write("name\twith\nseparators", "odd path\n");
	const before = await liveState();

	const { commitSha, ref } = await snapshot.capture(worktree, "job-1", overlay);
	expect(await run("rev-parse", ref)).toBe(`${commitSha}\n`);
	expect(await run("rev-parse", `${commitSha}^@`)).toBe(before.head);
	expect(await run("ls-tree", "-r", "--name-only", "-z", commitSha)).toBe(
		[
			".github/workflows/remote-test.yml",
			".gitignore",
			"binary",
			"link",
			"mixed",
			"name\twith\nseparators",
			"program",
			"staged.ignored",
			"",
		].join("\0"),
	);
	expect(await run("show", `${commitSha}:mixed`)).toBe("unstaged\n");
	expect(await run("show", `${commitSha}:staged.ignored`)).toBe("working ignored content\n");
	expect(await run("show", `${commitSha}:${overlay[0]?.path}`)).toBe(overlay[0]?.content);
	expect(await run("ls-tree", commitSha, "program")).toMatch(/^100755 blob /u);
	expect(await run("ls-tree", commitSha, "link")).toMatch(/^120000 blob /u);
	expect(await run("show", `${commitSha}:link`)).toBe("mixed");
	expect(await git.runBytes(["-C", worktree, "show", `${commitSha}:binary`])).toEqual(binary);
	expect(await liveState()).toEqual(before);
	expect(await files.readdir(temporary)).toEqual([]);

	await snapshot.cleanup(worktree, "job-1", commitSha);
	await snapshot.cleanup(worktree, "job-1", commitSha);
	await expect(run("show-ref", "--exists", ref)).rejects.toMatchObject({ exitCode: 2 });
});

it.each(["tracked", "ignored", "ancestor", "generated"])(
	"rejects %s overlay collisions without changing the checkout",
	async (kind) => {
		const path = kind === "tracked" ? "mixed" : "collision.ignored";
		const generated = [{ path, content: "overlay" }];
		if (kind === "ignored") await write(path, "ignored file already exists");
		if (kind === "ancestor") {
			await files.symlink("mixed", join(worktree, path));
			generated[0] = { path: `${path}/workflow.yml`, content: "overlay" };
		}
		if (kind === "generated") generated.push({ path: `${path}/workflow.yml`, content: "another overlay" });
		const before = await liveState();

		await expect(snapshot.capture(worktree, "collision", generated)).rejects.toThrow("collides");
		expect(await liveState()).toEqual(before);
		expect(await files.readdir(temporary)).toEqual([]);
		expect(await run("for-each-ref", "refs/forge/remote-tests")).toBe("");
	},
);

it("does not replace an existing ref during capture or cleanup", async () => {
	const before = await liveState();
	const owned = await snapshot.capture(worktree, "existing", overlay);
	await write("mixed", "different snapshot");
	const dirty = await liveState();
	await expect(snapshot.capture(worktree, "existing", overlay)).rejects.toThrow("Git operation failed");
	expect(await run("rev-parse", owned.ref)).toBe(`${owned.commitSha}\n`);
	expect(await liveState()).toEqual(dirty);
	expect(await files.readdir(temporary)).toEqual([]);

	await run("update-ref", owned.ref, before.head.trim(), owned.commitSha);
	await expect(snapshot.cleanup(worktree, "existing", owned.commitSha)).rejects.toThrow("Git operation failed");
	expect(await run("rev-parse", owned.ref)).toBe(before.head);
});

it.each(["unmerged", "sparse", "submodule", "embedded"])(
	"rejects a %s worktree without changing the checkout",
	async (kind) => {
		let message: string;
		switch (kind) {
			case "unmerged": {
				const blob = (await run("rev-parse", "HEAD:mixed")).trim();
				await run("update-index", "--force-remove", "mixed");
				await git.run(["-C", worktree, "update-index", "--index-info"], `100644 ${blob} 2\tmixed\n`);
				message = "unmerged entries";
				break;
			}
			case "sparse":
				await run("sparse-checkout", "set", "--no-cone", "/mixed");
				message = "Sparse worktrees";
				break;
			case "submodule": {
				const head = (await run("rev-parse", "HEAD")).trim();
				await run("update-index", "--add", "--cacheinfo", `160000,${head},submodule`);
				message = "Submodules";
				break;
			}
			default: {
				const nested = join(worktree, "nested");
				await files.mkdir(nested);
				await git.run(["-C", nested, "init"]);
				await git.run([
					"-C",
					nested,
					"-c",
					"user.name=Fixture",
					"-c",
					"user.email=fixture@localhost",
					"commit",
					"--allow-empty",
					"-m",
					"Nested",
				]);
				message = "Embedded Git repositories";
			}
		}
		const before = await liveState();

		await expect(snapshot.capture(worktree, "unsupported", overlay)).rejects.toThrow(message);
		expect(await liveState()).toEqual(before);
		expect(await files.readdir(temporary)).toEqual([]);
		expect(await run("for-each-ref", "refs/forge/remote-tests")).toBe("");
	},
);

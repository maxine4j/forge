import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test, vi } from "vitest";

import { GitError, GitTransport } from "../repositories/git-transport.ts";
import { WorkspaceMergeClient } from "./workspace-merge-client.ts";

test("squash merges the branch tree onto main and advances main with its expected SHA", async () => {
	const main = "a".repeat(40),
		head = "b".repeat(40),
		tree = "d".repeat(40),
		mainTree = "f".repeat(40),
		merged = "e".repeat(40);
	let ancestor = main;
	let dirty = "";
	const run = vi.fn(async (args: string[]) => {
		if (args.includes("symbolic-ref")) return "refs/heads/forge/workspace/test";
		if (args.includes("status")) return dirty;
		if (args.includes("merge-base")) return ancestor;
		if (args.includes("commit-tree")) return merged;
		if (args.includes("log")) return "Candidate\n\nBody\n";
		if (args.includes("rev-parse")) {
			const target = args[args.length - 1]!;
			if (target.endsWith("^{tree}")) return target.startsWith(head) ? tree : mainTree;
			if (target === "refs/heads/main") return main;
			return head;
		}
		return "";
	});
	const workspaces = {
		retry: vi.fn(),
		get: vi.fn(),
		tree: vi.fn(),
		create: vi.fn(),
		resolve: vi.fn(async () => ({
			path: "/data/worktrees/test",
			workspace: {
				id: "test",
				projectId: "project",
				name: "Task",
				branch: "forge/workspace/test",
				status: "ready" as const,
				createdAt: "2026-11-03T00:00:00.000Z",
				baseSha: main,
			},
		})),
	};
	const client = new WorkspaceMergeClient(workspaces, { run });
	expect(await client.merge({ username: "owner" }, "test", head)).toEqual({ status: "merged", sha: merged });
	expect(run).toHaveBeenCalledWith([
		"-C",
		"/data/worktrees/test",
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
		"Candidate\n\nBody",
	]);
	expect(run).toHaveBeenCalledWith(
		["-C", "/data/worktrees/test", "update-ref", "--stdin"],
		expect.stringContaining(
			`verify refs/heads/forge/workspace/test ${head}\nupdate refs/heads/main ${merged} ${main}`,
		),
	);
	dirty = " M file.ts";
	await expect(client.merge({ username: "owner" }, "test", head)).rejects.toThrow("ticket-conflict");
	dirty = "";
	ancestor = "c".repeat(40);
	expect(await client.merge({ username: "owner" }, "test", head)).toEqual({ status: "rebase" });
	expect(run.mock.calls.filter(([args]) => args.includes("update-ref"))).toHaveLength(1);
	expect(run.mock.calls.filter(([args]) => args.includes("commit-tree"))).toHaveLength(1);
	// Diverged history whose main tip tree equals the candidate tree has already landed.
	run.mockImplementation(async (args) => {
		if (args.includes("merge-base")) return "c".repeat(40);
		if (args.includes("rev-parse")) {
			const target = args[args.length - 1]!;
			if (target.endsWith("^{tree}")) return tree;
			if (target === "refs/heads/main") return main;
			return head;
		}
		if (args.includes("symbolic-ref")) return "refs/heads/forge/workspace/test";
		if (args.includes("status")) return "";
		return "";
	});
	expect(await client.merge({ username: "owner" }, "test", head)).toEqual({ status: "merged", sha: main });
	expect(run.mock.calls.filter(([args]) => args.includes("update-ref"))).toHaveLength(1);
	expect(run.mock.calls.filter(([args]) => args.includes("commit-tree"))).toHaveLength(1);

	// Another writer advanced main during the CAS; the retry squashes onto the new main tip.
	const advanced = "c".repeat(40);
	let current = main;
	run.mockImplementation(async (args) => {
		if (args.includes("symbolic-ref")) return "refs/heads/forge/workspace/test";
		if (args.includes("status")) return "";
		if (args.includes("merge-base")) return current;
		if (args.includes("commit-tree")) return merged;
		if (args.includes("log")) return "Candidate";
		if (args.includes("update-ref") && current === main) {
			current = advanced;
			throw new GitError({ cause: new Error("Main advanced") }, 1);
		}
		if (args.includes("update-ref")) return "";
		if (args.includes("rev-parse")) {
			const target = args[args.length - 1]!;
			if (target === "refs/heads/main") return current;
			return head;
		}
		return "";
	});
	expect(await client.merge({ username: "owner" }, "test", head)).toEqual({ status: "merged", sha: merged });
	expect(run).toHaveBeenLastCalledWith(
		["-C", "/data/worktrees/test", "update-ref", "--stdin"],
		expect.stringContaining(`update refs/heads/main ${merged} ${advanced}`),
	);
	current = main;
	run.mockClear();
	const recordIntent = vi.fn(async (sha: string) => {
		expect(sha).toBe(merged);
		expect(run.mock.calls.some(([args]) => args.includes("update-ref"))).toBe(false);
	});
	await expect(
		client.merge({ username: "owner" }, "test", head, undefined, {
			baseSha: main,
			recordIntent,
		}),
	).resolves.toEqual({ status: "rebase" });
	expect(recordIntent).toHaveBeenCalledTimes(1);
	expect(run.mock.calls.filter(([args]) => args.includes("update-ref"))).toHaveLength(1);
});

test("a candidate the Git history already contains merges without touching refs", async () => {
	const main = "a".repeat(40),
		head = "b".repeat(40);
	const run = vi.fn(async (args: string[]) => {
		if (args.includes("symbolic-ref")) return "refs/heads/forge/workspace/test";
		if (args.includes("status")) return "";
		if (args.includes("merge-base")) return head;
		if (args.includes("rev-parse")) return args.includes("refs/heads/main") ? main : head;
		return "";
	});
	const workspaces = {
		retry: vi.fn(),
		get: vi.fn(),
		tree: vi.fn(),
		create: vi.fn(),
		resolve: vi.fn(async () => ({
			path: "/data/worktrees/test",
			workspace: {
				id: "test",
				projectId: "project",
				name: "Task",
				branch: "forge/workspace/test",
				status: "ready" as const,
				createdAt: "2026-11-03T00:00:00.000Z",
				baseSha: main,
			},
		})),
	};
	const client = new WorkspaceMergeClient(workspaces, { run });
	expect(await client.merge({ username: "owner" }, "test", head)).toEqual({ status: "merged", sha: main });
	expect(run.mock.calls.filter(([args]) => args.includes("update-ref"))).toHaveLength(0);
	expect(run.mock.calls.filter(([args]) => args.includes("commit-tree"))).toHaveLength(0);
});

test("a real squash merge advances main by one Forge commit and leaves the branch tip out of main", async () => {
	const path = await mkdtemp(join(tmpdir(), "forge-squash-merge-"));
	const git = new GitTransport();
	try {
		const run = (...args: string[]) => git.run(["-C", path, ...args]);
		await run("init", "--initial-branch=main");
		await run(
			"-c",
			"user.name=Owner",
			"-c",
			"user.email=owner@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"Base",
		);
		const oldMain = (await run("rev-parse", "main")).trim();
		await run("switch", "-c", "ticket");
		await run(
			"-c",
			"user.name=Owner",
			"-c",
			"user.email=owner@example.com",
			"commit",
			"--allow-empty",
			"-m",
			"Candidate",
			"-m",
			"Body line",
		);
		const candidate = (await run("rev-parse", "HEAD")).trim();
		const tree = (await run("rev-parse", "HEAD^{tree}")).trim();
		const location = {
			path,
			workspace: {
				id: "work",
				projectId: "project",
				branch: "ticket",
				name: "Task",
				status: "ready" as const,
				createdAt: "2026-11-03T00:00:00.000Z",
				baseSha: oldMain,
			},
			assertGitIdle: async () => {},
		};
		const client = new WorkspaceMergeClient(
			{ retry: vi.fn(), get: vi.fn(), tree: vi.fn(), create: vi.fn(), resolve: vi.fn(async () => location) },
			git,
		);
		const result = await client.merge({ username: "owner" }, "work", candidate);
		expect(result).toEqual({ status: "merged", sha: result.sha });
		expect(result.sha).toMatch(/^[0-9a-f]{40}$/);
		expect(result.sha).not.toBe(candidate);
		expect((await run("rev-parse", "refs/heads/main")).trim()).toBe(result.sha);
		expect((await run("rev-list", "--count", "main")).trim()).toBe("2");
		expect((await run("rev-parse", `${result.sha}^`)).trim()).toBe(oldMain);
		expect((await run("rev-parse", `${result.sha}^{tree}`)).trim()).toBe(tree);
		expect((await run("log", "-1", "--format=%an <%ae> %cn <%ce>", result.sha!)).trim()).toBe(
			"Forge <forge@localhost> Forge <forge@localhost>",
		);
		expect((await run("log", "-1", "--format=%B", result.sha!)).trim()).toBe("Candidate\n\nBody line");
		expect((await run("rev-parse", "refs/heads/ticket")).trim()).toBe(candidate);
		// The squashed main no longer contains the branch commits; verification uses mergedSha instead.
		expect(await client.isMerged({ username: "owner" }, "work", candidate)).toBe(false);
	} finally {
		await git.close();
		await rm(path, { recursive: true, force: true });
	}
});

test.each(["ticket", "main"])("a real Git ref race on %s rejects the exact manual candidate", async (racingRef) => {
	const path = await mkdtemp(join(tmpdir(), "forge-manual-merge-"));
	const git = new GitTransport(undefined, { identity: () => ({ name: "Owner", email: "owner@example.com" }) });
	try {
		const run = (...args: string[]) => git.run(["-C", path, ...args]);
		await run("init", "--initial-branch=main");
		await run("commit", "--allow-empty", "-m", "Base");
		const main = (await run("rev-parse", "main")).trim();
		await run("switch", "-c", "ticket");
		await run("commit", "--allow-empty", "-m", "Candidate");
		const candidate = (await run("rev-parse", "HEAD")).trim();
		const tree = (await run("rev-parse", "HEAD^{tree}")).trim();
		const raced = (
			await run("commit-tree", tree, "-p", racingRef === "main" ? main : candidate, "-m", "Concurrent")
		).trim();
		const location = {
			path,
			workspace: {
				id: "work",
				projectId: "project",
				branch: "ticket",
				name: "Task",
				status: "ready" as const,
				createdAt: "2026-11-03T00:00:00.000Z",
				baseSha: main,
			},
			assertGitIdle: async () => {},
		};
		const resolve = vi.fn(async () => location);
		const client = new WorkspaceMergeClient(
			{ retry: vi.fn(), get: vi.fn(), tree: vi.fn(), create: vi.fn(), resolve },
			{
				async run(args, input) {
					if (args.includes("update-ref")) await run("update-ref", `refs/heads/${racingRef}`, raced);
					return git.run(args, input);
				},
			},
		);
		await expect(client.merge({ username: "owner" }, "work", candidate, location)).rejects.toThrow(
			"ticket-ref-changed",
		);
		expect((await run("rev-parse", "main")).trim()).toBe(racingRef === "main" ? raced : main);
		expect(resolve).not.toHaveBeenCalled();
	} finally {
		await git.close();
		await rm(path, { recursive: true, force: true });
	}
});

test("rejects a branch changed after owner approval and verifies committed completion", async () => {
	const run = vi.fn(async (args: string[]) => {
		if (args.includes("symbolic-ref")) return "refs/heads/forge/workspace/id";
		if (args.includes("status")) return "";
		return "b".repeat(40);
	});
	const workspaces = {
		retry: vi.fn(),
		get: vi.fn(),
		tree: vi.fn(),
		create: vi.fn(),
		resolve: vi.fn(async () => ({
			path: "/work",
			workspace: {
				id: "id",
				projectId: "project",
				name: "Task",
				branch: "forge/workspace/id",
				status: "ready" as const,
				createdAt: "2026-11-03T00:00:00.000Z",
			},
		})),
	};
	const client = new WorkspaceMergeClient(workspaces, { run });
	await expect(client.merge({ username: "owner" }, "id", "c".repeat(40))).rejects.toThrow("ticket-conflict");
	expect(await client.candidate({ username: "owner" }, "id")).toBe("b".repeat(40));
	run.mockImplementation(async (args) => {
		if (args.includes("symbolic-ref")) return "refs/heads/forge/workspace/id";
		return args.includes("status") ? "?? uncommitted" : "b".repeat(40);
	});
	await expect(client.merge({ username: "owner" }, "id", "b".repeat(40))).rejects.toThrow("ticket-conflict");
});

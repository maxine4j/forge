import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { WorkspaceDiffClient } from "../workspaces/workspace-diff-client.ts";
import { GitDiffClient } from "./git-diff-client.ts";
import { GitOutputOverflowError, GitTransport, type IGitBinaryTransport } from "./git-transport.ts";

test("associates literal paths, statuses and binary previews with their patches", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-diff-"));
	const git = new GitTransport();
	const run = (args: string[]) =>
		git.run(["-C", root, "-c", "user.name=Owner", "-c", "user.email=owner@example.test", ...args]);
	try {
		await run(["init", "--initial-branch=main"]);
		await files.writeFile(join(root, "old"), "old\n");
		await run(["add", "--all"]);
		await run(["commit", "-m", "base"]);
		await files.writeFile(join(root, "old"), "changed\n");
		await files.writeFile(join(root, ":(glob)*"), "literal\n");
		await files.writeFile(join(root, "binary"), Buffer.from([0, 1, 2]));
		await run(["add", "--all"]);
		const result = await new GitDiffClient(git).detailed(root, ["--cached"]);
		expect(result.status).toBe("available");
		if (result.status !== "available") return;
		expect(result.files).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					path: ":(glob)*",
					status: "A",
					preview: expect.objectContaining({
						kind: "text",
						hunks: [expect.objectContaining({ lines: [expect.objectContaining({ text: "literal" })] })],
					}),
				}),
				expect.objectContaining({ path: "binary", status: "A", preview: { kind: "binary" } }),
				expect.objectContaining({
					path: "old",
					status: "M",
					preview: expect.objectContaining({ kind: "text" }),
				}),
			]),
		);
	} finally {
		await git.close();
		await files.rm(root, { recursive: true, force: true });
	}
});

test("distinguishes overflow and failures at listing and patch level", async () => {
	let failure: Error = new Error("failed");
	let listing = true;
	const git: IGitBinaryTransport = {
		run: async () => {
			if (listing) throw failure;
			return "A\0file\0";
		},
		runBytes: async () => {
			throw failure;
		},
	};
	const reader = new GitDiffClient(git);
	expect(await reader.detailed("repo", [])).toEqual({ status: "unavailable" });
	failure = new GitOutputOverflowError();
	expect(await reader.detailed("repo", [])).toEqual({ status: "available", files: [], truncated: true });
	listing = false;
	expect(await reader.detailed("repo", [])).toMatchObject({
		truncated: true,
		files: [{ preview: { kind: "truncated" } }],
	});
	failure = new Error("failed");
	expect(await reader.detailed("repo", [])).toMatchObject({
		truncated: false,
		files: [{ preview: { kind: "failed" } }],
	});
});

test("preserves tracked statuses and bounds the number of paths", async () => {
	const entries = ["A", "M", "D", "T", "U"].map((status, i) => `${status}\0file${i}\0`).join("");
	let extra = Array.from({ length: 95 }, (_, i) => `A\0extra${i}\0`).join("");
	const git: IGitBinaryTransport = {
		run: async (args) => (args.includes("--name-status") ? entries + extra : "1\t0\tfile\n"),
		runBytes: async () => Buffer.from("@@ -0,0 +1 @@\n+line\n"),
	};
	const reader = new GitDiffClient(git);
	const result = await reader.detailed("repo", []);
	expect(result.status).toBe("available");
	if (result.status !== "available") return;
	expect(result.files.slice(0, 5).map((file) => file.status)).toEqual(["A", "M", "D", "T", "U"]);
	expect(result.files).toHaveLength(100);
	expect(result.truncated).toBe(false);
	extra += "A\0omitted\0";
	expect(await reader.detailed("repo", [])).toEqual({ ...result, truncated: true });
});

test("marks partial patches and later files truncated at the section line and byte limits", async () => {
	for (const body of [Array.from({ length: 1100 }, () => "+line").join("\n"), `+${"x".repeat(262144)}`]) {
		const git: IGitBinaryTransport = {
			run: async (args) => (args.includes("--name-status") ? "A\0first\0A\0second\0" : "1\t0\tfile\n"),
			runBytes: async () => Buffer.from(`@@ -0,0 +1 @@\n${body}\n`),
		};
		const result = await new GitDiffClient(git).detailed("repo", []);
		expect(result.status).toBe("available");
		if (result.status !== "available") continue;
		expect(result.truncated).toBe(true);
		expect(result.files.map((file) => file.preview.kind)).toEqual(["truncated", "truncated"]);
	}
});

test("includes exactly 1000 newline-terminated lines or 256 KiB of UTF-8 patch data", async () => {
	const hunk = "@@ -0,0 +1 @@\n+";
	const text = "é".repeat(Math.floor((262144 - Buffer.byteLength(hunk) - 1) / 2));
	const exactBytes = `${hunk}${text}${"x".repeat(262144 - Buffer.byteLength(hunk + text) - 1)}\n`;
	const exactLines = `@@ -0,0 +1,999 @@\n${"+line\n".repeat(999)}`;
	for (const patch of [exactLines, exactBytes]) {
		const git: IGitBinaryTransport = {
			run: async (args) => (args.includes("--name-status") ? "A\0file\0" : "1\t0\tfile\n"),
			runBytes: async () => Buffer.from(patch),
		};
		const reader = new GitDiffClient(git);
		expect(await reader.section("repo", [])).toEqual({
			files: [{ path: "file", binary: false }],
			patch: patch === exactLines ? patch.slice(0, -1) : patch,
			truncated: false,
		});
		expect(await reader.detailed("repo", [])).toMatchObject({
			truncated: false,
			files: [{ preview: { kind: "text" } }],
		});
	}
});

test("untracked previews exclude ignored files and do not follow symlinks", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-untracked-"));
	const git = new GitTransport();
	try {
		await git.run(["-C", root, "init"]);
		await files.writeFile(join(root, ".gitignore"), "ignored\n");
		await files.writeFile(join(root, "ignored"), "secret\n");
		await files.writeFile(join(root, "plain"), "one\ntwo");
		await files.writeFile(join(root, ".forge-private"), "secret\n");
		await files.symlink("ignored", join(root, "link"));
		const reader = new WorkspaceDiffClient(null as never, git, files as never, new GitDiffClient(git));
		const result = await reader.detailedUntracked(root);
		expect(result.status).toBe("available");
		if (result.status !== "available") return;
		expect(result.files.map((file) => file.path)).not.toContain("ignored");
		expect(result.files.map((file) => file.path)).not.toContain(".forge-private");
		expect(result.truncated).toBe(true);
		expect(result.files).toContainEqual(expect.objectContaining({ path: "link", preview: { kind: "binary" } }));
		expect(result.files).toContainEqual(
			expect.objectContaining({
				path: "plain",
				preview: expect.objectContaining({
					kind: "text",
					hunks: [
						expect.objectContaining({
							lines: expect.arrayContaining([
								expect.objectContaining({ text: "one" }),
								expect.objectContaining({ kind: "marker" }),
							]),
						}),
					],
				}),
			}),
		);
	} finally {
		await git.close();
		await files.rm(root, { recursive: true, force: true });
	}
});

test("structured untracked previews are complete at the line limit and flag omitted lines", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-untracked-"));
	const git: IGitBinaryTransport = {
		run: async () => "plain\0",
		runBytes: async () => Buffer.alloc(0),
	};
	const reader = new WorkspaceDiffClient(null as never, git, files as never, new GitDiffClient(git));
	try {
		await files.writeFile(join(root, "plain"), "line\n".repeat(999));
		expect(await reader.detailedUntracked(root)).toMatchObject({
			truncated: false,
			files: [{ preview: { kind: "text" } }],
		});
		await files.writeFile(join(root, "plain"), "line\n".repeat(1000));
		expect(await reader.detailedUntracked(root)).toMatchObject({
			truncated: true,
			files: [{ preview: { kind: "truncated", hunks: [{ lines: expect.objectContaining({ length: 999 }) }] } }],
		});
	} finally {
		await files.rm(root, { recursive: true, force: true });
	}
});

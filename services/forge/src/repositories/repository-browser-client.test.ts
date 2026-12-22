import { tmpdir } from "node:os";
import { join } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { afterEach, expect, test } from "vitest";

import { GitError, GitTransport, type IGitRuntime } from "./git-transport.ts";
import { RepositoryBrowserClient } from "./repository-browser-client.ts";
import { RepositoryClient } from "./repository-client.ts";

const id = "123e4567-e89b-42d3-a456-426614174000";
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const fn of cleanup.splice(0).reverse()) await fn();
});
/** Wraps the real transport to count path-scoped Git log subprocesses without faking Git output. */
class CountingGit implements IGitRuntime {
	logs = 0;
	totalRuns = 0;
	readonly calls: string[] = [];
	private activeLogs = 0;
	maxActiveLogs = 0;
	failPaths = new Set<string>();
	failAllLogs = 0;
	logDelayMs = 0;
	constructor(private readonly inner: IGitRuntime) {}
	async run(arguments_: string[], input?: string, signal?: AbortSignal): Promise<string> {
		this.totalRuns++;
		this.calls.push(arguments_.join(" "));
		if (!arguments_.includes("log")) return this.inner.run(arguments_, input, signal);
		this.logs++;
		this.activeLogs++;
		this.maxActiveLogs = Math.max(this.maxActiveLogs, this.activeLogs);
		try {
			if (this.failAllLogs > 0) {
				this.failAllLogs--;
				throw new GitError();
			}
			const path = arguments_.at(-1);
			if (path !== undefined && this.failPaths.has(path)) throw new GitError();
			if (this.logDelayMs > 0) await sleep(this.logDelayMs);
			return await this.inner.run(arguments_, input, signal);
		} finally {
			this.activeLogs--;
		}
	}
	runBytes(arguments_: string[]): Promise<Buffer> {
		return this.inner.runBytes(arguments_);
	}
	close(): Promise<void> {
		return this.inner.close();
	}
}
const setup = async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-browser-"));
	cleanup.push(() => files.rm(root, { recursive: true, force: true }));
	const git = new GitTransport();
	cleanup.push(() => git.close());
	const counting = new CountingGit(git);
	const repositories = new RepositoryClient(root, [], files, counting);
	await repositories.prepare(id);
	const checkout = join(root, "checkout");
	await git.run(["init", "--initial-branch=main", checkout]);
	const run = (args: string[]) =>
		git.run(["-C", checkout, "-c", "user.name=Owner", "-c", "user.email=owner@example.com", ...args]);
	await files.mkdir(join(checkout, "src"));
	await files.writeFile(join(checkout, "README.md"), "# Hello\n");
	await files.writeFile(join(checkout, "src", "app.ts"), "export const value = 1;\n");
	await files.symlink("README.md", join(checkout, "link"));
	await run(["add", "."]);
	await run(["commit", "-m", "Initial files"]);
	const first = (await run(["rev-parse", "HEAD"])).trim();
	await run(["switch", "-c", "feature/nested"]);
	await files.writeFile(join(checkout, "README.md"), "# Feature\n");
	await run(["commit", "-am", "Feature documentation"]);
	await run([
		"-c",
		"protocol.file.allow=always",
		"push",
		join(root, "repositories", `${id}.git`),
		"main",
		"feature/nested",
	]);
	const client = new RepositoryBrowserClient(root, counting, repositories);
	// Fixture creation used Git directly; count only browser-client activity below.
	counting.totalRuns = 0;
	counting.logs = 0;
	return { client, first, checkout, counting, root, run };
};

test("branches, trees, last-change metadata, files and paginated history follow the selected branch", async () => {
	const { client, first } = await setup();
	expect((await client.branches(id)).map((b) => b.name)).toEqual(["feature/nested", "main"]);
	const tree = await client.tree(id, "feature/nested", "");
	expect(tree.entries.map((e) => e.name)).toEqual(["src", "README.md"]);
	expect(tree.truncated).toBe(false);
	const metadata = await client.treeMetadata(id, tree.head, "");
	expect(metadata.head).toBe(tree.head);
	const commits = new Map(metadata.entries.map((entry) => [entry.path, entry.lastCommit]));
	expect(commits.get("README.md")?.subject).toBe("Feature documentation");
	expect(commits.get("src")?.sha).toBe(first);
	expect(commits.has("link")).toBe(false);
	for (const commit of commits.values()) expect(Number.isNaN(Date.parse(commit!.date))).toBe(false);
	expect((await client.tree(id, "main", "src")).entries.at(0)?.path).toBe("src/app.ts");
	expect((await client.file(id, "main", "README.md")).content).toBe("# Hello\n");
	expect((await client.file(id, "feature/nested", "README.md")).content).toBe("# Feature\n");
	const history = await client.history(id, "feature/nested", 0, 1);
	expect(history.commits.map((c) => c.subject)).toEqual(["Feature documentation"]);
	expect(history.hasMore).toBe(true);
	expect((await client.history(id, "feature/nested", 1, 1)).commits.at(0)?.sha).toBe(first);
	expect((await client.history(id, "main", 0, 30)).commits).toHaveLength(1);
});

test("invalid refs, traversal, missing files and symlink blobs fail safely", async () => {
	const { client } = await setup();
	for (const branch of ["--all", "main^{tree}", "main:README.md", "missing"]) {
		await expect(client.tree(id, branch, "")).rejects.toMatchObject({ code: "invalid-request" });
	}
	await expect(client.file(id, "main", "../secret")).rejects.toMatchObject({ code: "invalid-request" });
	await expect(client.file(id, "main", "missing")).rejects.toMatchObject({ code: "file-not-found" });
	await expect(client.file(id, "main", "link")).rejects.toMatchObject({ code: "file-unsupported" });
});

test("empty repositories have no fabricated branches", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-empty-"));
	cleanup.push(() => files.rm(root, { recursive: true, force: true }));
	const git = new GitTransport();
	cleanup.push(() => git.close());
	const repositories = new RepositoryClient(root, [], files, git);
	await repositories.prepare(id);
	expect(await new RepositoryBrowserClient(root, git, repositories).branches(id)).toEqual([]);
});

test("one branch commit applies all drafts atomically without altering other branches or checkout files", async () => {
	const { client, checkout } = await setup();
	const head = (await client.tree(id, "feature/nested", "")).head;
	const main = await client.tree(id, "main", "");
	const result = await client.commit(id, {
		branch: "feature/nested",
		expectedHead: head,
		message: "Batch edit",
		files: [
			{ path: "README.md", content: "# Updated\n" },
			{ path: "new/nested.ts", content: "export {};\n" },
		],
	});
	expect(result.head).not.toBe(head);
	expect((await client.file(id, "feature/nested", "README.md")).content).toBe("# Updated\n");
	expect((await client.file(id, "feature/nested", "new/nested.ts")).content).toBe("export {};\n");
	expect(await client.tree(id, "main", "")).toEqual(main);
	expect(await files.readFile(join(checkout, "README.md"))).toBe("# Feature\n");
	expect((await client.history(id, "feature/nested", 0, 30)).commits.map((c) => c.subject)).toEqual([
		"Batch edit",
		"Feature documentation",
		"Initial files",
	]);
	await expect(
		client.commit(id, {
			branch: "feature/nested",
			expectedHead: head,
			message: "Stale",
			files: [{ path: "README.md", content: "overwrite" }],
		}),
	).rejects.toMatchObject({ code: "workspace-conflict" });
	expect((await client.file(id, "feature/nested", "README.md")).content).toBe("# Updated\n");
});

test("concurrent commits publish exactly one complete batch", async () => {
	const { client, first } = await setup();
	const results = await Promise.allSettled(
		["one", "two"].map((content) =>
			client.commit(id, {
				branch: "main",
				expectedHead: first,
				message: content,
				files: [
					{ path: "README.md", content },
					{ path: "src/app.ts", content },
				],
			}),
		),
	);
	expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
	const failure = results.find((result) => result.status === "rejected");
	expect(failure?.status === "rejected" && failure.reason.code).toBe("workspace-conflict");
	expect((await client.file(id, "main", "README.md")).content).toBe(
		(await client.file(id, "main", "src/app.ts")).content,
	);
});

test("owner commits may target main; unsafe paths, duplicate drafts and symlink replacement fail before ref updates", async () => {
	const { client, first } = await setup();
	for (const paths of [["../secret"], ["link/child"], ["link"], ["README.md", "README.md"], ["src", "src/app.ts"]]) {
		await expect(
			client.commit(id, {
				branch: "main",
				expectedHead: first,
				message: "Invalid",
				files: paths.map((path) => ({ path, content: "x" })),
			}),
		).rejects.toBeDefined();
		expect((await client.tree(id, "main", "")).head).toBe(first);
	}
	await client.commit(id, {
		branch: "main",
		expectedHead: first,
		message: "Owner edit",
		files: [{ path: "src/app.ts", content: "export const value = 2;\n" }],
	});
	expect((await client.file(id, "main", "src/app.ts")).content).toBe("export const value = 2;\n");
});

test("committed listings issue zero path-scoped logs and repeated visits reuse cached values", async () => {
	const { client, counting, first } = await setup();
	const tree = await client.tree(id, "main", "");
	expect(tree.head).toBe(first);
	expect(tree.entries.map((e) => e.name)).toEqual(["src", "README.md"]);
	// Repository verification, branch resolution and listing only; no enrichment logs.
	expect(counting.logs).toBe(0);
	expect(counting.totalRuns).toBe(3);
	const metadata = await client.treeMetadata(id, tree.head, "");
	expect(counting.logs).toBe(2);
	const before = counting.totalRuns;
	expect(await client.treeMetadata(id, tree.head, "")).toEqual(metadata);
	expect(counting.logs).toBe(2);
	expect(counting.totalRuns - before).toBe(3);
});

test("last-commit metadata matches direct Git log for files, directories, renames, merges and literal paths", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-history-"));
	cleanup.push(() => files.rm(root, { recursive: true, force: true }));
	const git = new GitTransport();
	cleanup.push(() => git.close());
	const counting = new CountingGit(git);
	const repositories = new RepositoryClient(root, [], files, counting);
	await repositories.prepare(id);
	const checkout = join(root, "checkout");
	await git.run(["init", "--initial-branch=main", checkout]);
	const run = (args: string[]) =>
		git.run(["-C", checkout, "-c", "user.name=Owner", "-c", "user.email=owner@example.com", ...args]);
	await files.mkdir(join(checkout, "dir"));
	await files.writeFile(join(checkout, "keep.txt"), "one\n");
	await files.writeFile(join(checkout, "dir", "nested.txt"), "nested one\n");
	await files.writeFile(join(checkout, "odd#name [1]*.md"), "literal\n");
	await run(["add", "."]);
	await run(["commit", "-m", "Initial files"]);
	await run(["switch", "-c", "side"]);
	await files.writeFile(join(checkout, "side.txt"), "side\n");
	await run(["add", "side.txt"]);
	await run(["commit", "-m", "Side work"]);
	await run(["switch", "main"]);
	await run(["mv", "keep.txt", "renamed.txt"]);
	await files.writeFile(join(checkout, "dir", "nested.txt"), "nested two\n");
	await files.rm(join(checkout, "odd#name [1]*.md"));
	await run(["add", "-A"]);
	await run(["commit", "-m", "Rename and update"]);
	await run(["merge", "--no-ff", "-m", "Merge side", "side"]);
	await run(["-c", "protocol.file.allow=always", "push", join(root, "repositories", `${id}.git`), "main"]);
	const client = new RepositoryBrowserClient(root, counting, repositories);
	const tree = await client.tree(id, "main", "");
	expect(tree.entries.map((e) => e.name)).toEqual(["dir", "renamed.txt", "side.txt"]);
	const metadata = await client.treeMetadata(id, tree.head, "");
	const paths = new Set(metadata.entries.map((entry) => entry.path));
	expect(paths.has("renamed.txt")).toBe(true);
	expect(paths.has("side.txt")).toBe(true);
	expect(paths.has("odd#name [1]*.md")).toBe(false);
	expect(paths.has("dir/nested.txt")).toBe(false);
	for (const entry of metadata.entries) {
		const direct = await git.run([
			"--literal-pathspecs",
			"-C",
			join(root, "repositories", `${id}.git`),
			"log",
			"--no-show-signature",
			"--max-count=1",
			"--format=%H%x00%s%x00%an%x00%cI%x00",
			tree.head,
			"--",
			entry.path,
		]);
		const parts = direct.split("\0");
		expect(entry.lastCommit).toMatchObject({
			sha: parts[0]!.trim(),
			subject: parts[1],
			author: parts[2],
			date: parts[3],
		});
	}
});

test("metadata validates heads and directories safely and keeps symlinks out of listings", async () => {
	const { client } = await setup();
	const tree = await client.tree(id, "main", "");
	for (const head of ["HEAD", "main", "a".repeat(39), "z".repeat(40)])
		await expect(client.treeMetadata(id, head, "")).rejects.toMatchObject({ code: "invalid-request" });
	await expect(client.treeMetadata(id, tree.head, "../secret")).rejects.toMatchObject({ code: "invalid-request" });
	await expect(client.treeMetadata(id, "f".repeat(40), "")).rejects.toMatchObject({ code: "file-not-found" });
	await expect(client.treeMetadata(id, tree.head, "missing")).rejects.toMatchObject({ code: "file-not-found" });
	const entries = (await client.treeMetadata(id, tree.head, "src")).entries;
	expect(entries.map((entry) => entry.path)).toEqual(["src/app.ts"]);
});

test("a 1,001-entry directory truncates in listing order and bounds cold enrichment logs", async () => {
	const { client, counting, checkout, run, root } = await setup();
	await run(["switch", "main"]);
	await files.mkdir(join(checkout, "many"));
	for (let index = 0; index < 1001; index++)
		await files.writeFile(join(checkout, "many", `file-${index}.txt`), "content\n");
	await run(["add", "many"]);
	await run(["commit", "-m", "Many files"]);
	await run(["-c", "protocol.file.allow=always", "push", join(root, "repositories", `${id}.git`), "main"]);
	const tree = await client.tree(id, "main", "many");
	expect(tree.truncated).toBe(true);
	expect(tree.entries).toHaveLength(1000);
	expect(counting.logs).toBe(0);
	const coldRuns = counting.totalRuns;
	const repeat = await client.tree(id, "main", "many");
	expect(repeat.entries.map((entry) => entry.path)).toEqual(tree.entries.map((entry) => entry.path));
	expect(counting.totalRuns - coldRuns).toBe(3);
	const logsBefore = counting.logs;
	const runsBefore = counting.totalRuns;
	const metadata = await client.treeMetadata(id, tree.head, "many");
	expect(metadata.entries).toHaveLength(1000);
	expect(counting.logs - logsBefore).toBe(1000);
	expect(counting.totalRuns - runsBefore).toBe(1003);
	expect(await client.treeMetadata(id, tree.head, "many")).toEqual(metadata);
	expect(counting.logs - logsBefore).toBe(1000);
	expect(counting.totalRuns - runsBefore).toBe(1006);
}, 120_000);

test("metadata cache is shared across branches at the same head but isolated per repository and head", async () => {
	const { client, counting, first, run, root } = await setup();
	const tree = await client.tree(id, "main", "");
	const logsBefore = counting.logs;
	await client.treeMetadata(id, tree.head, "");
	expect(counting.logs - logsBefore).toBe(2);
	// An alias branch at the same head resolves the same enrichment keys.
	await run([
		"-c",
		"protocol.file.allow=always",
		"push",
		join(root, "repositories", `${id}.git`),
		`${first}:refs/heads/alias`,
	]);
	expect((await client.branches(id)).find((branch) => branch.name === "alias")?.sha).toBe(first);
	const runsBefore = counting.totalRuns;
	await client.treeMetadata(id, first, "");
	expect(counting.logs).toBe(logsBefore + 2);
	expect(counting.totalRuns - runsBefore).toBe(3);
	// A new head triggers fresh lookups; the previous head stays cached for later visits.
	const advanced = await client.tree(id, "feature/nested", "");
	expect(advanced.head).not.toBe(first);
	await client.treeMetadata(id, advanced.head, "");
	expect(counting.logs - logsBefore).toBe(4);
	const runsBeforeSecond = counting.totalRuns;
	await client.treeMetadata(id, first, "");
	expect(counting.logs - logsBefore).toBe(4);
	expect(counting.totalRuns - runsBeforeSecond).toBe(3);
});

test("concurrent identical lookups share in-flight logs and cap concurrency at eight", async () => {
	const { client, counting, checkout, run, root } = await setup();
	await run(["switch", "main"]);
	await files.mkdir(join(checkout, "batch"));
	for (let index = 0; index < 20; index++)
		await files.writeFile(join(checkout, "batch", `file-${index}.txt`), "content\n");
	await run(["add", "batch"]);
	await run(["commit", "-m", "Batch files"]);
	await run(["-c", "protocol.file.allow=always", "push", join(root, "repositories", `${id}.git`), "main"]);
	const tree = await client.tree(id, "main", "batch");
	counting.logDelayMs = 5;
	const logsBefore = counting.logs;
	const [one, two] = await Promise.all([
		client.treeMetadata(id, tree.head, "batch"),
		client.treeMetadata(id, tree.head, "batch"),
	]);
	expect(two.entries).toEqual(one.entries);
	expect(counting.logs - logsBefore).toBe(20);
	expect(counting.maxActiveLogs).toBe(8);
});

test("failed lookups retry on later visits while successful results persist", async () => {
	const { client, counting } = await setup();
	const tree = await client.tree(id, "feature/nested", "");
	counting.failPaths.add("README.md");
	await expect(client.treeMetadata(id, tree.head, "")).rejects.toMatchObject({ code: "workspace-unavailable" });
	counting.failPaths.clear();
	const logsBefore = counting.logs;
	const retried = await client.treeMetadata(id, tree.head, "");
	expect(counting.logs - logsBefore).toBeGreaterThanOrEqual(1);
	const settled = counting.logs;
	expect(await client.treeMetadata(id, tree.head, "")).toEqual(retried);
	expect(counting.logs).toBe(settled);
});

test("the last-commit cache evicts the oldest completed values beyond 4,096 keys", async () => {
	const { client, counting, checkout, run, root } = await setup();
	await run(["switch", "main"]);
	await files.mkdir(join(checkout, "evict"));
	const heads: string[] = [];
	for (let revision = 1; revision <= 6; revision++) {
		for (let index = 0; index < 1000; index++)
			await files.writeFile(join(checkout, "evict", `file-${index}.txt`), `content ${revision}\n`);
		await run(["add", "evict"]);
		await run(["commit", "-m", `Evict batch ${revision}`]);
		await run(["-c", "protocol.file.allow=always", "push", join(root, "repositories", `${id}.git`), "main"]);
		heads.push((await run(["rev-parse", "HEAD"])).trim());
	}
	for (const head of heads) {
		expect((await client.treeMetadata(id, head, "evict")).entries).toHaveLength(1000);
	}
	expect(counting.logs).toBe(6000);
	// The oldest head fell out of the bounded cache; the newest head stays warm.
	const before = counting.logs;
	expect((await client.treeMetadata(id, heads[0]!, "evict")).entries).toHaveLength(1000);
	expect(counting.logs - before).toBe(1000);
	const settled = counting.logs;
	expect((await client.treeMetadata(id, heads.at(-1)!, "evict")).entries).toHaveLength(1000);
	expect(counting.logs).toBe(settled);
}, 120_000);

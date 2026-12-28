import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import * as files from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { parseYaml } from "@forge/backend-infrastructure/yaml";
import { defaultForgeSettings } from "@forge/contracts/settings";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test, vi } from "vitest";

import { AccountProcess } from "../../src/accounts/account-process.ts";
import { CodexConnection } from "../../src/accounts/codex-connection.ts";
import { AgentThreadStore } from "../../src/agents/agent-thread-store.ts";
import { Configuration } from "../../src/config/configuration.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { Lifecycle } from "../../src/http/lifecycle.ts";
import { StaticAssets } from "../../src/http/static-assets.ts";
import type { PrivateMcpOptions } from "../../src/mcp/private-http-listener.ts";
import { ProjectStore } from "../../src/projects/project-store.ts";
import { RemoteTestStore } from "../../src/remote-tests/store.ts";
import { GitTransport } from "../../src/repositories/git-transport.ts";
import { RepositoryClient } from "../../src/repositories/repository-client.ts";
import { SettingsStore } from "../../src/settings/settings-store.ts";
import { start } from "../../src/start.ts";
import { TaskAgentStore } from "../../src/task-agents/task-agent-store.ts";
import { TicketStore } from "../../src/tickets/ticket-store.ts";
import { TicketWorkflowService } from "../../src/tickets/ticket-workflow-service.ts";
import { TicketWorkflowStore } from "../../src/tickets/ticket-workflow-store.ts";

test.each(["active", "settled"] as const)(
	"remote test through Forge MCP with an Implementer whose turn is %s",
	async (turnState) => {
		const root = await files.mkdtemp(join(tmpdir(), "forge-remote-mcp-"));
		const lifecycle = new Lifecycle();
		const db = new SqliteDatabase(join(root, "forge.sqlite"));
		const git = new GitTransport();
		const client = new Client({ name: "remote-test-fixture", version: "1" });
		const runner = Promise.withResolvers<void>();
		const owner = { username: "owner" };
		const repository = "owner/ci";
		const remote = join(root, "remote.git");
		const pathToRuns = `/repos/${repository}/actions/runs`;
		const logPath = `repos/${repository}/actions/jobs/101/logs`;
		let log = "";
		let logReads = 0;
		let attempt: Record<string, unknown> | undefined;
		const pushes: string[][] = [];
		const umask = process.umask();
		try {
			await db.initialize();
			const settings = new SettingsStore(db);
			await settings.initialize();
			await settings.save({
				...defaultForgeSettings,
				ciProvider: { kind: "github-actions", repository },
			});
			await db.run("UPDATE forge_settings SET payload=json_set(payload, '$.defaultAgentModel', 'gpt-5.4')");

			vi.spyOn(Configuration.prototype, "load").mockReturnValue({
				owner: owner.username,
				origin: "https://forge.test",
				dataDirectory: root,
				port: 0,
				importHosts: [],
			});
			vi.spyOn(StaticAssets.prototype, "read").mockResolvedValue({
				bytes: Buffer.from("<!doctype html>"),
				type: "text/html",
				immutable: false,
			});
			const executable = join(root, "agent-peer");
			await files.writeFile(
				executable,
				`#!${process.execPath}\n${await files.readFile(fileURLToPath(new URL("../fixtures/agent-peer.mjs", import.meta.url)))}`,
				{ mode: 0o700 },
			);
			const peer = new AccountProcess(
				{
					dataDirectory: root,
					path: process.env["PATH"] ?? "",
					codexExecutable: executable,
					githubExecutable: "unused",
				},
				sleep,
			);
			await peer.initialize();
			const spawnPeer = peer.spawn.bind(peer);
			vi.spyOn(AccountProcess.prototype, "spawn").mockImplementation((spec) => {
				if (spec.program === "codex") return spawnPeer(spec);
				if (spec.arguments[0] === "auth") {
					expect(spec.arguments).toEqual(["auth", "token", "--hostname", "github.com"]);
					spec.onOutput("fixture-token\n");
				} else {
					expect(spec.arguments).toEqual(["api", "--hostname", "github.com", logPath]);
					logReads++;
					spec.onOutput(log);
				}
				return { done: Promise.resolve(0), write: () => {}, stop: async () => {} };
			});
			const request = CodexConnection.prototype.request;
			const connection = Promise.withResolvers<CodexConnection>();
			const rpc = vi.spyOn(CodexConnection.prototype, "request").mockImplementation(function (
				this: CodexConnection,
				...args
			) {
				connection.resolve(this);
				if (args[0] === "account/read")
					return Promise.resolve({
						account: { type: "chatgpt", email: owner.username, planType: "plus" },
						requiresOpenaiAuth: true,
					});
				return request.apply(this, args);
			});
			const turns = () => rpc.mock.calls.filter(([method]) => method === "turn/start" || method === "turn/steer");
			const tick = TicketWorkflowService.prototype.tick;
			const scheduler = Promise.withResolvers<TicketWorkflowService>();
			vi.spyOn(TicketWorkflowService.prototype, "tick").mockImplementation(function (
				this: TicketWorkflowService,
				actor,
			) {
				scheduler.resolve(this);
				return tick.call(this, actor);
			});

			await git.run(["init", "--bare", remote]);
			const runGit = GitTransport.prototype.run;
			vi.spyOn(GitTransport.prototype, "run").mockImplementation(function (
				this: GitTransport,
				args,
				input,
				signal,
			) {
				if (!args.includes(`https://github.com/${repository}.git`))
					return runGit.call(this, args, input, signal);
				pushes.push(args);
				return runGit.call(
					this,
					[
						"-c",
						"protocol.file.allow=always",
						...args.map((arg) => (arg === `https://github.com/${repository}.git` ? remote : arg)),
					],
					input,
					signal,
				);
			});
			const fetchLocal = globalThis.fetch;
			vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
				const url = new URL(input instanceof Request ? input.url : input);
				if (url.hostname === "127.0.0.1") return fetchLocal(input, init);
				if (url.origin !== "https://api.github.com") return new Response(null, { status: 503 });
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-token");
				if (url.pathname === `/repos/${repository}` || url.searchParams.get("per_page") === "1")
					return Response.json({ private: true });
				if (url.pathname === pathToRuns) {
					const branch = url.searchParams.get("branch")!;
					const head = (await git.run(["-C", remote, "rev-parse", `refs/heads/${branch}`])).trim();
					expect(url.searchParams.get("head_sha")).toBe(head);
					attempt = {
						id: 17,
						run_attempt: 1,
						path: `.github/workflows/forge-remote-tests-${branch.split("/")[1]}.yml`,
						head_branch: branch,
						head_sha: head,
						event: "push",
						repository: { full_name: repository },
						status: "completed",
						conclusion: "failure",
					};
					return Response.json({
						total_count: 2,
						workflow_runs: [
							{ ...attempt, id: 16, path: ".github/workflows/ci.yml" },
							{ ...attempt, run_attempt: 2 },
						],
					});
				}
				if (url.pathname === `${pathToRuns}/17/attempts/1`) {
					await runner.promise;
					return Response.json(attempt);
				}
				expect(url.pathname).toBe(`${pathToRuns}/17/attempts/1/jobs`);
				return Response.json({
					total_count: 1,
					jobs: [{ id: 101, name: "remote-test", status: "completed", conclusion: "failure" }],
				});
			});

			await start(lifecycle);
			const workflow = await scheduler.promise;
			const project = {
				id: randomUUID(),
				name: "Project",
				status: "ready" as const,
				createdAt: new Date().toISOString(),
			};
			await new ProjectStore(db).insert(project);
			await new RepositoryClient(root, [], files, git).prepare(project.id);
			const [implementer] = await new TaskAgentStore(db).list();
			expect(implementer).toBeDefined();
			const ticket = await new TicketStore(db).insert(
				{
					title: "Remote test",
					description: "",
					projectId: project.id,
					executionSettings: { workflowPreset: "one-shot", implementerAgentId: implementer!.id },
				},
				project.createdAt,
			);
			await workflow.move(owner, ticket, { status: "todo" });
			const workflows = new TicketWorkflowStore(db);
			await vi.waitFor(async () => expect(await workflows.get(ticket.id)).toMatchObject({ state: "running" }), {
				timeout: 5000,
			});
			const job = (await workflows.get(ticket.id))!;
			const threads = new AgentThreadStore(db);
			const thread = (await threads.get(job.implementerId!))!;
			const threadStart = rpc.mock.calls.find(([method]) => method === "thread/start");
			expect(threadStart).toBeDefined();
			const { config } = threadStart![1] as { config: Record<string, PrivateMcpOptions> };
			const remoteTestOptions = config["mcp_servers.forge_remote_tests"]!;
			expect(turns()[0]?.[1]).toMatchObject({
				input: [expect.objectContaining({ text: expect.stringContaining("forge_remote_tests.run_command") })],
			});
			await client.connect(
				new StreamableHTTPClientTransport(new URL(remoteTestOptions.url), {
					requestInit: { headers: remoteTestOptions.http_headers },
				}),
			);

			const worktree = join(root, "worktrees", job.workspaceId!);
			const worktreeGit = (...args: string[]) => git.run(["-C", worktree, ...args]);
			await files.writeFile(join(worktree, "changed.txt"), "committed\n");
			await files.writeFile(join(worktree, "deleted.txt"), "remove\n");
			await files.writeFile(join(worktree, ".gitignore"), "*.ignored\n");
			await worktreeGit("add", ".");
			await worktreeGit(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.test",
				"commit",
				"-m",
				"Fixture files",
			);
			await files.writeFile(join(worktree, "changed.txt"), "staged\n");
			await worktreeGit("add", "changed.txt");
			await files.writeFile(join(worktree, "changed.txt"), "working\n");
			await files.writeFile(join(worktree, "staged.txt"), "staged only\n");
			await worktreeGit("add", "staged.txt");
			await files.rm(join(worktree, "deleted.txt"));
			await files.writeFile(join(worktree, "untracked.txt"), "untracked\n");
			await files.writeFile(join(worktree, "secret.ignored"), "fixture ignored file\n");
			const head = (await worktreeGit("rev-parse", "HEAD")).trim();
			const status = await worktreeGit("status", "--porcelain");
			const index = await worktreeGit("ls-files", "--stage");
			const command =
				"set -e\ntest ! -e deleted.txt && test ! -e secret.ignored || exit 1\ncat changed.txt staged.txt untracked.txt\nprintf 'stderr\\n' >&2\nexit 23";
			const submission = await client.callTool({ name: "run_command", arguments: { command } });
			expect(submission.isError).not.toBe(true);
			const { jobId } = submission.structuredContent as { jobId: string };
			const getLogs = () => client.callTool({ name: "get_logs", arguments: { jobId } });
			expect(await getLogs()).toMatchObject({
				structuredContent: { status: "pending", exitCode: null, output: "" },
			});
			expect(logReads).toBe(0);
			await vi.waitFor(() => expect(attempt).toBeDefined());
			const branch = `forge-remote-tests/${jobId}`;
			expect(pushes).toEqual([expect.arrayContaining([`--force-with-lease=refs/heads/${branch}:`])]);
			const ref = `refs/heads/${branch}`;
			expect((await git.run(["-C", remote, "rev-parse", `${ref}^`])).trim()).toBe(head);
			expect((await worktreeGit("rev-parse", "HEAD")).trim()).toBe(head);
			expect(await worktreeGit("status", "--porcelain")).toBe(status);
			expect(await worktreeGit("ls-files", "--stage")).toBe(index);

			const checkout = join(root, "runner");
			await git.run(["-C", remote, "worktree", "add", "--detach", checkout, ref]);
			const workflowPath = join(checkout, `.github/workflows/forge-remote-tests-${jobId}.yml`);
			const source = await files.readFile(workflowPath);
			expect(source).toBeDefined();
			const yaml = parseYaml(source!, workflowPath) as {
				jobs: { "remote-test": { steps: { run?: string }[] } };
			};
			const result = spawnSync("bash", ["-e", "-o", "pipefail", "-c", yaml.jobs["remote-test"].steps[1]!.run!], {
				cwd: checkout,
				encoding: "utf8",
				timeout: 5000,
			});
			expect(result.status).toBe(23);
			log = [
				"checkout setup",
				...result.stdout.trimEnd().split("\n"),
				"##[error]Process completed with exit code 23.",
			]
				.map((line) => `2026-01-01T01:02:03.1234567Z ${line}\n`)
				.join("");

			if (turnState === "settled") {
				await (
					await connection.promise
				).request("turn/interrupt", {
					threadId: thread.codexId,
					turnId: job.turnId,
				});
				await vi.waitFor(async () => expect((await threads.get(thread.id))?.status).toBe("interrupted"));
				expect(await client.callTool({ name: "run_command", arguments: { command } })).toMatchObject({
					isError: true,
					structuredContent: { code: "inactive-implementer" },
				});
			}
			runner.resolve();
			const jobs = new RemoteTestStore(db);
			await vi.waitFor(
				async () =>
					expect(await jobs.get(thread.id, jobId)).toMatchObject({
						status: "failed",
						exitCode: 23,
						runId: 17,
						attempt: 1,
						completionDecided: true,
					}),
				{ timeout: 5000 },
			);
			if (turnState === "active") {
				await vi.waitFor(() => expect(turns()).toHaveLength(2));
				expect(turns()[1]).toEqual([
					"turn/steer",
					{
						threadId: thread.codexId,
						expectedTurnId: job.turnId,
						input: [
							{
								type: "text",
								text: `Remote test ${jobId} finished with status failed. Exit code 23. Use forge_remote_tests.get_logs.`,
								text_elements: [],
							},
						],
					},
				]);
			}
			expect(await getLogs()).toMatchObject({
				structuredContent: {
					status: "failed",
					exitCode: 23,
					output: "working\nstaged only\nuntracked\nstderr\n",
					truncated: false,
					detail: null,
				},
			});
			expect(await db.all("SELECT id FROM pipeline_runs")).toEqual([]);
			await client.close();
			await lifecycle.shutdown();
			expect(turns().map(([method]) => method)).toEqual(
				turnState === "active" ? ["turn/start", "turn/steer"] : ["turn/start"],
			);
		} finally {
			runner.resolve();
			await client.close();
			await lifecycle.shutdown();
			await git.close();
			await db.close();
			vi.unstubAllGlobals();
			vi.restoreAllMocks();
			process.umask(umask);
			await files.rm(root, { recursive: true, force: true });
		}
	},
	30_000,
);

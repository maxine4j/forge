import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import * as files from "@forge/backend-infrastructure/file";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { expect, test, vi } from "vitest";

import { AccountProcess } from "../../src/accounts/account-process.ts";
import { CodexConnection } from "../../src/accounts/codex-connection.ts";
import { CodexAgentClient } from "../../src/codex/codex-agent-client.ts";
import { releaseWorktree } from "../../src/codex/worktree-release.ts";
import { backlogFixture, owner } from "../fixtures/backlog.ts";

test("pinned Codex preserves TypeScript isolation and backlog writes across resume and restart", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-typescript-codex-"));
	const require = createRequire(import.meta.url);
	const database = join(root, "forge.sqlite");
	let backlog = await backlogFixture(database);
	let backlogListener = await backlog.listener();
	const projectId = await backlog.project("Codex fixture");
	const inferenceRequests: string[] = [];
	let pendingWrite: { title: string; callId: string } | undefined;
	const inference = createServer((request, response) => {
		let body = "";
		request.setEncoding("utf8");
		request.on("data", (chunk: string) => {
			body += chunk;
		});
		request.on("end", () => {
			inferenceRequests.push(body);
			const id = `fixture-${inferenceRequests.length}`;
			const output =
				pendingWrite && body.includes(pendingWrite.title) && !body.includes(pendingWrite.callId)
					? {
							id: `fc-${id}`,
							type: "function_call",
							namespace: "mcp__forge_backlog",
							name: "create_ticket",
							call_id: pendingWrite.callId,
							arguments: JSON.stringify({ title: pendingWrite.title }),
							status: "completed",
						}
					: {
							id: `msg-${id}`,
							type: "message",
							role: "assistant",
							content: [{ type: "output_text", text: "Fixture history" }],
						};
			response.writeHead(200, { "content-type": "text/event-stream" });
			for (const event of [
				{ type: "response.created", response: { id } },
				{
					type: "response.output_item.done",
					output_index: 0,
					item: output,
				},
				{
					type: "response.completed",
					response: {
						id,
						status: "completed",
						output: [output],
						usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
					},
				},
			])
				response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
			response.end();
		});
	});
	await new Promise<void>((resolve) => inference.listen(0, "127.0.0.1", resolve));
	const address = inference.address();
	if (!address || typeof address === "string") throw new Error("Missing inference listener");
	const provider = { kind: "ollama", endpoint: `http://127.0.0.1:${address.port}/v1`, model: "fixture" } as const;
	const connection = new CodexConnection(
		new AccountProcess(
			{
				dataDirectory: root,
				codexExecutable: resolve("node_modules/.bin/codex"),
				githubExecutable: "gh",
				path: process.env["PATH"] ?? "",
			},
			sleep,
		),
		sleep,
	);
	const client = new CodexAgentClient(
		connection,
		files.realpath,
		randomUUID,
		undefined,
		{
			command: process.execPath,
			bridge: resolve("dist/typescript-lsp/main.js"),
		},
		(project) => backlogListener.options(project),
	);
	try {
		const paths: string[] = [];
		for (const [name, type, value] of [
			["one", "string", "'one'"],
			["two", "number", "42"],
		]) {
			const checkout = join(root, name!);
			paths.push(checkout);
			await files.mkdir(join(checkout, "node_modules"), { recursive: true });
			await files.symlink(
				dirname(require.resolve("typescript/package.json")),
				join(checkout, "node_modules/typescript"),
			);
			await files.writeFile(join(checkout, "package.json"), "{}");
			await files.writeFile(
				join(checkout, "tsconfig.json"),
				'{"compilerOptions":{"strict":true},"include":["*.ts"]}',
			);
			await files.writeFile(
				join(checkout, "index.ts"),
				`export const value: ${type} = ${value};\nconsole.log(value);\n`,
			);
		}
		const ids = await Promise.all(paths.map((path) => client.start(path, provider, projectId)));
		await Promise.all(ids.map((id, index) => client.send(id, paths[index]!, "Record fixture history")));
		await vi.waitFor(
			() => {
				for (const id of ids) expect(client.read(id).status).toBe("completed");
			},
			{ timeout: 10000 },
		);
		const query = (id: string, tool = "hover") =>
			connection.request("mcpServer/tool/call", {
				threadId: id,
				server: "forge_typescript",
				tool,
				arguments: {
					path: "index.ts",
					...(tool === "hover" || tool === "references" ? { line: 0, character: 14 } : {}),
				},
			});
		const check = async () => {
			expect(JSON.stringify(await query(ids[0]!))).toContain("string");
			expect(JSON.stringify(await query(ids[1]!))).toContain("number");
			expect(JSON.stringify(await query(ids[0]!, "references"))).toContain("index.ts");
			expect(JSON.stringify(await query(ids[1]!, "diagnostics"))).toContain('"status":"ok"');
		};
		const createTicket = async (title: string, ticketId: string) => {
			const from = inferenceRequests.length;
			const callId = randomUUID();
			pendingWrite = { title, callId };
			await client.send(ids[0]!, paths[0]!, `Create a fixture ticket titled ${title}`);
			await vi.waitFor(() => expect(client.read(ids[0]!).status).toBe("completed"), { timeout: 10000 });
			pendingWrite = undefined;
			const requests = inferenceRequests.slice(from).map(
				(body) =>
					JSON.parse(body) as {
						tools: { name: string; tools?: { name: string }[] }[];
						input: { type: string; call_id?: string; output?: unknown }[];
					},
			);
			const tools = requests[0]?.tools.find(({ name }) => name === "mcp__forge_backlog")?.tools;
			expect(tools?.map(({ name }) => name).sort()).toEqual([
				"create_epic",
				"create_ticket",
				"update_epic",
				"update_ticket",
			]);
			const result = requests
				.flatMap(({ input }) => input)
				.find((item) => item.type === "function_call_output" && item.call_id === callId);
			expect(JSON.stringify(result?.output)).toContain(ticketId);
			const { Authorization } = backlogListener.options(projectId).http_headers;
			expect(inferenceRequests.slice(from).some((body) => body.includes(Authorization))).toBe(false);
			expect(await backlog.tickets.get(owner, ticketId)).toMatchObject({ title, projectId, status: "backlog" });
		};
		await createTicket("Before recovery", "TASK-1");
		await check();
		await client.resume(ids[0]!, paths[0]!, provider, projectId);
		await check();
		await backlogListener.close();
		await backlog.db.close();
		backlog = await backlogFixture(database);
		backlogListener = await backlog.listener();
		await connection.restart();
		expect(await client.reconcile(ids[0], paths[0], provider, projectId)).toEqual({ state: "inactive" });
		await createTicket("After recovery", "TASK-2");
		expect((await backlog.tickets.list(owner)).map(({ title }) => title)).toEqual([
			"Before recovery",
			"After recovery",
		]);
		await Promise.all(ids.map((id, index) => client.resume(id, paths[index]!, provider, projectId)));
		await check();
		await releaseWorktree(connection, paths[0]!, sleep);
		const loaded = (await connection.request("thread/loaded/list", { limit: 100 })) as { data: string[] };
		expect(loaded.data).not.toContain(ids[0]);
		expect(loaded.data).toContain(ids[1]);
		expect(JSON.stringify(await query(ids[1]!))).toContain("number");
		// Unloading preserves the rollout and allows an explicit resume.
		expect((await client.resume(ids[0]!, paths[0]!, provider, projectId)).items).toContainEqual(
			expect.objectContaining({ text: "Fixture history" }),
		);
		expect(JSON.stringify(await query(ids[0]!))).toContain("string");
	} finally {
		await connection.close();
		await backlogListener.close();
		await backlog.db.close();
		inference.closeAllConnections();
		await new Promise<void>((resolve) => inference.close(() => resolve()));
		await files.rm(root, { recursive: true, force: true });
	}
}, 120000);

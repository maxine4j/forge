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
import { WebPreviewMcpListener } from "../../src/web-preview/listener.ts";
import { WebPreviewState } from "../../src/web-preview/preview-state.ts";
import { backlogFixture, owner } from "../fixtures/backlog.ts";

test("pinned Codex preserves scoped TypeScript, backlog and preview tools across resume and restart", async () => {
	const root = await files.mkdtemp(join(tmpdir(), "forge-typescript-codex-"));
	const require = createRequire(import.meta.url);
	const database = join(root, "forge.sqlite");
	let backlog = await backlogFixture(database);
	let backlogListener = await backlog.listener();
	const projectId = await backlog.project("Codex fixture");
	const previews = new WebPreviewState();
	const previewListener = new WebPreviewMcpListener(previews, randomUUID);
	await previewListener.listen();
	const chatIds = [randomUUID(), randomUUID()];
	const inferenceRequests: string[] = [];
	const requestsSince = (from: number) =>
		inferenceRequests.slice(from).map(
			(body) =>
				JSON.parse(body) as {
					tools: { name: string; tools?: { name: string }[] }[];
					input: { type: string; call_id?: string; output?: unknown }[];
				},
		);
	let pendingWrite: { title: string; callId: string; url?: string } | undefined;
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
							namespace: pendingWrite.url ? "mcp__forge_web_preview" : "mcp__forge_backlog",
							name: pendingWrite.url ? "open_web_page" : "create_ticket",
							call_id: pendingWrite.callId,
							arguments: JSON.stringify(
								pendingWrite.url ? { url: pendingWrite.url } : { title: pendingWrite.title },
							),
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
		(chatId) => previewListener.options(chatId),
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
		const ids = await Promise.all(
			paths.map((path, index) => client.start(path, provider, projectId, chatIds[index])),
		);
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
		const preview = async (index: number, url: string) => {
			const from = inferenceRequests.length;
			const title = randomUUID();
			const callId = randomUUID();
			pendingWrite = { title, callId, url };
			await client.send(ids[index]!, paths[index]!, `Show the preview for fixture ${title}`);
			await vi.waitFor(() => expect(client.read(ids[index]!).status).toBe("completed"), { timeout: 10000 });
			pendingWrite = undefined;
			const requests = requestsSince(from);
			expect(
				requests[0]?.tools
					.find(({ name }) => name === "mcp__forge_web_preview")
					?.tools?.map(({ name }) => name),
			).toEqual(["open_web_page"]);
			return requests
				.flatMap(({ input }) => input)
				.find((item) => item.type === "function_call_output" && item.call_id === callId)?.output;
		};
		const show = async (index: number, path: string, revision: number) => {
			const url = `http://127.0.0.1:9000/${path}`;
			expect(await preview(index, url)).toContain(JSON.stringify({ revision }));
			expect(previews.get(chatIds[index]!)).toEqual({ url, revision, status: "requested" });
		};
		await show(0, "first", 1);
		await show(1, "independent", 1);
		await show(0, "replacement", 2);
		expect(JSON.stringify(await preview(0, "file:///tmp/invalid"))).toContain(
			"Provide an absolute HTTP or HTTPS URL",
		);
		expect(previews.view(chatIds[0]!)?.revision).toBe(2);
		const managed = await client.start(root, provider, projectId);
		const fromManaged = inferenceRequests.length;
		await client.send(managed, root, "Record managed fixture history");
		await vi.waitFor(() => expect(client.read(managed).status).toBe("completed"), { timeout: 10000 });
		expect(requestsSince(fromManaged)[0]?.tools.map(({ name }) => name)).not.toContain("mcp__forge_web_preview");
		const createTicket = async (title: string, ticketId: string) => {
			const from = inferenceRequests.length;
			const callId = randomUUID();
			pendingWrite = { title, callId };
			await client.send(ids[0]!, paths[0]!, `Create a fixture ticket titled ${title}`);
			await vi.waitFor(() => expect(client.read(ids[0]!).status).toBe("completed"), { timeout: 10000 });
			pendingWrite = undefined;
			const requests = requestsSince(from);
			const tools = requests[0]?.tools.find(({ name }) => name === "mcp__forge_backlog")?.tools;
			expect(tools?.map(({ name }) => name).sort()).toEqual([
				"create_epic",
				"create_ticket",
				"set_ticket_priority",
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
		await client.resume(ids[0]!, paths[0]!, provider, projectId, chatIds[0]);
		await show(0, "resumed", 3);
		await check();
		await backlogListener.close();
		await backlog.db.close();
		backlog = await backlogFixture(database);
		backlogListener = await backlog.listener();
		await connection.restart();
		expect(await client.reconcile(ids[0], paths[0], provider, projectId, chatIds[0])).toEqual({
			state: "inactive",
		});
		await show(0, "recovered", 4);
		expect(previews.get(chatIds[1]!)?.url).toBe("http://127.0.0.1:9000/independent");
		await createTicket("After recovery", "TASK-2");
		expect((await backlog.tickets.list(owner)).map(({ title }) => title)).toEqual([
			"Before recovery",
			"After recovery",
		]);
		await Promise.all(
			ids.map((id, index) => client.resume(id, paths[index]!, provider, projectId, chatIds[index])),
		);
		await check();
		await releaseWorktree(connection, paths[0]!, sleep);
		const loaded = (await connection.request("thread/loaded/list", { limit: 100 })) as { data: string[] };
		expect(loaded.data).not.toContain(ids[0]);
		expect(loaded.data).toContain(ids[1]);
		expect(JSON.stringify(await query(ids[1]!))).toContain("number");
		// Unloading preserves the rollout and allows an explicit resume.
		expect((await client.resume(ids[0]!, paths[0]!, provider, projectId, chatIds[0])).items).toContainEqual(
			expect.objectContaining({ text: "Fixture history" }),
		);
		expect(JSON.stringify(await query(ids[0]!))).toContain("string");
	} finally {
		await connection.close();
		await previewListener.close();
		await backlogListener.close();
		await backlog.db.close();
		inference.closeAllConnections();
		await new Promise<void>((resolve) => inference.close(() => resolve()));
		await files.rm(root, { recursive: true, force: true });
	}
}, 120000);

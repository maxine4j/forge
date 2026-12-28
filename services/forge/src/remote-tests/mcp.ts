import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { PrivateMcpHttpListener } from "../mcp/private-http-listener.ts";
import type { RemoteTestScope, RemoteTestService } from "./service.ts";

export interface RemoteTestMcpServices {
	resolveScope(threadId: string): Promise<RemoteTestScope | undefined>;
	remoteTests: Pick<RemoteTestService, "runCommand" | "getLogs">;
}

const commandSchema = z.strictObject({
	command: z
		.string()
		.max(8192)
		.refine((command) => !!command.trim() && Buffer.byteLength(command) <= 8192),
});
const logsSchema = z.strictObject({
	jobId: z
		.string()
		.max(256)
		.regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u),
});

function failure(code: string, message: string) {
	return {
		isError: true,
		content: [{ type: "text" as const, text: message }],
		structuredContent: { code, message },
	};
}

function success(result: Record<string, unknown>) {
	return {
		content: [{ type: "text" as const, text: JSON.stringify(result) }],
		structuredContent: result,
	};
}

function remoteTestServer({ resolveScope, remoteTests }: RemoteTestMcpServices, threadId: string): Server {
	const server = new Server({ name: "forge_remote_tests", version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: [
			{
				name: "run_command",
				description:
					"Capture the current worktree and run a Bash command at its root on GitHub Actions with Docker available. The configured repository receives the snapshot under its visibility settings, and other eligible workflows may run. Returns a job ID before the remote command finishes. Forge can notify the active Implementer when it finishes.",
				inputSchema: z.toJSONSchema(commandSchema, { io: "input" }),
			},
			{
				name: "get_logs",
				description:
					"Read a remote test from this Implementer thread by its Forge job ID. Returns status, exitCode, output, truncated and detail. Output is limited to a 64 KiB tail.",
				inputSchema: z.toJSONSchema(logsSchema, { io: "input" }),
			},
		],
	}));
	server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
		if (params.name === "run_command") {
			const input = commandSchema.safeParse(params.arguments);
			if (!input.success) return failure("invalid-request", "Provide a nonblank Bash command of at most 8 KiB.");
			let scope: RemoteTestScope | undefined;
			try {
				scope = await resolveScope(threadId);
			} catch {
				return failure("unavailable", "Forge could not verify the active Implementer assignment.");
			}
			if (scope?.threadId !== threadId)
				return failure(
					"inactive-implementer",
					"Remote tests require an active Implementer assignment and ready worktree.",
				);
			try {
				return success(await remoteTests.runCommand(scope, input.data.command));
			} catch (error) {
				// RemoteTestService translates provider and snapshot errors before they reach the tool.
				const message =
					error instanceof Error && Object.getPrototypeOf(error) === Error.prototype
						? error.message
						: "Forge could not confirm the remote test submission. Run tests locally if needed.";
				return failure("unavailable", message);
			}
		}
		if (params.name === "get_logs") {
			const input = logsSchema.safeParse(params.arguments);
			if (!input.success) return failure("invalid-request", "Provide a valid Forge remote test job ID.");
			try {
				return success({ ...(await remoteTests.getLogs(threadId, input.data.jobId)) });
			} catch (error) {
				if (error instanceof Error && error.message === "Remote test job not found.")
					return failure("not-found", error.message);
				return failure("unavailable", "Forge could not retrieve the remote test result. Retry log lookup.");
			}
		}
		return failure("unknown-tool", "Unknown remote test tool.");
	});
	return server;
}

export class RemoteTestMcpListener extends PrivateMcpHttpListener {
	constructor(services: RemoteTestMcpServices, generateCredential: () => string) {
		super((threadId) => remoteTestServer(services, threadId), generateCredential);
	}
}

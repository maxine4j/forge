import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import type { WebPreviewState } from "./preview-state.ts";

const name = "open_web_page";
const inputSchema = z.strictObject({ url: z.string().max(4096) });

function normalizeUrl(input: string): string | undefined {
	const value = input.trim();
	if (!/^https?:\/\/[^\s/@\\?#]+(?:[/?#]|$)/i.test(value) || /[\t\r\n]/.test(value)) return undefined;
	const url = URL.parse(value);
	if (!url || url.username || url.password) return undefined;
	return url.href;
}

function failure(message: string) {
	return { isError: true, content: [{ type: "text" as const, text: message }] };
}

export function webPreviewServer(state: WebPreviewState, chatId: string): Server {
	const server = new Server({ name: "forge_web_preview", version: "1.0.0" }, { capabilities: { tools: {} } });
	server.setRequestHandler(ListToolsRequestSchema, () => ({
		tools: [
			{
				name,
				description: "Show an HTTP or HTTPS page beside the current chat. Container-local URLs are supported.",
				inputSchema: z.toJSONSchema(inputSchema, { io: "input" }),
			},
		],
	}));
	server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
		if (params.name !== name) return failure("Unknown web preview tool.");
		const input = inputSchema.safeParse(params.arguments);
		const url = input.success ? normalizeUrl(input.data.url) : undefined;
		if (!url) return failure("Provide an absolute HTTP or HTTPS URL of at most 4,096 characters without userinfo.");
		const revision = state.request(chatId, url);
		return {
			content: [{ type: "text", text: "Web preview requested." }],
			structuredContent: { revision },
		};
	});
	return server;
}

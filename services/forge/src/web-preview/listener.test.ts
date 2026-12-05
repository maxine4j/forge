import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { expect, test } from "vitest";

import { WebPreviewMcpListener } from "./listener.ts";
import { WebPreviewState } from "./preview-state.ts";

test("preview MCP exposes one tool and scopes requests to the authenticated chat", async () => {
	const state = new WebPreviewState();
	let credential = 0;
	const listener = new WebPreviewMcpListener(state, () => String(++credential));
	await listener.listen();
	const first = new Client({ name: "first", version: "1" });
	const second = new Client({ name: "second", version: "1" });
	try {
		const firstOptions = listener.options("chat-one");
		const secondOptions = listener.options("chat-two");
		expect(listener.options("chat-one")).toEqual(firstOptions);
		expect(secondOptions.http_headers).not.toEqual(firstOptions.http_headers);
		const unauthorizedHeaders: HeadersInit[] = [{}, { Authorization: "Bearer wrong" }];
		for (const headers of unauthorizedHeaders) {
			const response = await fetch(firstOptions.url, { method: "POST", headers, body: "{}" });
			expect(response.status).toBe(401);
		}
		await first.connect(
			new StreamableHTTPClientTransport(new URL(firstOptions.url), {
				requestInit: { headers: firstOptions.http_headers },
			}),
		);
		await second.connect(
			new StreamableHTTPClientTransport(new URL(secondOptions.url), {
				requestInit: { headers: secondOptions.http_headers },
			}),
		);
		expect(first.getServerVersion()?.name).toBe("forge_web_preview");
		expect((await first.listTools()).tools).toEqual([
			expect.objectContaining({
				name: "open_web_page",
				inputSchema: expect.objectContaining({
					required: ["url"],
					properties: { url: { type: "string", maxLength: 4096 } },
					additionalProperties: false,
				}),
			}),
		]);
		const call = (client: Client, args: Record<string, unknown>) =>
			client.callTool({ name: "open_web_page", arguments: args });
		const url = "http://127.0.0.1:8080/";
		expect(await call(first, { url: " HTTP://127.0.0.1:8080 " })).toEqual({
			content: [{ type: "text", text: "Web preview requested." }],
			structuredContent: { revision: 1 },
		});
		expect(state.get("chat-one")).toEqual({ url, revision: 1, status: "requested" });
		expect(state.get("chat-two")).toBeUndefined();
		expect(state.setStatus("chat-one", 1, "streaming")).toBe(true);
		for (const args of [
			{},
			{ url: 123 },
			{ url, chatId: "chat-two" },
			{ url: "/relative" },
			{ url: "//localhost" },
			{ url: "http:localhost" },
			{ url: "http:///localhost" },
			{ url: "file:///index.html" },
			{ url: "https://user:password@localhost/" },
			{ url: "http://@localhost/" },
			{ url: url.padEnd(4097, "a") },
		]) {
			expect(await call(first, args)).toMatchObject({ isError: true });
		}
		expect(state.get("chat-one")).toEqual({ url, revision: 1, status: "streaming" });
		expect(state.get("chat-two")).toBeUndefined();
		const otherUrl = "https://[::1]/";
		expect(await call(second, { url: otherUrl })).toMatchObject({ structuredContent: { revision: 1 } });
		expect(await call(first, { url })).toMatchObject({ structuredContent: { revision: 2 } });
		expect(state.setStatus("chat-one", 1, "failed")).toBe(false);
		expect(state.view("chat-one")).toEqual({ revision: 2, status: "requested" });
		expect(state.get("chat-two")).toEqual({ url: otherUrl, revision: 1, status: "requested" });
	} finally {
		await Promise.allSettled([first.close(), second.close()]);
		await listener.close();
	}
});

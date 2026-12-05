import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export interface PrivateMcpOptions {
	url: string;
	http_headers: { Authorization: string };
	enabled: true;
	required: false;
}

const maxBodyBytes = 64 * 1024;
const loopback = "127.0.0.1";

export class PrivateMcpHttpListener {
	private readonly credentials = new Map<string, string>();
	private readonly scopes = new Map<string, string>();
	private readonly accepted = new Set<Promise<void>>();
	private readonly server = createServer((request, response) => {
		void this.handle(request, response).catch(() => {
			if (response.headersSent) response.destroy();
			else response.writeHead(500).end();
		});
	});
	private closing?: Promise<void>;

	constructor(
		private readonly createMcpServer: (scopeId: string) => Server,
		private readonly generateCredential: () => string,
	) {}

	private get host() {
		const address = this.server.address();
		if (!address || typeof address === "string") throw new Error("Private MCP listener is unavailable");
		return `${loopback}:${address.port}`;
	}

	async listen(): Promise<void> {
		await new Promise<void>((resolve, reject) => {
			this.server.once("error", reject);
			this.server.listen(0, loopback, () => {
				this.server.off("error", reject);
				resolve();
			});
		});
	}

	options(scopeId: string): PrivateMcpOptions {
		let authorization = this.credentials.get(scopeId);
		if (!authorization) {
			authorization = `Bearer ${this.generateCredential()}`;
			if (this.scopes.has(authorization)) throw new Error("Duplicate private MCP credential");
			this.credentials.set(scopeId, authorization);
			this.scopes.set(authorization, scopeId);
		}
		return {
			url: `http://${this.host}/mcp`,
			http_headers: { Authorization: authorization },
			enabled: true,
			required: false,
		};
	}

	close(): Promise<void> {
		this.closing ??= this.drain();
		return this.closing;
	}

	private async drain() {
		if (!this.server.listening) return;
		const closed = new Promise<void>((resolve, reject) =>
			this.server.close((error) => (error ? reject(error) : resolve())),
		);
		await Promise.allSettled(this.accepted);
		this.server.closeAllConnections();
		await closed;
	}

	private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
		if (this.closing) {
			response.writeHead(503, { Connection: "close" }).end();
			return;
		}
		const host = this.host;
		if (
			request.headers.host !== host
			|| (request.headers.origin !== undefined && request.headers.origin !== `http://${host}`)
		) {
			response.writeHead(403, { Connection: "close" }).end();
			return;
		}
		const scopeId = this.scopes.get(request.headers.authorization ?? "");
		if (scopeId === undefined) {
			response.writeHead(401, { Connection: "close", "WWW-Authenticate": "Bearer" }).end();
			return;
		}
		if (request.url !== "/mcp") {
			response.writeHead(404, { Connection: "close" }).end();
			return;
		}
		if (request.method !== "POST") {
			response.writeHead(405, { Allow: "POST", Connection: "close" }).end();
			return;
		}
		if (Number(request.headers["content-length"]) > maxBodyBytes) {
			response.writeHead(413, { Connection: "close" }).end();
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		for await (const chunk of request.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
			size += chunk.length;
			if (size > maxBodyBytes) {
				response.writeHead(413, { Connection: "close" }).end();
				return;
			}
			chunks.push(chunk);
		}
		let body: unknown;
		try {
			body = JSON.parse(Buffer.concat(chunks, size).toString("utf8"));
		} catch {
			response.writeHead(400).end();
			return;
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			response.writeHead(400).end();
			return;
		}
		if (this.closing) {
			response.writeHead(503, { Connection: "close" }).end();
			return;
		}
		const operation = this.dispatch(request, response, scopeId, body);
		this.accepted.add(operation);
		try {
			await operation;
		} finally {
			this.accepted.delete(operation);
		}
	}

	private async dispatch(request: IncomingMessage, response: ServerResponse, scopeId: string, body: object) {
		const server = this.createMcpServer(scopeId);
		const transport = new StreamableHTTPServerTransport({
			enableJsonResponse: true,
			sessionIdGenerator: undefined,
		});
		try {
			await server.connect(transport);
			await transport.handleRequest(request, response, body);
		} finally {
			await server.close();
		}
	}
}

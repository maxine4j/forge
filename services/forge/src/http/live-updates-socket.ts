import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { LiveTopic } from "@forge/contracts";
import WebSocket, { WebSocketServer } from "ws";

import type { IAccessService } from "../auth/access-service.ts";

const topicsByTable = new Map<string, readonly LiveTopic[]>([
	["tickets", ["board", "workflow"]],
	["epics", ["board"]],
	["ticket_workflows", ["board", "workflow"]],
	["ticket_notifications", ["board"]],
	["ticket_history", ["history"]],
	["ticket_history_settlements", ["history"]],
	["task_agents", ["board"]],
	["agent_threads", ["board", "chats"]],
	["archived_project_chats", ["chats"]],
	["project_chat_interactions", ["chats"]],
	["projects", ["projects"]],
]);

export interface ILiveUpdatesSocket {
	upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void;
	committed(tables: readonly string[]): void;
	close(): Promise<void>;
}

/** Owner-only invalidation hints. Clients read current state through the existing APIs. */
export class LiveUpdatesSocket implements ILiveUpdatesSocket {
	private readonly sockets = new WebSocketServer({ noServer: true, maxPayload: 1024, perMessageDeflate: false });
	private readonly lifetime = new AbortController();
	private readonly topics = new Set<LiveTopic>();
	private closing?: Promise<void>;

	constructor(
		private readonly access: IAccessService,
		private readonly sleep: ISleep,
	) {}

	upgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
		socket.on("error", () => {});
		if (this.lifetime.signal.aborted || this.sockets.clients.size >= 64) {
			socket.end("HTTP/1.1 503 Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			return;
		}
		const identity = request.headersDistinct["x-webauth-user"];
		const origin = request.headersDistinct["origin"];
		try {
			this.access.authorize(
				identity?.length === 1 ? identity.at(0) : undefined,
				origin?.length === 1 ? origin.at(0) : undefined,
				true,
			);
		} catch {
			socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
			return;
		}
		this.sockets.handleUpgrade(request, socket, head, (client) => {
			client.on("error", () => client.terminate());
			client.on("message", () => client.terminate());
			void this.keepAlive(client);
		});
	}

	committed(tables: readonly string[]): void {
		if (!this.sockets.clients.size || this.lifetime.signal.aborted) return;
		const pending = this.topics.size > 0;
		for (const table of tables) {
			for (const topic of topicsByTable.get(table) ?? []) this.topics.add(topic);
		}
		if (!pending && this.topics.size) {
			void this.sleep(750, this.lifetime.signal).then(
				() => this.broadcast(),
				() => this.topics.clear(),
			);
		}
	}

	close(): Promise<void> {
		if (this.closing) return this.closing;
		this.lifetime.abort();
		for (const client of this.sockets.clients) client.terminate();
		this.closing = new Promise<void>((resolve) => this.sockets.close(() => resolve()));
		return this.closing;
	}

	private broadcast(): void {
		const frame = JSON.stringify([...this.topics]);
		this.topics.clear();
		for (const client of this.sockets.clients) {
			if (client.readyState !== WebSocket.OPEN) continue;
			if (client.bufferedAmount > 16_384) client.terminate();
			else
				client.send(frame, (error) => {
					if (error) client.terminate();
				});
		}
	}

	private async keepAlive(client: WebSocket): Promise<void> {
		const lifetime = new AbortController();
		let pong = true;
		client.once("close", () => lifetime.abort());
		client.on("pong", () => {
			pong = true;
		});
		try {
			while (client.readyState === WebSocket.OPEN) {
				await this.sleep(25_000, lifetime.signal);
				if (!pong) break;
				pong = false;
				client.ping();
			}
		} catch {
			// Closing the connection cancels the heartbeat.
		} finally {
			client.terminate();
		}
	}
}

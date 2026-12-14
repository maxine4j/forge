import { once } from "node:events";
import { createServer } from "node:http";

import { sleep } from "@forge/backend-infrastructure/sleep";
import { liveUpdatesPath, liveUpdatesSchema } from "@forge/contracts";
import { expect, test } from "vitest";
import WebSocket from "ws";

import { AccessService } from "../../src/auth/access-service.ts";
import { SqliteDatabase } from "../../src/database/sqlite-database.ts";
import { LiveUpdatesSocket } from "../../src/http/live-updates-socket.ts";

test("requires the owner and exact origin and sends only coalesced committed changes", async () => {
	const origin = "https://forge.example";
	const socket = new LiveUpdatesSocket(new AccessService({ owner: "owner", origin }), sleep);
	const db = new SqliteDatabase(":memory:", undefined, (tables) => socket.committed(tables));
	const server = createServer();
	server.on("upgrade", (request, connection, head) => socket.upgrade(request, connection, head));
	try {
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const address = server.address();
		if (!address || typeof address === "string") throw new Error("Listener unavailable");
		const url = `ws://127.0.0.1:${address.port}${liveUpdatesPath}`;
		const connect = (username: string, source: string) =>
			new WebSocket(url, { headers: { "x-webauth-user": username, origin: source } });
		await expect(once(connect("guest", origin), "open")).rejects.toThrow("403");
		await expect(once(connect("owner", "https://other.example"), "open")).rejects.toThrow("403");

		await db.initialize();
		await db.run("CREATE TABLE tickets (id TEXT PRIMARY KEY)");
		await db.run("CREATE TABLE epics (id TEXT PRIMARY KEY)");
		await db.run("CREATE TABLE projects (id TEXT PRIMARY KEY)");
		await db.run("CREATE TABLE project_chat_interactions (id TEXT PRIMARY KEY)");
		const client = connect("owner", origin);
		await once(client, "open");
		const frame = new Promise<string>((resolve) => client.once("message", (value) => resolve(value.toString())));
		await expect(
			db.transaction([
				{ sql: "INSERT INTO projects VALUES ('rolled-back')" },
				{ sql: "INSERT INTO projects VALUES ('rolled-back')" },
			]),
		).rejects.toThrow("Database operation failed");
		await db.run("DELETE FROM projects");
		await db.all("INSERT INTO tickets VALUES ('TASK-1') RETURNING id");
		await db.transaction([
			{ sql: "INSERT INTO epics VALUES ('EPIC-1')" },
			{ sql: "INSERT INTO project_chat_interactions VALUES ('chat-1')" },
		]);
		expect(liveUpdatesSchema.parse(JSON.parse(await frame)).sort()).toEqual(["board", "chats", "workflow"]);
	} finally {
		await socket.close();
		await Promise.all([db.close(), new Promise<void>((resolve) => server.close(() => resolve()))]);
	}
});

import { generateKeyPairSync, randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { mkdtemp, rm } from "@forge/backend-infrastructure/file";
import { expect, test } from "vitest";

import { SqliteDatabase } from "../database/sqlite-database.ts";
import { isPushSubscriptionKeys, PushStore, PushValidationError } from "./push-store.ts";

function subscriptionKeys() {
	const { publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
	const jwk = publicKey.export({ format: "jwk" }) as { x: string; y: string };
	const point = Buffer.concat([
		Buffer.from([0x04]),
		Buffer.from(jwk.x, "base64url"),
		Buffer.from(jwk.y, "base64url"),
	]);
	return { p256dh: point.toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

const endpointOne = "https://fcm.googleapis.com/fcm/send/one";
const endpointTwo = "https://fcm.googleapis.com/fcm/send/two";

test("initializes one durable VAPID key pair that survives reopening the database", async () => {
	const root = await mkdtemp(join(tmpdir(), "forge-push-store-"));
	const path = join(root, "forge.sqlite");
	try {
		const first = new SqliteDatabase(path);
		await first.initialize();
		const store = new PushStore(first);
		await store.initialize();
		const keys = await store.keyPair();
		expect(keys.publicKey).toMatch(/^[A-Za-z0-9_-]+$/u);
		expect(keys.privateKey).toMatch(/^[A-Za-z0-9_-]+$/u);
		await store.initialize();
		expect(await store.keyPair()).toEqual(keys);
		await first.close();
		const reopened = new SqliteDatabase(path);
		await reopened.initialize();
		const second = new PushStore(reopened);
		await second.initialize();
		expect(await second.keyPair()).toEqual(keys);
		await reopened.close();
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

test("upserts subscriptions per owner and endpoint and isolates installations", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new PushStore(db);
		await store.initialize();
		await expect(store.enabled("owner", endpointOne)).resolves.toBe(false);
		await store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await store.subscribe("owner", { endpoint: endpointOne, keys: subscriptionKeys() });
		await store.subscribe("owner", { endpoint: endpointTwo, keys: subscriptionKeys() });
		await expect(store.enabled("owner", endpointOne)).resolves.toBe(true);
		await expect(store.list("owner")).resolves.toHaveLength(2);
		await store.remove("owner", endpointOne);
		await expect(store.enabled("owner", endpointOne)).resolves.toBe(false);
		await expect(store.enabled("owner", endpointTwo)).resolves.toBe(true);
		await expect(store.list("owner")).resolves.toHaveLength(1);
		await store.remove("owner", endpointOne);
		await expect(store.enabled("owner", endpointTwo)).resolves.toBe(true);
		await store.subscribe("other", { endpoint: endpointOne, keys: subscriptionKeys() });
		await expect(store.enabled("other", endpointOne)).resolves.toBe(true);
		await store.remove("other", endpointOne);
		await expect(store.enabled("owner", endpointTwo)).resolves.toBe(true);
		await expect(store.list("other")).resolves.toEqual([]);
	} finally {
		await db.close();
	}
});

test("rejects invalid endpoints and key material", async () => {
	const db = new SqliteDatabase(":memory:");
	await db.initialize();
	try {
		const store = new PushStore(db);
		await store.initialize();
		const keys = subscriptionKeys();
		for (const endpoint of [
			"https://evil.example/fcm/send",
			"http://fcm.googleapis.com/fcm/send/one",
			"https://fcm.googleapis.com.evil.example/send",
			"https://user@fcm.googleapis.com/send",
			"https://fcm.googleapis.com/send#fragment",
			"",
			undefined,
			42,
		]) {
			await expect(store.subscribe("owner", { endpoint: endpoint as string, keys })).rejects.toBeInstanceOf(
				PushValidationError,
			);
			await expect(store.enabled("owner", endpoint)).rejects.toBeInstanceOf(PushValidationError);
			await expect(store.remove("owner", endpoint)).rejects.toBeInstanceOf(PushValidationError);
		}
		for (const bad of [
			{ ...keys, p256dh: Buffer.from(randomBytes(64)).toString("base64url") },
			{ ...keys, p256dh: Buffer.concat([Buffer.from([0x05]), randomBytes(64)]).toString("base64url") },
			{ ...keys, p256dh: "not base64url!" },
			{ ...keys, auth: Buffer.from(randomBytes(15)).toString("base64url") },
			{ ...keys, auth: Buffer.from(randomBytes(17)).toString("base64url") },
			{ ...keys, auth: "short" },
		]) {
			expect(isPushSubscriptionKeys(bad)).toBe(false);
			await expect(store.subscribe("owner", { endpoint: endpointOne, keys: bad })).rejects.toBeInstanceOf(
				PushValidationError,
			);
		}
		expect(isPushSubscriptionKeys(keys)).toBe(true);
		await expect(store.subscribe("owner", { endpoint: endpointOne, keys })).resolves.toBeUndefined();
	} finally {
		await db.close();
	}
});

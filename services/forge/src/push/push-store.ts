import type { PushSubscriptionInput } from "@forge/contracts/push";
import { z } from "zod";

import type { IDatabase } from "../database/sqlite-database.ts";
import { generateVapidKeys, isPushEndpoint, type PushSubscription, type VapidKeyPair } from "./web-push-sender.ts";

export class PushValidationError extends Error {
	constructor() {
		super("Invalid Web Push subscription");
		this.name = "PushValidationError";
	}
}

const base64UrlPattern = /^[A-Za-z0-9_-]+$/u;
const subscriptionKeysSchema = z.strictObject({ p256dh: z.string(), auth: z.string() });
const vapidKeysSchema = z.strictObject({ public_key: z.string(), private_key: z.string() });
const storedSubscriptionSchema = z.strictObject({ endpoint: z.string(), p256dh: z.string(), auth: z.string() });

function decodeBase64Url(value: string): Buffer | undefined {
	if (!base64UrlPattern.test(value)) return undefined;
	const decoded = Buffer.from(value, "base64url");
	return decoded.toString("base64url") === value ? decoded : undefined;
}

/** Client keys must be a canonical uncompressed P-256 point and a 16-byte auth secret. */
export function isPushSubscriptionKeys(keys: unknown): boolean {
	const result = subscriptionKeysSchema.safeParse(keys);
	if (!result.success) return false;
	const point = decodeBase64Url(result.data.p256dh);
	const auth = decodeBase64Url(result.data.auth);
	if (!point || point.length !== 65 || point.at(0) !== 0x04) return false;
	return !!auth && auth.length === 16;
}

export interface IPushStore {
	initialize(): Promise<void>;
	keyPair(): Promise<VapidKeyPair>;
	enabled(owner: string, endpoint: unknown): Promise<boolean>;
	subscribe(owner: string, input: PushSubscriptionInput): Promise<void>;
	remove(owner: string, endpoint: unknown): Promise<void>;
	list(owner: string): Promise<PushSubscription[]>;
}

/** Persists one durable VAPID key pair and per-owner push subscriptions in additive SQLite tables. */
export class PushStore implements IPushStore {
	constructor(private readonly database: IDatabase) {}

	async initialize(): Promise<void> {
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS push_vapid_keys (id INTEGER PRIMARY KEY CHECK(id=1), public_key TEXT NOT NULL, private_key TEXT NOT NULL)",
		);
		await this.database.run(
			"CREATE TABLE IF NOT EXISTS push_subscriptions (owner TEXT NOT NULL, endpoint TEXT NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL, PRIMARY KEY(owner, endpoint))",
		);
		const keys = generateVapidKeys();
		await this.database.run(
			"INSERT INTO push_vapid_keys(id, public_key, private_key) VALUES (1, ?, ?) ON CONFLICT(id) DO NOTHING",
			[keys.publicKey, keys.privateKey],
		);
	}

	async keyPair(): Promise<VapidKeyPair> {
		const row = (await this.database.all("SELECT public_key, private_key FROM push_vapid_keys WHERE id=1")).at(0);
		if (!row) throw new Error("The VAPID key pair is unavailable");
		const keys = vapidKeysSchema.parse(row);
		return { publicKey: keys.public_key, privateKey: keys.private_key };
	}

	async enabled(owner: string, endpoint: unknown): Promise<boolean> {
		this.assertEndpoint(endpoint);
		const target = endpoint as string;
		const rows = await this.database.all(
			"SELECT 1 AS present FROM push_subscriptions WHERE owner=? AND endpoint=?",
			[owner, target],
		);
		return rows.length > 0;
	}

	async subscribe(owner: string, input: PushSubscriptionInput): Promise<void> {
		this.assertEndpoint(input.endpoint);
		if (!isPushSubscriptionKeys(input.keys)) throw new PushValidationError();
		await this.database.run(
			`INSERT INTO push_subscriptions(owner, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)
			 ON CONFLICT(owner, endpoint) DO UPDATE SET p256dh=excluded.p256dh, auth=excluded.auth`,
			[owner, input.endpoint, input.keys.p256dh, input.keys.auth],
		);
	}

	async remove(owner: string, endpoint: unknown): Promise<void> {
		this.assertEndpoint(endpoint);
		await this.database.run("DELETE FROM push_subscriptions WHERE owner=? AND endpoint=?", [
			owner,
			endpoint as string,
		]);
	}

	async list(owner: string): Promise<PushSubscription[]> {
		const rows = await this.database.all(
			"SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE owner=? ORDER BY endpoint",
			[owner],
		);
		return rows.map((row) => {
			const stored = storedSubscriptionSchema.parse(row);
			return { endpoint: stored.endpoint, keys: { p256dh: stored.p256dh, auth: stored.auth } };
		});
	}

	private assertEndpoint(endpoint: unknown): void {
		if (!isPushEndpoint(endpoint)) throw new PushValidationError();
	}
}

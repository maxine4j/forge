import { createECDH, createPublicKey, randomBytes, verify } from "node:crypto";

import { createLogger } from "@forge/backend-infrastructure/logger";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { expect, test, vi } from "vitest";

import { WebPushSender, generateVapidKeys, isPushEndpoint, type PushSubscription } from "./web-push-sender.ts";

const vapid = generateVapidKeys();
const subject = "https://forge.example";
const payload = "New notification in Forge.";
const endpoint = "https://fcm.googleapis.com/fcm/send/subscription-token";

const subscriptionKeys = () => {
	const curve = createECDH("prime256v1");
	curve.generateKeys();
	return { p256dh: curve.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
};

const subscription = (destination: string): PushSubscription => ({ endpoint: destination, keys: subscriptionKeys() });

const senderFor = (
	request: typeof fetch,
	shutdown = new AbortController().signal,
	log = createLogger("WebPushSenderTest", { write: () => {} }),
	delays: number[] = [],
) =>
	new WebPushSender(
		request,
		async (delayMs: number) => {
			delays.push(delayMs);
			await sleep(0);
		},
		subject,
		vapid,
		shutdown,
		log,
	);

/** Honours the request signal so cancellation and deadlines surface as failures. */
const abortableFetch = vi.fn<typeof fetch>(async (_input, init) => {
	const signal = init?.signal;
	await new Promise<never>((_resolve, reject) => {
		if (signal?.aborted) reject(signal.reason);
		else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
	});
	return new Response("", { status: 201 });
});

/** Records each request as issued, including whether its signal was already aborted. */
const recorder = () => {
	const seen: { request: Request; aborted: boolean }[] = [];
	const request = vi.fn<typeof fetch>(async (input, init) => {
		seen.push({ request: new Request(input, init), aborted: init?.signal?.aborted ?? false });
		return new Response("", { status: 201 });
	});
	return { request, seen };
};

interface VapidToken {
	header: string;
	body: string;
	signature: string;
	key: string;
}

const decodeVapidToken = (authorization: string): VapidToken => {
	const match = /^vapid t=([^,]+), k=([^,]+)$/.exec(authorization);
	const token = match?.[1];
	if (!match || !token || !match[2]) throw new Error("Missing VAPID authorization");
	const [header, body, signature] = token.split(".");
	if (!header || !body || !signature) throw new Error("Malformed VAPID token");
	return { header, body, signature, key: match[2] };
};

const verifiesVapidSignature = ({ header, body, signature }: VapidToken, publicKey: string): boolean => {
	const point = Buffer.from(publicKey, "base64url");
	const key = createPublicKey({
		key: {
			kty: "EC",
			crv: "P-256",
			x: point.subarray(1, 33).toString("base64url"),
			y: point.subarray(33).toString("base64url"),
		},
		format: "jwk",
	});
	return verify(
		"sha256",
		Buffer.from(`${header}.${body}`),
		{ key, dsaEncoding: "ieee-p1363" },
		Buffer.from(signature, "base64url"),
	);
};

test("generates VAPID key pairs with the pinned library", () => {
	const keys = generateVapidKeys();
	const point = Buffer.from(keys.publicKey, "base64url");
	expect(point).toHaveLength(65);
	expect(point[0]).toBe(0x04);
	expect(Buffer.from(keys.privateKey, "base64url")).toHaveLength(32);
	expect(generateVapidKeys().privateKey).not.toBe(keys.privateKey);
});

test("encrypts the payload with aes128gcm and a five minute TTL", async () => {
	const { request, seen } = recorder();
	expect(await senderFor(request).send(subscription(endpoint), payload)).toBe("accepted");
	expect(request).toHaveBeenCalledTimes(1);
	expect(seen[0]?.aborted).toBe(false);
	const sent = seen[0]?.request;
	expect(sent?.method).toBe("POST");
	expect(sent?.redirect).toBe("error");
	expect(sent?.headers.get("ttl")).toBe("300");
	expect(sent?.headers.get("content-encoding")).toBe("aes128gcm");
	expect(sent?.headers.get("content-type")).toBe("application/octet-stream");
	expect(sent?.headers.get("urgency")).toBe("normal");
	const body = Buffer.from((await sent?.arrayBuffer()) ?? new ArrayBuffer(0));
	expect(body.length).toBe(Number(sent?.headers.get("content-length")));
	expect(body).not.toContain(Buffer.from(payload));
});

test("signs every request with the installation VAPID key pair for the destination origin", async () => {
	const { request, seen } = recorder();
	const sender = senderFor(request);
	expect(await sender.send(subscription(endpoint), payload)).toBe("accepted");
	expect(await sender.send(subscription("https://web.push.apple.com/api/1/web/notify/token"), payload)).toBe(
		"accepted",
	);
	expect(request).toHaveBeenCalledTimes(2);
	for (const [index, audience] of [
		[0, "https://fcm.googleapis.com"],
		[1, "https://web.push.apple.com"],
	] as const) {
		const token = decodeVapidToken(String(seen[index]?.request.headers.get("authorization")));
		expect(token.key).toBe(vapid.publicKey);
		expect(JSON.parse(Buffer.from(token.header, "base64url").toString())).toEqual({ typ: "JWT", alg: "ES256" });
		const claims = JSON.parse(Buffer.from(token.body, "base64url").toString()) as {
			aud: string;
			sub: string;
			exp: number;
		};
		expect(claims).toEqual({ aud: audience, sub: subject, exp: claims.exp });
		expect(claims.exp).toBeGreaterThan(Math.floor(Date.now() / 1000));
		expect(verifiesVapidSignature(token, vapid.publicKey)).toBe(true);
		expect(verifiesVapidSignature(token, generateVapidKeys().publicKey)).toBe(false);
	}
});

test("requires an HTTPS VAPID subject", () => {
	const { request } = recorder();
	expect(
		() => new WebPushSender(request, sleep, "http://forge.example", vapid, new AbortController().signal),
	).toThrow();
});

test("accepts only the provider push hosts on the default HTTPS port", () => {
	for (const destination of [
		"https://fcm.googleapis.com/fcm/send/token",
		"https://fcm.googleapis.com:443/fcm/send/token",
		"https://FCM.googleapis.com/fcm/send/token",
		"https://web.push.apple.com/api/1/web/notify/token",
		"https://api.push.apple.com/api/1/web/notify/token",
	])
		expect(isPushEndpoint(destination)).toBe(true);
	for (const destination of [
		"http://fcm.googleapis.com/fcm/send/token",
		"https://fcm.googleapis.com:8443/fcm/send/token",
		"https://user:pass@fcm.googleapis.com/fcm/send/token",
		"https://fcm.googleapis.com/fcm/send/token#fragment",
		"https://fcm.googleapis.com.evil.test/fcm/send/token",
		"https://push.apple.com.evil.test/api/1/web/notify/token",
		"https://evilpush.apple.com/api/1/web/notify/token",
		"https://[::1]/token",
		"https://",
		"not an endpoint",
		"",
		`https://fcm.googleapis.com/${"a".repeat(2048)}`,
		undefined,
		null,
		42,
	])
		expect(isPushEndpoint(destination)).toBe(false);
});

test("refuses to send to a destination outside the provider allowlist", async () => {
	for (const destination of [
		"http://fcm.googleapis.com/fcm/send/token",
		"https://fcm.googleapis.com.evil.test/fcm/send/token",
		"https://fcm.googleapis.com:8443/fcm/send/token",
		"https://user:pass@fcm.googleapis.com/fcm/send/token",
		"https://fcm.googleapis.com/fcm/send/token#fragment",
	]) {
		const { request, seen } = recorder();
		expect(await senderFor(request).send(subscription(destination), payload)).toBe("failed");
		expect(request).not.toHaveBeenCalled();
		expect(seen).toHaveLength(0);
	}
});

test("classifies provider responses as accepted, expired or failed", async () => {
	for (const [status, outcome] of [
		[201, "accepted"],
		[200, "accepted"],
		[404, "expired"],
		[410, "expired"],
		[413, "failed"],
		[429, "failed"],
		[500, "failed"],
		[302, "failed"],
	] as const) {
		const request = vi.fn<typeof fetch>(async () => new Response("", { status }));
		expect(await senderFor(request).send(subscription(endpoint), payload)).toBe(outcome);
		expect(request.mock.calls.every(([, init]) => init?.redirect === "error")).toBe(true);
	}
});

test("aborts the request when the five second delivery deadline passes", async () => {
	const delays: number[] = [];
	vi.mocked(abortableFetch).mockClear();
	expect(
		await senderFor(abortableFetch, new AbortController().signal, createLogger("WebPushSenderTest"), delays).send(
			subscription(endpoint),
			payload,
		),
	).toBe("failed");
	expect(delays).toEqual([5000]);
	expect(abortableFetch).toHaveBeenCalledTimes(1);
	expect(abortableFetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

test("cancels delivery when Forge shuts down", async () => {
	vi.mocked(abortableFetch).mockClear();
	const shutdown = new AbortController();
	const cancelled = senderFor(abortableFetch, shutdown.signal).send(subscription(endpoint), payload);
	shutdown.abort();
	expect(await cancelled).toBe("failed");
	expect(abortableFetch).toHaveBeenCalledTimes(1);
	expect(abortableFetch.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
});

test("does not request delivery after shutdown", async () => {
	vi.mocked(abortableFetch).mockClear();
	const shutdown = new AbortController();
	shutdown.abort();
	expect(await senderFor(abortableFetch, shutdown.signal).send(subscription(endpoint), payload)).toBe("failed");
	expect(abortableFetch).not.toHaveBeenCalled();
});

test("logs only sanitized outcome metadata", async () => {
	const lines: string[] = [];
	const log = createLogger("WebPushSender", { write: (message: string) => lines.push(message) });
	const sender = senderFor(
		vi.fn<typeof fetch>(async () => new Response("", { status: 410 })),
		new AbortController().signal,
		log,
	);
	expect(await sender.send(subscription(endpoint), payload)).toBe("expired");
	const entries = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
	expect(entries).toHaveLength(1);
	expect(entries[0]).toMatchObject({ outcome: "expired", status: 410 });
	for (const secret of [endpoint, vapid.privateKey, vapid.publicKey, payload])
		expect(lines.join("\n")).not.toContain(secret);
});

import { createLogger } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import { generateRequestDetails, generateVAPIDKeys } from "web-push";

const maximumEndpointLength = 2048;
const deliveryDeadlineMs = 5_000;
const messageTtlSeconds = 5 * 60;

export interface VapidKeyPair {
	publicKey: string;
	privateKey: string;
}

export interface PushSubscription {
	endpoint: string;
	keys: { p256dh: string; auth: string };
}

export type PushDeliveryOutcome = "accepted" | "expired" | "failed";

export interface IWebPushSender {
	send(subscription: PushSubscription, payload: string): Promise<PushDeliveryOutcome>;
}

/** Forge owns one stable VAPID key pair; the pinned library generates it. */
export function generateVapidKeys(): VapidKeyPair {
	const keys = generateVAPIDKeys();
	return { publicKey: keys.publicKey, privateKey: keys.privateKey };
}

/** Only the provider push hosts are deliverable destinations. */
export function isPushEndpoint(endpoint: unknown): boolean {
	if (typeof endpoint !== "string" || endpoint.length === 0 || endpoint.length > maximumEndpointLength) return false;
	if (!URL.canParse(endpoint)) return false;
	const url = new URL(endpoint);
	if (url.protocol !== "https:") return false;
	if (url.port !== "" || url.username !== "" || url.password !== "" || url.hash !== "") return false;
	return url.hostname === "fcm.googleapis.com" || url.hostname.endsWith(".push.apple.com");
}

export class WebPushSender implements IWebPushSender {
	private readonly subject: string;

	constructor(
		private readonly request: typeof fetch,
		private readonly sleep: ISleep,
		subject: string,
		private readonly keys: VapidKeyPair,
		private readonly shutdown: AbortSignal,
		private readonly log: ReturnType<typeof createLogger> = createLogger(WebPushSender.name),
	) {
		if (URL.parse(subject)?.protocol !== "https:")
			throw new Error("The Web Push VAPID subject must be the HTTPS Forge origin");
		this.subject = subject;
	}

	async send(subscription: PushSubscription, payload: string): Promise<PushDeliveryOutcome> {
		if (!isPushEndpoint(subscription?.endpoint)) return this.failed({ reason: "invalid-endpoint" });
		const deadline = new AbortController();
		const lifetime = new AbortController();
		void this.sleep(deliveryDeadlineMs, lifetime.signal).then(
			() => deadline.abort(),
			() => {},
		);
		try {
			const signal = AbortSignal.any([this.shutdown, lifetime.signal, deadline.signal]);
			signal.throwIfAborted();
			const details = generateRequestDetails(
				{ endpoint: subscription.endpoint, keys: subscription.keys },
				payload,
				{
					TTL: messageTtlSeconds,
					contentEncoding: "aes128gcm",
					vapidDetails: {
						subject: this.subject,
						publicKey: this.keys.publicKey,
						privateKey: this.keys.privateKey,
					},
				},
			);
			const response = await this.request(details.endpoint, {
				method: details.method,
				headers: stringHeaders(details.headers),
				body: details.body ? new Uint8Array(details.body) : undefined,
				signal,
				redirect: "error",
			});
			const status = response.status;
			await response.body?.cancel();
			if (response.ok) {
				this.log.debug({ outcome: "accepted", status }, "Web Push delivery accepted");
				return "accepted";
			}
			if (status === 404 || status === 410) {
				this.log.warn({ outcome: "expired", status }, "Web Push subscription expired");
				return "expired";
			}
			this.log.warn({ outcome: "failed", status }, "Web Push delivery failed");
			return "failed";
		} catch (error) {
			return this.failed({ err: error });
		} finally {
			lifetime.abort();
		}
	}

	private failed(fields: { err?: unknown; reason?: string }): PushDeliveryOutcome {
		this.log.warn({ outcome: "failed", ...fields }, "Web Push delivery failed");
		return "failed";
	}
}

function stringHeaders(headers: Record<string, string | number>): Record<string, string> {
	const output: Record<string, string> = {};
	for (const [name, value] of Object.entries(headers)) output[name] = String(value);
	return output;
}

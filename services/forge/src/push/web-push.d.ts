// The pinned web-push package ships no types; Forge declares only the exports it uses.
declare module "web-push" {
	export function generateVAPIDKeys(): { publicKey: string; privateKey: string };

	export function generateRequestDetails(
		subscription: { endpoint: string; keys?: { p256dh?: string; auth?: string } },
		payload?: string,
		options?: {
			TTL?: number;
			contentEncoding?: "aes128gcm" | "aesgcm";
			urgency?: "very-low" | "low" | "normal" | "high";
			vapidDetails?: { subject: string; publicKey: string; privateKey: string };
			headers?: Record<string, string | number>;
		},
	): { endpoint: string; method: string; headers: Record<string, string | number>; body: Buffer | null };
}

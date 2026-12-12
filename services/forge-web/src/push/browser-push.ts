import { pushConfigResponseSchema, pushStatusResponseSchema } from "@forge/contracts/push";

import type { IWorkspaceApi } from "../api/workspace-api.ts";

const noBody = { parse: () => undefined };

export type PushState = "unsupported" | "denied" | "ready" | "enabled";

/** Push enrollment needs a secure context and the Worker, Push and Notification APIs. */
export const pushSupported = (): boolean =>
	window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;

/**
 * iOS 16.4+ delivers Web Push only to Home Screen web apps, so plain Safari
 * visitors need installation guidance before enrollment can succeed.
 */
export const iosHomeScreenGuidanceNeeded = (): boolean => {
	const iOS =
		/iP(hone|od|ad)/u.test(navigator.userAgent)
		|| (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);
	const standalone =
		window.matchMedia("(display-mode: standalone)").matches
		|| (navigator as { standalone?: boolean }).standalone === true;
	return iOS && !standalone;
};

export const urlBase64ToUint8Array = (base64: string): Uint8Array<ArrayBuffer> => {
	const padded = base64.replace(/-/gu, "+").replace(/_/gu, "/");
	const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
	const bytes = new Uint8Array(binary.length);
	for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
	return bytes;
};

export const fetchPushPublicKey = async (api: IWorkspaceApi): Promise<string | null> => {
	const config = await api.read("notifications/push/config", pushConfigResponseSchema);
	return config.publicKey;
};

const currentSubscription = async (): Promise<PushSubscription | undefined> => {
	if (!pushSupported()) return undefined;
	const registration = await navigator.serviceWorker.getRegistration();
	const pushManager = registration?.pushManager;
	return pushManager ? ((await pushManager.getSubscription()) ?? undefined) : undefined;
};

/** Runs from the enable gesture: permission, subscription and owner enrollment in order. */
export const enableBrowserPush = async (api: IWorkspaceApi, publicKey: string | null): Promise<PushState> => {
	if (!pushSupported()) return "unsupported";
	const permission = await Notification.requestPermission();
	if (permission !== "granted") return permission === "denied" ? "denied" : "ready";
	const key = publicKey ?? (await fetchPushPublicKey(api));
	if (!key) throw new Error("Browser push requires Forge to be served over HTTPS.");
	const registration = await navigator.serviceWorker.register("/sw.js");
	const subscription = await registration.pushManager.subscribe({
		userVisibleOnly: true,
		applicationServerKey: urlBase64ToUint8Array(key),
	});
	const keys = subscription.toJSON().keys;
	if (!keys) throw new Error("The browser did not provide push keys. Retry.");
	await api.read("notifications/push/subscription", noBody, "PUT", {
		endpoint: subscription.endpoint,
		keys: { p256dh: keys["p256dh"], auth: keys["auth"] },
	});
	return "enabled";
};

/** Removes the owner enrollment first, then drops the local subscription. */
export const disableBrowserPush = async (api: IWorkspaceApi): Promise<void> => {
	const subscription = await currentSubscription();
	if (!subscription) return;
	await api.read("notifications/push/subscription", noBody, "DELETE", { endpoint: subscription.endpoint });
	await subscription.unsubscribe();
};

/** Mirrors server enrollment into the UI and clears locally confirmed orphan subscriptions. */
export const reconcileBrowserPush = async (api: IWorkspaceApi): Promise<PushState | undefined> => {
	if (!pushSupported()) return "unsupported";
	if (Notification.permission === "denied") return "denied";
	const subscription = await currentSubscription();
	if (!subscription) return "ready";
	try {
		const status = await api.read("notifications/push/status", pushStatusResponseSchema, "POST", {
			endpoint: subscription.endpoint,
		});
		if (status.enabled) return "enabled";
		await subscription.unsubscribe();
		return "ready";
	} catch {
		return undefined;
	}
};

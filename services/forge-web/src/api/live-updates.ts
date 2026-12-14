import { liveUpdatesPath, liveUpdatesSchema, type LiveTopic } from "@forge/contracts";

const listeners = new Map<() => void, LiveTopic>();
export const liveFallbackInterval = 20_000;
let socket: WebSocket | undefined;
let retry: ReturnType<typeof setTimeout> | undefined;
let handshake: ReturnType<typeof setTimeout> | undefined;
let fallback: ReturnType<typeof setInterval> | undefined;
let failures = 0;

const refresh = (topics?: readonly LiveTopic[]) => {
	if (document.visibilityState === "hidden") return;
	for (const [listener, topic] of listeners) {
		if (!topics || topics.includes(topic)) listener();
	}
};

const onVisible = () => refresh();

const startFallback = () => {
	fallback ??= setInterval(refresh, liveFallbackInterval);
};

const stopFallback = () => {
	clearInterval(fallback);
	fallback = undefined;
};

const connect = () => {
	if (!listeners.size || socket) return;
	const url = new URL(liveUpdatesPath, window.location.href);
	url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
	const current = new WebSocket(url);
	socket = current;
	handshake = setTimeout(() => {
		current.close();
	}, 5000);
	current.onopen = () => {
		if (socket !== current) return;
		clearTimeout(handshake);
		stopFallback();
		failures = 0;
		refresh();
	};
	current.onmessage = (event) => {
		if (socket !== current || typeof event.data !== "string") return;
		try {
			const topics = liveUpdatesSchema.safeParse(JSON.parse(event.data));
			if (topics.success) refresh(topics.data);
		} catch {
			current.close();
		}
	};
	current.onclose = () => {
		if (socket !== current) return;
		clearTimeout(handshake);
		socket = undefined;
		startFallback();
		retry = setTimeout(connect, Math.min(4000 * 2 ** failures++, 30_000));
	};
};

/** Share one socket per page. Reconcile via HTTP on reconnect and while disconnected. */
export const subscribeLiveUpdates = (topic: LiveTopic, listener: () => void): (() => void) => {
	listeners.set(listener, topic);
	if (listeners.size === 1) {
		document.addEventListener("visibilitychange", onVisible);
		startFallback();
		queueMicrotask(connect);
	}
	return () => {
		listeners.delete(listener);
		if (listeners.size) return;
		clearTimeout(retry);
		clearTimeout(handshake);
		stopFallback();
		const current = socket;
		socket = undefined;
		failures = 0;
		current?.close();
		document.removeEventListener("visibilitychange", onVisible);
	};
};

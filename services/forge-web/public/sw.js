// Forge root service worker: shows browser push alerts and routes taps to /notifications.
const DEFAULT_TITLE = "Forge";
const DEFAULT_BODY = "New notification in Forge.";
const TARGET = "/notifications";

// Use a nonblank trimmed string field, otherwise fall back per field.
const copy = (value, fallback) => (typeof value === "string" && value.trim() ? value.trim() : fallback);

self.addEventListener("install", (event) => {
	event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
	event.waitUntil(self.clients.claim());
});

const show = async (tag, title, body) => {
	try {
		await self.registration.showNotification(title, {
			body,
			tag,
			badge: "/assets/notification-badge.png",
			data: { url: TARGET },
		});
	} catch {
		// Permission can be denied after delivery; the clients.postMessage hook still fires.
	}
};

self.addEventListener("push", (event) => {
	let tag = undefined;
	let title = DEFAULT_TITLE;
	let body = DEFAULT_BODY;
	try {
		const data = event.data?.json();
		if (typeof data?.tag === "string" && data.tag) tag = data.tag;
		title = copy(data?.title, DEFAULT_TITLE);
		body = copy(data?.body, DEFAULT_BODY);
	} catch {
		tag = undefined;
		title = DEFAULT_TITLE;
		body = DEFAULT_BODY;
	}
	event.waitUntil(
		(async () => {
			const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			for (const client of clients) client.postMessage({ title, body, tag: tag ?? null });
			await show(tag, title, body);
		})(),
	);
});

self.addEventListener("notificationclick", (event) => {
	event.notification.close();
	event.waitUntil(
		(async () => {
			const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			const existing = clients.find((client) => new URL(client.url).pathname === TARGET);
			if (existing) {
				await existing.focus();
				return;
			}
			await self.clients.openWindow(TARGET);
		})(),
	);
});

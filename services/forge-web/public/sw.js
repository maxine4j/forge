// Forge root service worker: shows browser push alerts and routes taps to /notifications.
const TITLE = "Forge";
const BODY = "New notification in Forge.";
const TARGET = "/notifications";

self.addEventListener("install", (event) => {
	event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
	event.waitUntil(self.clients.claim());
});

const show = async (tag) => {
	try {
		await self.registration.showNotification(TITLE, {
			body: BODY,
			tag,
			badge: "/assets/notification-badge.png",
			data: { url: TARGET },
		});
	} catch {
		// Permission can be denied after delivery; the clients.postMessage hook still fires.
	}
};

self.addEventListener("push", (event) => {
	let tag;
	try {
		const data = event.data?.json();
		if (typeof data?.tag === "string" && data.tag) tag = data.tag;
	} catch {
		tag = undefined;
	}
	event.waitUntil(
		(async () => {
			const clients = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
			for (const client of clients) client.postMessage({ title: TITLE, body: BODY, tag: tag ?? null });
			await show(tag);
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

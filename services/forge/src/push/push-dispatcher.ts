import { createLogger } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { TicketNotification } from "@forge/contracts/tickets";

import type { Actor } from "../auth/types.ts";
import type { IPushStore } from "./push-store.ts";
import type { IWebPushSender, PushSubscription } from "./web-push-sender.ts";

/** Reconcile periodically in case a commit notification is missed. */
const pollIntervalMs = 30_000;
/** Bounded fan-out keeps provider traffic predictable while the feed changes. */
const maximumConcurrentSends = 4;

/** Fixed preview copy per feed condition; plan text, requests and recovery messages stay in Forge. */
const notificationCopy = (notification: TicketNotification): { title: string; body: string } => {
	if (notification.kind === "chat-completed")
		return {
			title: `${notification.projectName.trim() || "Forge"} — ${notification.title}`,
			body: notification.excerpt.replace(/\s+/gu, " ").trim(),
		};
	if (notification.kind === "chat-request") {
		const title = notification.title.trim();
		return {
			title: title || "Forge chat",
			body: notification.request.kind === "input" ? "Feedback required" : "Approval required",
		};
	}
	const title = `${notification.ticket.id} — ${notification.ticket.title}`;
	if (notification.kind === "plan") return { title, body: "Plan ready for review" };
	if (notification.kind === "review") return { title, body: "Implementation ready for review" };
	if (notification.kind === "recovery") return { title, body: "Task needs attention" };
	if (!notification.request) return { title, body: "Response required" };
	return {
		title,
		body: notification.request.kind === "input" ? "Feedback required" : "Approval required",
	};
};

/** The occurrence ID identifies the event; branding and the click target stay fixed. */
export const pushPayload = (notification: TicketNotification): string => {
	const { title, body } = notificationCopy(notification);
	return JSON.stringify({ tag: notification.id, title, body, url: "/notifications" });
};

export interface INotificationFeed {
	list(actor: Actor): Promise<Array<TicketNotification>>;
}

interface DispatchTask {
	id: string;
	payload: string;
	subscription: PushSubscription;
}

/**
 * Diffs the notification bell feed against per-installation baselines and dispatches
 * new occurrence IDs. Enrollment and baseline updates are serialized with snapshot
 * selection; dispatch runs outside that lock with bounded concurrency.
 */
export class PushDispatcher {
	private readonly abort = new AbortController();
	/** Feed IDs already seen per endpoint; enrollment baselines and idempotent upserts preserve it. */
	private readonly baselines = new Map<string, Set<string>>();
	private readonly queue: DispatchTask[] = [];
	private readonly inflight = new Set<Promise<void>>();
	private active = 0;
	private loop?: Promise<void>;
	private wait?: AbortController;

	constructor(
		private readonly feed: INotificationFeed,
		private readonly actor: Actor,
		private readonly store: IPushStore,
		private readonly sender: IWebPushSender,
		private readonly sleep: ISleep,
		private readonly log: ReturnType<typeof createLogger> = createLogger("PushDispatcher"),
	) {}

	start(): void {
		this.loop ??= this.run();
	}
	wake(): void {
		this.wait?.abort();
	}

	/** Abort the poll loop and drain dispatch so SQLite stays open until sends settle. */
	async close(): Promise<void> {
		this.abort.abort();
		await this.loop;
		const pending = [...this.inflight];
		this.queue.length = 0;
		await Promise.allSettled(pending);
	}

	private async run(): Promise<void> {
		while (!this.abort.signal.aborted) {
			const wait = new AbortController();
			this.wait = wait;
			try {
				await this.poll();
			} catch (error) {
				this.log.warn({ err: error }, "Push dispatch poll failed");
			}
			try {
				if (!this.abort.signal.aborted && !wait.signal.aborted)
					await this.sleep(pollIntervalMs, AbortSignal.any([this.abort.signal, wait.signal]));
			} catch {
				// A commit or shutdown ends the wait.
			} finally {
				this.wait = undefined;
			}
		}
	}

	private async poll(): Promise<void> {
		const subscriptions = await this.store.list(this.actor.username);
		const endpoints = new Set(subscriptions.map((subscription) => subscription.endpoint));
		for (const endpoint of this.baselines.keys()) if (!endpoints.has(endpoint)) this.baselines.delete(endpoint);
		if (subscriptions.length === 0) return;
		let notifications: TicketNotification[];
		try {
			notifications = await this.feed.list(this.actor);
		} catch (error) {
			// A failed read keeps the last successful snapshot; delivery resumes on the next success.
			this.log.warn({ err: error }, "Notification feed read failed; retaining the last snapshot");
			return;
		}
		const feedIds = notifications.map((notification) => notification.id);
		const tasks: DispatchTask[] = [];
		for (const subscription of subscriptions) {
			const seen = this.baselines.get(subscription.endpoint);
			this.baselines.set(subscription.endpoint, new Set(feedIds));
			if (!seen) continue; // Enrollment baseline: never replay historical IDs.
			for (const notification of notifications)
				if (!seen.has(notification.id))
					tasks.push({ id: notification.id, payload: pushPayload(notification), subscription });
		}
		this.enqueue(tasks);
	}

	private enqueue(tasks: DispatchTask[]): void {
		if (this.abort.signal.aborted) return;
		this.queue.push(...tasks);
		this.pump();
	}

	private pump(): void {
		while (!this.abort.signal.aborted && this.active < maximumConcurrentSends && this.queue.length > 0) {
			const task = this.queue.shift();
			if (!task) return;
			this.active += 1;
			const work = this.deliver(task).finally(() => {
				this.active -= 1;
				this.inflight.delete(work);
				this.pump();
			});
			this.inflight.add(work);
		}
	}

	private async deliver(task: DispatchTask): Promise<void> {
		if (this.abort.signal.aborted) return;
		try {
			// A queued send may outlive its enrollment; recheck membership before delivering.
			if (!(await this.store.enabled(this.actor.username, task.subscription.endpoint))) return;
			const outcome = await this.sender.send(task.subscription, task.payload);
			this.log.debug({ id: task.id, outcome }, "Web Push notification dispatched");
			if (outcome === "expired") await this.expire(task.subscription);
		} catch (error) {
			this.log.warn({ err: error, id: task.id }, "Web Push delivery failed");
		}
	}

	/** Provider expiry removes the subscription only while the sent version is still current. */
	private async expire(subscription: PushSubscription): Promise<void> {
		try {
			const current = (await this.store.list(this.actor.username)).find(
				(item) => item.endpoint === subscription.endpoint,
			);
			if (
				current
				&& current.keys.p256dh === subscription.keys.p256dh
				&& current.keys.auth === subscription.keys.auth
			)
				await this.store.remove(this.actor.username, subscription.endpoint);
		} catch (error) {
			this.log.warn({ err: error }, "Expired push subscription cleanup failed");
		}
	}
}

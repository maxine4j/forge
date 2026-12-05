import { Readable } from "node:stream";

import { sleep, type ISleep } from "@forge/backend-infrastructure/sleep";
import type { AgentPreview } from "@forge/contracts/agents";

import { PreviewRendererUnavailable, type PreviewRender, type PreviewRenderer } from "./playwright-renderer.ts";
import type { WebPreviewState } from "./preview-state.ts";

const boundary = "forge-preview-frame";
export const previewStreamContentType = `multipart/x-mixed-replace; boundary=${boundary}`;

class FrameSubscriber extends Readable {
	private waiting = true;

	constructor() {
		super({ highWaterMark: 0 });
	}

	override _read(): void {
		this.waiting = true;
	}

	send(frame: Buffer): void {
		if (!this.waiting || this.destroyed || this.readableLength) return;
		this.waiting = false;
		this.push(frame);
	}

	finish(): void {
		this.push(null);
		this.resume();
	}
}

interface RenderSession {
	revision: number;
	controller: AbortController;
	subscribers: Set<FrameSubscriber>;
	done: Promise<void>;
}

export class PreviewFrameStreams {
	private readonly sessions = new Map<string, RenderSession>();
	private shutdown: Promise<void> | undefined;

	constructor(
		private readonly state: WebPreviewState,
		private readonly renderer: PreviewRenderer,
		private readonly onStatusChange: (chatId: string) => void,
		private readonly wait: ISleep = sleep,
	) {}

	subscribe(chatId: string, revision: number): Readable | undefined {
		const preview = this.state.get(chatId);
		if (this.shutdown || !preview || preview.revision !== revision) return undefined;
		this.replace(chatId);
		let session = this.sessions.get(chatId);
		if (!session || session.controller.signal.aborted) {
			if (!session && this.sessions.size >= 4) {
				this.setStatus(chatId, revision, "unavailable");
				return Readable.from([]);
			}
			const previous = session?.done;
			const controller = new AbortController();
			const subscribers = new Set<FrameSubscriber>();
			const next: RenderSession = {
				revision,
				controller,
				subscribers,
				done: Promise.resolve(previous).then(() => this.render(chatId, preview.url, next)),
			};
			this.sessions.set(chatId, next);
			session = next;
		}
		const current = session;
		const subscriber = new FrameSubscriber();
		current.subscribers.add(subscriber);
		subscriber.once("close", () => {
			current.subscribers.delete(subscriber);
			if (!current.subscribers.size) current.controller.abort();
		});
		return subscriber;
	}

	// Call when a tool request installs a new revision, even if its viewer has not connected yet.
	replace(chatId: string): void {
		const session = this.sessions.get(chatId);
		if (session && session.revision !== this.state.get(chatId)?.revision) this.stop(session);
	}

	close(): Promise<void> {
		this.shutdown ??= this.closeAll();
		return this.shutdown;
	}

	private async closeAll(): Promise<void> {
		const sessions = [...this.sessions.values()];
		for (const session of sessions) this.stop(session);
		await Promise.all([this.renderer.close(), ...sessions.map(({ done }) => done)]);
	}

	private stop(session: RenderSession): void {
		session.controller.abort();
		for (const subscriber of session.subscribers) subscriber.finish();
		session.subscribers.clear();
	}

	private setStatus(chatId: string, revision: number, status: AgentPreview["status"]): void {
		if (this.state.get(chatId)?.status === status) return;
		if (this.state.setStatus(chatId, revision, status)) this.onStatusChange(chatId);
	}

	private async render(chatId: string, url: string, session: RenderSession): Promise<void> {
		const { signal } = session.controller;
		let render: PreviewRender | undefined;
		try {
			signal.throwIfAborted();
			this.setStatus(chatId, session.revision, "requested");
			render = await this.renderer.open(url, signal);
			while (!signal.aborted) {
				const jpeg = await render.capture();
				if (signal.aborted) break;
				const header = Buffer.from(
					`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
				);
				const frame = Buffer.concat([header, jpeg, Buffer.from("\r\n")]);
				for (const subscriber of session.subscribers) subscriber.send(frame);
				this.setStatus(chatId, session.revision, "streaming");
				await this.wait(500, signal);
			}
		} catch (error) {
			if (!signal.aborted) {
				this.setStatus(
					chatId,
					session.revision,
					error instanceof PreviewRendererUnavailable ? "unavailable" : "failed",
				);
			}
		} finally {
			this.stop(session);
			try {
				await render?.close();
			} finally {
				if (this.sessions.get(chatId) === session) this.sessions.delete(chatId);
			}
		}
	}
}

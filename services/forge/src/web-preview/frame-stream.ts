import { Readable } from "node:stream";

import { sleep, type ISleep } from "@forge/backend-infrastructure/sleep";
import {
	agentPreviewCaptureSchema,
	type AgentPreview,
	type AgentPreviewCapture,
	type AgentPreviewClick,
} from "@forge/contracts/agents";

import {
	PreviewRendererUnavailable,
	type PreviewRender,
	type PreviewRenderer,
	type PreviewSnapshot,
} from "./playwright-renderer.ts";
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
	firstViewer: PromiseWithResolvers<void>;
	done: Promise<void>;
	render?: PreviewRender;
	clicking?: boolean;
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
		const session = this.ensure(chatId);
		if (!session) return Readable.from([]);
		const subscriber = new FrameSubscriber();
		session.subscribers.add(subscriber);
		session.firstViewer.resolve();
		subscriber.once("close", () => {
			session.subscribers.delete(subscriber);
			if (!session.subscribers.size) session.controller.abort();
		});
		return subscriber;
	}

	async click(chatId: string, revision: number, point: AgentPreviewClick): Promise<boolean> {
		const session = this.sessions.get(chatId);
		if (this.shutdown || this.state.get(chatId)?.revision !== revision || session?.revision !== revision)
			return false;
		const { signal } = session.controller;
		if (signal.aborted || !session.render || !session.subscribers.size || session.clicking) return false;
		session.clicking = true;
		try {
			await session.render.click(point);
			return !signal.aborted && this.state.get(chatId)?.revision === revision;
		} catch {
			return false;
		} finally {
			session.clicking = false;
		}
	}

	// On-demand capture shares the revision's live render session and serializes
	// with its frame loop. It fails cleanly when the session is unavailable,
	// replaced or closed while the snapshot is in flight.
	async capture(chatId: string, revision: number): Promise<AgentPreviewCapture | undefined> {
		const session = this.sessions.get(chatId);
		if (this.shutdown || !session || session.revision !== revision) return undefined;
		if (session.controller.signal.aborted || !session.render) return undefined;
		const render = session.render;
		let snapshot: PreviewSnapshot;
		try {
			snapshot = await render.captureSnapshot();
		} catch {
			return undefined;
		}
		if (this.shutdown || this.sessions.get(chatId) !== session || session.controller.signal.aborted)
			return undefined;
		return agentPreviewCaptureSchema.parse({
			image: snapshot.image.toString("base64"),
			width: snapshot.width,
			height: snapshot.height,
			elements: snapshot.elements,
		});
	}

	// Open the page and settle its status when a tool installs the revision.
	replace(chatId: string): void {
		this.ensure(chatId);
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
		session.firstViewer.resolve();
		for (const subscriber of session.subscribers) subscriber.finish();
		session.subscribers.clear();
	}

	// Guarantees a live render session for the chat's current revision, stopping
	// a stale one. The four-context cap applies here, so an installed revision
	// settles its status even when no viewer ever connects.
	private ensure(chatId: string): RenderSession | undefined {
		if (this.shutdown) return undefined;
		const preview = this.state.get(chatId);
		if (!preview) return undefined;
		const existing = this.sessions.get(chatId);
		if (existing?.revision === preview.revision && !existing.controller.signal.aborted) return existing;
		const previous = existing?.done;
		if (existing) {
			this.stop(existing);
			this.sessions.delete(chatId);
		}
		if (this.sessions.size >= 4) {
			this.setStatus(chatId, preview.revision, "unavailable");
			return undefined;
		}
		const controller = new AbortController();
		const subscribers = new Set<FrameSubscriber>();
		const next: RenderSession = {
			revision: preview.revision,
			controller,
			subscribers,
			firstViewer: Promise.withResolvers<void>(),
			done: Promise.resolve(previous).then(() => this.render(chatId, preview.url, next)),
		};
		this.sessions.set(chatId, next);
		return next;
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
			signal.throwIfAborted();
			session.render = render;
			this.setStatus(chatId, session.revision, "streaming");
			await session.firstViewer.promise;
			while (!signal.aborted) {
				const jpeg = await render.capture();
				if (signal.aborted) break;
				const header = Buffer.from(
					`--${boundary}\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpeg.length}\r\n\r\n`,
				);
				const frame = Buffer.concat([header, jpeg, Buffer.from("\r\n")]);
				for (const subscriber of session.subscribers) subscriber.send(frame);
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
			session.render = undefined;
			try {
				await render?.close();
			} finally {
				if (this.sessions.get(chatId) === session) this.sessions.delete(chatId);
			}
		}
	}
}

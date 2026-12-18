import { once } from "node:events";

import { errors } from "playwright";
import { expect, test, vi } from "vitest";

import { PreviewFrameStreams, previewStreamContentType } from "./frame-stream.ts";
import { PreviewRendererUnavailable } from "./playwright-renderer.ts";
import { WebPreviewState } from "./preview-state.ts";

function setup() {
	const state = new WebPreviewState();
	const capture = vi.fn(async () => Buffer.from("jpeg"));
	const captureSnapshot = vi.fn(async () => ({
		image: Buffer.from("snapshot"),
		width: 1280,
		height: 720,
		elements: [] as { x: number; y: number; width: number; height: number }[],
	}));
	const close = vi.fn(async () => {});
	const click = vi.fn(async () => {});
	const renderer = {
		open: vi.fn(async () => ({ capture, captureSnapshot, click, close })),
		close: vi.fn(async () => {}),
	};
	const notify = vi.fn();
	const ticks: (() => void)[] = [];
	const wait = vi.fn((_: number, signal?: AbortSignal) => {
		const tick = Promise.withResolvers<void>();
		const abort = () => tick.reject(signal?.reason);
		signal?.addEventListener("abort", abort, { once: true });
		ticks.push(() => tick.resolve(undefined));
		return tick.promise.finally(() => signal?.removeEventListener("abort", abort));
	});
	const streams = new PreviewFrameStreams(state, renderer, notify, wait);
	const request = (id: string) => state.request(id, `http://localhost/${id}`);
	const subscribe = (id: string, revision = state.get(id)?.revision ?? request(id)) => {
		const stream = streams.subscribe(id, revision);
		if (!stream) throw new Error("Missing stream");
		return stream;
	};
	return {
		state,
		renderer,
		streams,
		capture,
		captureSnapshot,
		click,
		close,
		request,
		subscribe,
		notify,
		ticks,
		wait,
	};
}

test("only dispatches one click at a time to the current viewed revision", async () => {
	const { streams, state, subscribe, request, click } = setup();
	const point = { x: 0.25, y: 0.5 };
	const pending = Promise.withResolvers<void>();
	try {
		const revision = request("one");
		streams.replace("one");
		await vi.waitFor(() => expect(state.view("one")?.status).toBe("streaming"));
		expect(await streams.click("one", revision, point)).toBe(false);
		await once(subscribe("one", revision), "data");
		click.mockReturnValueOnce(pending.promise);
		const first = streams.click("one", revision, point);
		expect(await streams.click("one", revision, point)).toBe(false);
		expect(click).toHaveBeenCalledExactlyOnceWith(point);
		const replacement = request("one");
		streams.replace("one");
		pending.resolve();
		expect(await first).toBe(false);
		expect(await streams.click("one", revision, point)).toBe(false);
		await once(subscribe("one", replacement), "data");
		expect(await streams.click("one", replacement, point)).toBe(true);
	} finally {
		pending.resolve();
		await streams.close();
	}
});

test("shares a multipart capture loop and skips frames for a backpressured subscriber", async () => {
	const { streams, subscribe, renderer, capture, close, ticks, wait } = setup();
	try {
		const slow = subscribe("one");
		const fast = subscribe("one");
		const [frame] = await once(fast, "data");
		expect(previewStreamContentType).toBe("multipart/x-mixed-replace; boundary=forge-preview-frame");
		expect(String(frame)).toBe(
			"--forge-preview-frame\r\nContent-Type: image/jpeg\r\nContent-Length: 4\r\n\r\njpeg\r\n",
		);
		expect(renderer.open).toHaveBeenCalledTimes(1);
		expect(wait).toHaveBeenCalledWith(500, expect.any(AbortSignal));
		expect(slow.readableLength).toBe(frame.length);
		await vi.waitFor(() => expect(wait).toHaveBeenCalledTimes(1));
		capture.mockResolvedValue(Buffer.from("newer"));
		const next = once(fast, "data");
		ticks.shift()?.();
		expect(String((await next)[0])).toContain("newer");
		expect(slow.readableLength).toBe(frame.length);
		expect(String(slow.read())).toBe(String(frame));
		expect(capture).toHaveBeenCalledTimes(2);
		fast.destroy();
		await once(fast, "close");
		expect(close).not.toHaveBeenCalled();
		slow.destroy();
		await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
		expect(wait.mock.calls.at(-1)?.[1]?.aborted).toBe(true);
		expect(capture).toHaveBeenCalledTimes(2);
		await once(subscribe("one"), "data");
		expect(renderer.open).toHaveBeenCalledTimes(2);
		expect(capture).toHaveBeenCalledTimes(3);
	} finally {
		await streams.close();
	}
});

test("caps contexts and replaces a viewed revision before opening its successor", async () => {
	const { streams, subscribe, state, request, renderer, close, notify } = setup();
	try {
		const first = subscribe("one");
		for (const id of ["two", "three", "four"]) subscribe(id);
		const denied = subscribe("five");
		expect(await denied[Symbol.asyncIterator]().next()).toMatchObject({ done: true });
		expect(state.view("five")?.status).toBe("unavailable");
		expect(renderer.open).toHaveBeenCalledTimes(4);
		const gone = once(first, "close");
		const secondRevision = request("one");
		streams.replace("one");
		expect(streams.subscribe("one", secondRevision - 1)).toBeUndefined();
		await gone;
		await once(subscribe("one", secondRevision), "data");
		expect(renderer.open).toHaveBeenCalledTimes(5);
		expect(close.mock.invocationCallOrder[0]).toBeLessThan(renderer.open.mock.invocationCallOrder[4] ?? 0);
		expect(notify).toHaveBeenCalledWith("one");
	} finally {
		await streams.close();
	}
	expect(close).toHaveBeenCalledTimes(5);
	expect(renderer.close).toHaveBeenCalledTimes(1);
	expect(streams.subscribe("one", 2)).toBeUndefined();
});

test("opens an installed revision without capturing frames until a viewer attaches", async () => {
	const { streams, state, renderer, capture, notify, wait, subscribe } = setup();
	try {
		renderer.open.mockRejectedValueOnce(new PreviewRendererUnavailable());
		state.request("one", "http://localhost/one");
		streams.replace("one");
		await vi.waitFor(() => expect(state.view("one")?.status).toBe("unavailable"));
		expect(notify).toHaveBeenCalledWith("one");

		const revision = state.request("two", "http://localhost/two");
		streams.replace("two");
		await vi.waitFor(() => expect(state.view("two")?.status).toBe("streaming"));
		expect(await streams.capture("two", revision)).toMatchObject({ width: 1280, height: 720 });
		expect(capture).not.toHaveBeenCalled();
		expect(wait).not.toHaveBeenCalled();
		await once(subscribe("two", revision), "data");
		expect(capture).toHaveBeenCalledTimes(1);
		expect(renderer.open).toHaveBeenCalledTimes(2);
	} finally {
		await streams.close();
	}
});

test("a navigation timeout, screenshot failure, or unavailable browser permits retry", async () => {
	const { streams, subscribe, state, renderer, capture, close } = setup();
	try {
		renderer.open.mockRejectedValueOnce(new errors.TimeoutError("navigation"));
		await once(subscribe("one"), "close");
		expect(state.view("one")?.status).toBe("failed");

		renderer.open.mockRejectedValueOnce(new PreviewRendererUnavailable());
		await once(subscribe("one"), "close");
		expect(state.view("one")?.status).toBe("unavailable");

		capture.mockRejectedValueOnce(new errors.TimeoutError("screenshot"));
		await once(subscribe("one"), "close");
		expect(state.view("one")?.status).toBe("failed");
		expect(close).toHaveBeenCalledTimes(1);

		capture.mockRejectedValueOnce(new Error("Browser disconnected"));
		await once(subscribe("one"), "close");
		expect(state.view("one")?.status).toBe("failed");
		expect(close).toHaveBeenCalledTimes(2);

		await once(subscribe("one"), "data");
		expect(state.view("one")?.status).toBe("streaming");
	} finally {
		await streams.close();
	}
});

test("captures snapshots from the current revision's session and fails cleanly once replaced, closed or opening", async () => {
	const { streams, subscribe, state, request, renderer, captureSnapshot, close } = setup();
	try {
		subscribe("one");
		expect(await streams.capture("one", state.get("one")?.revision ?? 0)).toBeUndefined();
		expect(await streams.capture("two", 1)).toBeUndefined();
		await vi.waitFor(() => expect(renderer.open).toHaveBeenCalledTimes(1));
		expect(await streams.capture("one", 1)).toEqual({
			image: Buffer.from("snapshot").toString("base64"),
			width: 1280,
			height: 720,
			elements: [],
		});
		expect(captureSnapshot).toHaveBeenCalledTimes(1);

		// A newer revision replaces the session; the old revision stops answering.
		const replaced = state.request("one", "http://localhost/two-revision");
		streams.replace("one");
		await vi.waitFor(() => expect(renderer.open).toHaveBeenCalledTimes(2));
		expect(await streams.capture("one", 1)).toBeUndefined();
		expect(await streams.capture("one", replaced)).toEqual({
			image: Buffer.from("snapshot").toString("base64"),
			width: 1280,
			height: 720,
			elements: [],
		});

		// A session whose renderer fails to open never serves a snapshot.
		renderer.open.mockRejectedValueOnce(new PreviewRendererUnavailable());
		request("two");
		streams.replace("two");
		await vi.waitFor(() => expect(state.view("two")?.status).toBe("unavailable"));
		expect(await streams.capture("two", state.view("two")?.revision ?? 0)).toBeUndefined();

		captureSnapshot.mockRejectedValueOnce(new Error("Preview page closed"));
		expect(await streams.capture("one", replaced)).toBeUndefined();
		captureSnapshot.mockResolvedValueOnce({
			image: Buffer.from("later"),
			width: 1280,
			height: 720,
			elements: [],
		});
		expect(await streams.capture("one", replaced)).toEqual({
			image: Buffer.from("later").toString("base64"),
			width: 1280,
			height: 720,
			elements: [],
		});
	} finally {
		await streams.close();
	}
	expect(close).toHaveBeenCalledTimes(2);
	expect(await streams.capture("one", 2)).toBeUndefined();
});

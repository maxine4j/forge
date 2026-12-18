import type { AgentPreviewClick } from "@forge/contracts/agents";
import { chromium } from "playwright";
import type { Browser, Page } from "playwright";

const timeout = 10_000;
const viewport = { width: 1280, height: 720 };
const maxElementBoxes = 1000;

export interface PreviewElementBox {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface PreviewSnapshot {
	image: Buffer;
	width: number;
	height: number;
	elements: PreviewElementBox[];
}

export interface PreviewRender {
	capture(): Promise<Buffer>;
	captureSnapshot(): Promise<PreviewSnapshot>;
	click(point: AgentPreviewClick): Promise<void>;
	close(): Promise<void>;
}

export interface PreviewRenderer {
	open(url: string, signal: AbortSignal): Promise<PreviewRender>;
	close(): Promise<void>;
}

export class PreviewRendererUnavailable extends Error {}

function isWebUrl(value: string): boolean {
	const protocol = URL.parse(value)?.protocol;
	return protocol === "http:" || protocol === "https:";
}

// Bounded geometry of visible, hit-testable top-level elements, clipped to the
// viewport. iframe elements are opaque, so their boxes and contents are omitted.
const collectGeometry = async (page: Page, maxElementBoxes: number) =>
	page.evaluate<{ width: number; height: number; boxes: PreviewElementBox[] }, number>((max) => {
		const boxes: { x: number; y: number; width: number; height: number }[] = [];
		for (const element of document.querySelectorAll("*")) {
			if (boxes.length >= max) break;
			if (element.tagName === "IFRAME") continue;
			const rect = element.getBoundingClientRect();
			const x = Math.max(0, Math.floor(rect.left));
			const y = Math.max(0, Math.floor(rect.top));
			const width = Math.min(window.innerWidth, Math.ceil(rect.right)) - x;
			const height = Math.min(window.innerHeight, Math.ceil(rect.bottom)) - y;
			if (width < 1 || height < 1) continue;
			const check = element as Element & {
				checkVisibility?: (options?: Record<string, boolean>) => boolean;
			};
			if (typeof check.checkVisibility === "function") {
				if (
					!check.checkVisibility({
						checkOpacity: true,
						checkVisibilityCSS: true,
						contentVisibilityAuto: true,
					})
				)
					continue;
			}
			const hit = document.elementFromPoint(
				Math.min(window.innerWidth - 1, x + Math.floor(width / 2)),
				Math.min(window.innerHeight - 1, y + Math.floor(height / 2)),
			);
			if (hit !== element && !(hit && element.contains(hit))) continue;
			boxes.push({ x, y, width, height });
		}
		return { width: window.innerWidth, height: window.innerHeight, boxes };
	}, maxElementBoxes);

export class PlaywrightPreviewRenderer implements PreviewRenderer {
	private browser: Promise<Browser> | undefined;
	private closed = false;

	constructor(private readonly launch = chromium.launch.bind(chromium)) {}

	private getBrowser(): Promise<Browser> {
		if (this.closed) throw new PreviewRendererUnavailable();
		if (this.browser) return this.browser;
		const pending = this.launch({
			headless: true,
			// Chromium's own OS sandbox needs unprivileged user namespaces, which AppArmor
			// restricts on Ubuntu 24.04 hosts, so previews would never render. The container
			// boundary provides the isolation instead. See the trade-off documented in
			// docs/development.md#standalone-web-preview-verification.
			chromiumSandbox: false,
			timeout,
			ignoreDefaultArgs: ["--disable-popup-blocking"],
			args: ["--no-sandbox", "--block-new-web-contents"],
			// Playwright supplies the temporary browser profile. Keep user-level stores out of Chromium.
			env: { PATH: process.env["PATH"], HOME: "/dev/null", LANG: "C.UTF-8" },
		}).then(
			(browser) => {
				browser.once("disconnected", () => {
					if (this.browser === pending) this.browser = undefined;
				});
				return browser;
			},
			() => {
				if (this.browser === pending) this.browser = undefined;
				throw new PreviewRendererUnavailable();
			},
		);
		this.browser = pending;
		return pending;
	}

	async open(url: string, signal: AbortSignal): Promise<PreviewRender> {
		if (!isWebUrl(url)) throw new Error("Unsupported preview URL");
		signal.throwIfAborted();
		const browser = await this.getBrowser();
		signal.throwIfAborted();
		const context = await browser.newContext({
			viewport,
			acceptDownloads: false,
			permissions: [],
			serviceWorkers: "block",
		});
		let closing: Promise<void> | undefined;
		const close = () => {
			signal.removeEventListener("abort", interrupt);
			return (closing ??= context.close().catch(() => {
				// A disconnected browser already released its contexts.
			}));
		};
		const interrupt = () => void close();
		signal.addEventListener("abort", interrupt, { once: true });
		// Serialize input and screenshot operations on the shared page.
		let tail: Promise<unknown> = Promise.resolve();
		const serialize = <Result>(operation: () => Promise<Result>): Promise<Result> => {
			const pending = tail.then(operation);
			tail = pending.then(
				() => {},
				() => {},
			);
			return pending;
		};
		try {
			signal.throwIfAborted();
			await context.route("**/*", (route) =>
				!route.request().isNavigationRequest() || isWebUrl(route.request().url())
					? route.continue()
					: route.abort(),
			);
			const page = await context.newPage();
			context.on("page", (popup) => void popup.close().catch(() => {}));
			page.on("download", (download) => void download.cancel().catch(() => {}));
			// Only the main frame is previewed; child-frame navigations (for example
			// an iframe srcdoc) are opaque and must not interrupt the session.
			page.on("framenavigated", (frame) => {
				if (frame === page.mainFrame() && !isWebUrl(frame.url())) interrupt();
			});
			const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
			if (!response || response.status() >= 400 || closing) throw new Error("Preview navigation failed");
			return {
				click: ({ x, y }) =>
					serialize(async () => {
						signal.throwIfAborted();
						if (closing || !isWebUrl(page.url())) throw new Error("Preview page closed");
						await page.mouse.click(Math.floor(x * viewport.width), Math.floor(y * viewport.height));
					}),
				capture: () =>
					serialize(async () => {
						if (closing || !isWebUrl(page.url())) throw new Error("Preview page closed");
						const jpeg = await page.screenshot({ type: "jpeg", quality: 80, timeout });
						if (closing) throw new Error("Preview page closed");
						return jpeg;
					}),
				captureSnapshot: () =>
					serialize(async () => {
						if (closing || !isWebUrl(page.url())) throw new Error("Preview page closed");
						const before = await collectGeometry(page, maxElementBoxes).catch(() => undefined);
						const jpeg = await page.screenshot({ type: "jpeg", quality: 80, timeout });
						const after = await collectGeometry(page, maxElementBoxes).catch(() => undefined);
						if (closing || !isWebUrl(page.url())) throw new Error("Preview page closed");
						// Geometry that fails or changes between samples cannot be
						// trusted to match the screenshot; report it as unavailable.
						const elements =
							before && after && JSON.stringify(before.boxes) === JSON.stringify(after.boxes)
								? before.boxes
								: [];
						return {
							image: jpeg,
							width: after?.width ?? before?.width ?? viewport.width,
							height: after?.height ?? before?.height ?? viewport.height,
							elements,
						} satisfies PreviewSnapshot;
					}),
				close,
			};
		} catch (error) {
			await close();
			throw error;
		}
	}

	async close(): Promise<void> {
		this.closed = true;
		const browser = await this.browser?.catch(() => undefined);
		await browser?.close();
	}
}

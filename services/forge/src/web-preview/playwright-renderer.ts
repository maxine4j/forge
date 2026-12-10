import { chromium } from "playwright";
import type { Browser } from "playwright";

const timeout = 10_000;

export interface PreviewRender {
	capture(): Promise<Buffer>;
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
			viewport: { width: 1280, height: 720 },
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
			page.on("framenavigated", (frame) => {
				if (!isWebUrl(frame.url())) interrupt();
			});
			const response = await page.goto(url, { waitUntil: "domcontentloaded", timeout });
			if (!response || response.status() >= 400 || closing) throw new Error("Preview navigation failed");
			return {
				capture: async () => {
					if (closing || !isWebUrl(page.url())) throw new Error("Preview page closed");
					const jpeg = await page.screenshot({ type: "jpeg", quality: 80, timeout });
					if (closing) throw new Error("Preview page closed");
					return jpeg;
				},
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

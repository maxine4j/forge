import { useEffect, useRef, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import {
	disableBrowserPush,
	enableBrowserPush,
	fetchPushPublicKey,
	iosHomeScreenGuidanceNeeded,
	pushSupported,
	reconcileBrowserPush,
	type PushState,
} from "../push/browser-push.ts";

const statusMessages: Record<PushState, string> = {
	unsupported: "This browser does not support push notifications.",
	denied: "Notifications are blocked for this site. Update your browser notification settings to receive them.",
	ready: "Browser push is off for this installation.",
	enabled: "Browser push is on for this installation.",
};

export const PushControls = ({ api }: { api: IWorkspaceApi }) => {
	const [state, setState] = useState<PushState>(() => (pushSupported() ? "ready" : "unsupported"));
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const publicKey = useRef<string | null>(null);
	const guidance = iosHomeScreenGuidanceNeeded();
	useEffect(() => {
		let active = true;
		const reconcile = () => {
			void reconcileBrowserPush(api).then((next) => {
				if (active && next) setState(next);
			});
		};
		reconcile();
		if (pushSupported())
			void fetchPushPublicKey(api).then(
				(key) => {
					publicKey.current = key;
				},
				() => undefined,
			);
		const onVisibility = () => {
			if (document.visibilityState === "visible") reconcile();
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			active = false;
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [api]);
	const enable = async () => {
		if (busy) return;
		setBusy(true);
		setError("");
		try {
			setState(await enableBrowserPush(api, publicKey.current));
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not enable browser push. Retry.");
		} finally {
			setBusy(false);
		}
	};
	const disable = async () => {
		if (busy) return;
		setBusy(true);
		setError("");
		try {
			await disableBrowserPush(api);
			setState("ready");
		} catch (cause) {
			setError(cause instanceof Error ? cause.message : "Could not disable browser push. Retry.");
		} finally {
			setBusy(false);
		}
	};
	return (
		<section className='push-controls' aria-label='Browser push notifications'>
			<h3>Browser push</h3>
			<p role='status'>{statusMessages[state]}</p>
			{guidance && (
				<p className='push-guidance'>
					iPhone and iPad deliver push notifications only to installed web apps. In Safari, open the Share
					menu and tap Add to Home Screen, then open Forge from the Home Screen to enable browser push.
				</p>
			)}
			{error && <p className='push-error'>{error}</p>}
			{state === "ready" && (
				<button type='button' disabled={busy} onClick={() => void enable()}>
					Enable browser push
				</button>
			)}
			{state === "enabled" && (
				<button type='button' disabled={busy} onClick={() => void disable()}>
					Disable browser push
				</button>
			)}
		</section>
	);
};

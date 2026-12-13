import type { AgentPreviewCapture, AgentPreviewFeedback, AgentPreviewFeedbackRegion } from "@forge/contracts/agents";
import {
	useCallback,
	useEffect,
	useRef,
	useState,
	useSyncExternalStore,
	type PointerEvent as ReactPointerEvent,
} from "react";

export const previewFeedbackMaxRegions = 10;
export const previewFeedbackMaxNoteLength = 500;
const feedbackImageLimit = 1024 * 1024;

export interface PreviewFeedbackDraft {
	capture: AgentPreviewCapture;
	revision: number;
	regions: AgentPreviewFeedbackRegion[];
}

// Unsent drafts live only in memory, keyed by their originating chat, and end
// when discarded, replaced by a newer capture, sent, or the page reloads.
const drafts = new Map<string, PreviewFeedbackDraft>();
const listeners = new Map<string, Set<() => void>>();

const notify = (chatId: string): void => {
	for (const listener of listeners.get(chatId) ?? []) listener();
};

export const readPreviewFeedbackDraft = (chatId: string): PreviewFeedbackDraft | undefined => drafts.get(chatId);

export const writePreviewFeedbackDraft = (chatId: string, draft: PreviewFeedbackDraft): void => {
	drafts.set(chatId, draft);
	notify(chatId);
};

/** Removes a draft, or only the given draft object when an expected identity is supplied. */
export const clearPreviewFeedbackDraft = (chatId: string, expected?: PreviewFeedbackDraft): void => {
	if (expected !== undefined && drafts.get(chatId) !== expected) return;
	if (!drafts.delete(chatId)) return;
	notify(chatId);
};

/** Subscribes to the in-memory feedback draft for a chat, re-rendering the caller when it changes. */
export const subscribePreviewFeedbackDraft = (chatId: string, listener: () => void): (() => void) => {
	let registered = listeners.get(chatId);
	if (!registered) {
		registered = new Set();
		listeners.set(chatId, registered);
	}
	registered.add(listener);
	return () => {
		registered.delete(listener);
		if (registered.size === 0) listeners.delete(chatId);
	};
};

/** Reactively reads the current feedback draft for a chat, or undefined while none exists. */
export const usePreviewFeedbackDraft = (chatId: string | undefined): PreviewFeedbackDraft | undefined => {
	const subscribe = useCallback(
		(onChange: () => void) =>
			chatId === undefined ? () => undefined : subscribePreviewFeedbackDraft(chatId, onChange),
		[chatId],
	);
	const getSnapshot = useCallback(() => (chatId === undefined ? undefined : drafts.get(chatId)), [chatId]);
	return useSyncExternalStore(subscribe, getSnapshot);
};

/** A draft is sendable when it holds 1–10 in-bounds regions, each with a trimmed 1–500 character note. */
export const previewFeedbackValid = (draft: PreviewFeedbackDraft): boolean => {
	if (draft.regions.length < 1 || draft.regions.length > previewFeedbackMaxRegions) return false;
	return draft.regions.every((region) => {
		const note = region.note.trim();
		if (note.length < 1 || note.length > previewFeedbackMaxNoteLength) return false;
		return (
			region.x >= 0
			&& region.y >= 0
			&& region.x + region.width <= draft.capture.width
			&& region.y + region.height <= draft.capture.height
		);
	});
};

const base64ByteLength = (value: string): number => {
	const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
	return (value.length * 3) / 4 - padding;
};

/** Builds the `previewFeedback` payload for a send: a marked JPEG plus trimmed, numbered regions. */
export const buildPreviewFeedbackPayload = async (draft: PreviewFeedbackDraft): Promise<AgentPreviewFeedback> => {
	const image = await exportPreviewFeedbackImage(draft);
	return {
		image,
		width: draft.capture.width,
		height: draft.capture.height,
		revision: draft.revision,
		regions: draft.regions.map(({ x, y, width, height, note }) => ({
			x,
			y,
			width,
			height,
			note: note.trim(),
		})),
	};
};

const loadImage = (src: string): Promise<HTMLImageElement> =>
	new Promise((resolve, reject) => {
		const image = new Image();
		image.onload = () => resolve(image);
		image.onerror = () => reject(new Error("Could not decode the captured screenshot."));
		image.src = src;
	});

/** Draws the numbered region marks onto the frozen capture and returns a base64 JPEG within 1 MiB. */
export const exportPreviewFeedbackImage = async (draft: PreviewFeedbackDraft): Promise<string> => {
	const { capture, regions } = draft;
	const image = await loadImage(`data:image/jpeg;base64,${capture.image}`);
	const canvas = document.createElement("canvas");
	canvas.width = capture.width;
	canvas.height = capture.height;
	const context = canvas.getContext("2d");
	if (!context) throw new Error("Canvas is unavailable in this browser.");
	context.drawImage(image, 0, 0, capture.width, capture.height);
	const edge = Math.max(2, Math.round(Math.min(capture.width, capture.height) / 160));
	const badge = Math.max(18, Math.round(Math.min(capture.width, capture.height) / 16));
	for (const [index, region] of regions.entries()) {
		context.strokeStyle = "#e5484d";
		context.lineWidth = edge;
		context.strokeRect(region.x + edge / 2, region.y + edge / 2, region.width - edge, region.height - edge);
		context.fillStyle = "#e5484d";
		context.fillRect(region.x, region.y, badge, badge);
		context.fillStyle = "#ffffff";
		context.font = `bold ${Math.round(badge * 0.66)}px sans-serif`;
		context.textAlign = "center";
		context.textBaseline = "middle";
		context.fillText(String(index + 1), region.x + badge / 2, region.y + badge / 2);
	}
	for (let quality = 0.9; quality > 0.05; quality -= 0.1) {
		const data = canvas.toDataURL("image/jpeg", quality);
		const encoded = data.slice(data.indexOf(",") + 1);
		if (base64ByteLength(encoded) <= feedbackImageLimit) return encoded;
	}
	throw new Error("The annotated screenshot exceeds the size limit.");
};

type FeedbackMode = "pick" | "rectangle";

const clampCoordinate = (value: number, limit: number) => Math.max(0, Math.min(limit, value));

export const PreviewFeedback = ({
	chatId,
	draft,
	onDiscard,
}: {
	chatId: string;
	draft: PreviewFeedbackDraft;
	onDiscard: () => void;
}) => {
	const { capture } = draft;
	const [regions, setRegions] = useState<AgentPreviewFeedbackRegion[]>(draft.regions);
	const [mode, setMode] = useState<FeedbackMode>(capture.elements.length > 0 ? "pick" : "rectangle");
	const [notice, setNotice] = useState("");
	const [drag, setDrag] = useState<AgentPreviewFeedbackRegion | undefined>(undefined);
	const [view, setView] = useState({ scale: 0, offsetX: 0, offsetY: 0 });
	const frameRef = useRef<HTMLDivElement>(null);
	const dragStart = useRef<{ x: number; y: number } | undefined>(undefined);
	const dragCancelled = useRef(false);

	useEffect(() => {
		const frame = frameRef.current;
		if (!frame) return;
		const measure = () => {
			const bounds = frame.getBoundingClientRect();
			const scale = Math.min(bounds.width / capture.width, bounds.height / capture.height);
			setView({
				scale: scale > 0 ? scale : 0,
				offsetX: scale > 0 ? (bounds.width - capture.width * scale) / 2 : 0,
				offsetY: scale > 0 ? (bounds.height - capture.height * scale) / 2 : 0,
			});
		};
		measure();
		const observer = new ResizeObserver(measure);
		observer.observe(frame);
		return () => observer.disconnect();
	}, [capture.width, capture.height]);

	// Escape cancels an in-progress rectangle drag.
	useEffect(() => {
		if (!drag) return;
		const cancel = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			dragCancelled.current = true;
			setDrag(undefined);
		};
		window.addEventListener("keydown", cancel);
		return () => window.removeEventListener("keydown", cancel);
	}, [drag]);

	const persist = (next: AgentPreviewFeedbackRegion[]) => {
		setRegions(next);
		writePreviewFeedbackDraft(chatId, { capture, revision: draft.revision, regions: next });
		setNotice("");
	};

	// The displayed image is letterboxed inside the frame; translate pointer
	// positions into whole image pixels using the frame's displayed bounds.
	const toImage = (clientX: number, clientY: number): { x: number; y: number } => {
		const bounds = frameRef.current?.getBoundingClientRect();
		if (!bounds || !(bounds.width > 0) || !(bounds.height > 0)) return { x: 0, y: 0 };
		const scale = Math.min(bounds.width / capture.width, bounds.height / capture.height);
		if (!(scale > 0)) return { x: 0, y: 0 };
		const offsetX = (bounds.width - capture.width * scale) / 2;
		const offsetY = (bounds.height - capture.height * scale) / 2;
		return {
			x: Math.round(clampCoordinate((clientX - bounds.left - offsetX) / scale, capture.width)),
			y: Math.round(clampCoordinate((clientY - bounds.top - offsetY) / scale, capture.height)),
		};
	};

	const addRegion = (region: Omit<AgentPreviewFeedbackRegion, "note">) => {
		if (regions.length >= previewFeedbackMaxRegions) {
			setNotice(`At most ${previewFeedbackMaxRegions} regions per screenshot.`);
			return;
		}
		persist([...regions, { ...region, note: "" }]);
	};

	// The smallest captured element containing the point wins; ties keep capture order.
	const pickElement = (point: { x: number; y: number }) => {
		let best: AgentPreviewFeedbackRegion | undefined;
		for (const element of capture.elements) {
			const x = clampCoordinate(element.x, capture.width);
			const y = clampCoordinate(element.y, capture.height);
			const width = Math.min(capture.width, element.x + element.width) - x;
			const height = Math.min(capture.height, element.y + element.height) - y;
			if (width < 1 || height < 1) continue;
			if (point.x < x || point.y < y || point.x >= x + width || point.y >= y + height) continue;
			if (!best || width * height < best.width * best.height) best = { x, y, width, height, note: "" };
		}
		if (!best) {
			setNotice("No supported element at that position.");
			return;
		}
		addRegion(best);
	};

	const changeNote = (index: number, note: string) => {
		persist(regions.map((region, position) => (position === index ? { ...region, note } : region)));
	};

	const removeRegion = (index: number) => {
		persist(regions.filter((_, position) => position !== index));
	};

	const discard = () => {
		clearPreviewFeedbackDraft(chatId);
		onDiscard();
	};

	const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
		if (mode !== "rectangle" || !event.isPrimary || event.button !== 0) return;
		event.preventDefault();
		event.currentTarget.setPointerCapture(event.pointerId);
		dragStart.current = toImage(event.clientX, event.clientY);
		dragCancelled.current = false;
		setDrag(undefined);
	};

	const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
		const start = dragStart.current;
		if (!start || dragCancelled.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
		const point = toImage(event.clientX, event.clientY);
		setDrag({
			x: Math.min(start.x, point.x),
			y: Math.min(start.y, point.y),
			width: Math.abs(point.x - start.x),
			height: Math.abs(point.y - start.y),
			note: "",
		});
	};

	const commitDrag = () => {
		const current = drag;
		dragStart.current = undefined;
		setDrag(undefined);
		if (!current || dragCancelled.current || current.width < 1 || current.height < 1) {
			dragCancelled.current = false;
			return;
		}
		addRegion(current);
	};

	const cancelDrag = () => {
		dragStart.current = undefined;
		dragCancelled.current = true;
		setDrag(undefined);
	};

	const ready = previewFeedbackValid({ capture, revision: draft.revision, regions });
	const markStyle = (region: { x: number; y: number; width: number; height: number }) => ({
		left: view.offsetX + region.x * view.scale,
		top: view.offsetY + region.y * view.scale,
		width: region.width * view.scale,
		height: region.height * view.scale,
	});

	return (
		<section className='preview-feedback' role='region' aria-label='Screenshot feedback'>
			<div className='preview-feedback-toolbar'>
				<button
					type='button'
					aria-pressed={mode === "pick"}
					disabled={capture.elements.length === 0}
					onClick={() => {
						setMode("pick");
						cancelDrag();
					}}
				>
					Pick element
				</button>
				<button
					type='button'
					aria-pressed={mode === "rectangle"}
					onClick={() => {
						setMode("rectangle");
						cancelDrag();
					}}
				>
					Draw rectangle
				</button>
				<span role='status'>
					{notice
						|| (ready
							? "Screenshot feedback is ready to send."
							: regions.length === 0
								? "Add a region to prepare feedback."
								: "Every region needs a note before sending.")}
				</span>
				<button type='button' onClick={discard}>
					Discard screenshot
				</button>
			</div>
			<div className='preview-feedback-stage'>
				<div
					className='preview-feedback-frame'
					ref={frameRef}
					onPointerDown={onPointerDown}
					onPointerMove={onPointerMove}
					onPointerUp={commitDrag}
					onPointerCancel={cancelDrag}
					onClick={(event) => {
						if (mode !== "pick" || event.button !== 0) return;
						pickElement(toImage(event.clientX, event.clientY));
					}}
				>
					<img src={`data:image/jpeg;base64,${capture.image}`} alt='Captured web preview' draggable={false} />
					{regions.map((region, index) => (
						<div
							key={index}
							className='preview-feedback-mark'
							data-region={index + 1}
							data-x={region.x}
							data-y={region.y}
							data-width={region.width}
							data-height={region.height}
							style={markStyle(region)}
						>
							<span>{index + 1}</span>
						</div>
					))}
					{drag && (
						<div className='preview-feedback-mark preview-feedback-mark-drag' style={markStyle(drag)} />
					)}
				</div>
			</div>
			{regions.length > 0 && (
				<ol className='preview-feedback-regions' aria-label='Annotated regions'>
					{regions.map((region, index) => (
						<li key={index} className='preview-feedback-region'>
							<span className='preview-feedback-region-label'>Region {index + 1}</span>
							<textarea
								aria-label={`Region ${index + 1} note`}
								value={region.note}
								maxLength={previewFeedbackMaxNoteLength}
								onChange={(event) => changeNote(index, event.target.value)}
							/>
							<button
								type='button'
								aria-label={`Remove region ${index + 1}`}
								onClick={() => removeRegion(index)}
							>
								Remove
							</button>
						</li>
					))}
				</ol>
			)}
		</section>
	);
};

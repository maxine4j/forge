import {
	previewFeedbackImageLimit,
	previewFeedbackMaxRegions,
	type AgentPreviewCapture,
	type AgentPreviewFeedback,
	type AgentPreviewFeedbackInput,
	type AgentPreviewFeedbackRegion,
} from "@forge/contracts/agents";
import { useCallback, useRef, useState, useSyncExternalStore, type PointerEvent } from "react";

const maxNoteLength = 500;
type Region = Omit<AgentPreviewFeedbackRegion, "note">;
type Point = { x: number; y: number };

export interface PreviewAnnotation {
	capture: AgentPreviewCapture;
	revision: number;
	region: AgentPreviewFeedbackRegion;
}

export type PreviewFeedbackDraft = readonly PreviewAnnotation[];
export type FeedbackMode = "element" | "rectangle";

const drafts = new Map<string, PreviewFeedbackDraft>();
const listeners = new Set<() => void>();

const updateDraft = (chatId: string, draft: PreviewFeedbackDraft) => {
	if (draft.length) drafts.set(chatId, draft);
	else drafts.delete(chatId);
	for (const listener of listeners) listener();
};

const subscribe = (listener: () => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};

export const usePreviewFeedbackDraft = (chatId: string | undefined) => {
	const snapshot = useCallback(() => (chatId ? drafts.get(chatId) : undefined), [chatId]);
	return useSyncExternalStore(subscribe, snapshot);
};

export const addPreviewAnnotation = (chatId: string, annotation: PreviewAnnotation) => {
	const draft = drafts.get(chatId) ?? [];
	if (draft.length < previewFeedbackMaxRegions) updateDraft(chatId, [...draft, annotation]);
};

export const clearPreviewFeedbackDraft = (chatId: string, sent: PreviewFeedbackDraft) => {
	updateDraft(
		chatId,
		(drafts.get(chatId) ?? []).filter((annotation) => !sent.includes(annotation)),
	);
};

const loadImage = (src: string): Promise<HTMLImageElement> =>
	new Promise((resolve, reject) => {
		const image = new Image();
		image.onload = () => resolve(image);
		image.onerror = () => reject(new Error("Could not decode the captured screenshot."));
		image.src = src;
	});

const imageSource = (capture: AgentPreviewCapture) => `data:image/jpeg;base64,${capture.image}`;

const exportAnnotation = async (
	{ capture, region, revision }: PreviewAnnotation,
	encodedLimit: number,
): Promise<AgentPreviewFeedback> => {
	const image = await loadImage(imageSource(capture));
	const canvas = document.createElement("canvas");
	const context = canvas.getContext("2d");
	if (!context) throw new Error("Canvas is unavailable in this browser.");
	for (const scale of [1, 0.75, 0.5]) {
		const width = Math.max(1, Math.round(capture.width * scale));
		const height = Math.max(1, Math.round(capture.height * scale));
		canvas.width = width;
		canvas.height = height;
		const x = Math.floor((region.x * width) / capture.width);
		const y = Math.floor((region.y * height) / capture.height);
		const rect = {
			x,
			y,
			width: Math.ceil(((region.x + region.width) * width) / capture.width) - x,
			height: Math.ceil(((region.y + region.height) * height) / capture.height) - y,
		};
		context.drawImage(image, 0, 0, width, height);
		context.fillStyle = "#e5484d";
		const edge = Math.min(rect.width, rect.height, Math.max(2, Math.round(height / 160)));
		context.fillRect(x, y, rect.width, edge);
		context.fillRect(x, y + rect.height - edge, rect.width, edge);
		context.fillRect(x, y, edge, rect.height);
		context.fillRect(x + rect.width - edge, y, edge, rect.height);
		for (const quality of [0.9, 0.75, 0.55, 0.35, 0.2, 0.1]) {
			const data = canvas.toDataURL("image/jpeg", quality);
			const encoded = data.slice(data.indexOf(",") + 1);
			if (encoded.length <= encodedLimit) {
				return { image: encoded, width, height, revision, regions: [{ ...rect, note: region.note }] };
			}
		}
	}
	throw new Error("The annotated screenshots exceed the size limit.");
};

export const buildPreviewFeedbackPayload = async (draft: PreviewFeedbackDraft): Promise<AgentPreviewFeedbackInput> => {
	const encodedLimit = 4 * Math.floor(previewFeedbackImageLimit / 3 / draft.length);
	const captures = await Promise.all(draft.map((annotation) => exportAnnotation(annotation, encodedLimit)));
	return captures.length === 1 ? captures[0]! : captures;
};

const markStyle = (capture: AgentPreviewCapture, region: Region) => ({
	left: `${(region.x / capture.width) * 100}%`,
	top: `${(region.y / capture.height) * 100}%`,
	width: `${(region.width / capture.width) * 100}%`,
	height: `${(region.height / capture.height) * 100}%`,
});

export const PreviewFeedbackCarousel = ({
	chatId,
	draft,
	disabled,
}: {
	chatId: string;
	draft: PreviewFeedbackDraft;
	disabled: boolean;
}) => (
	<ul className='preview-feedback-carousel' aria-label='Preview annotations' tabIndex={0}>
		{draft.map(({ capture, region }, index) => (
			<li key={index}>
				<div className='preview-feedback-thumbnail' style={{ aspectRatio: capture.width / capture.height }}>
					<img src={imageSource(capture)} alt='Annotated web preview' />
					<div className='preview-feedback-mark' style={markStyle(capture, region)} />
				</div>
				<p>{region.note}</p>
				<button
					type='button'
					disabled={disabled}
					aria-label={`Remove annotation ${index + 1}`}
					onClick={() => clearPreviewFeedbackDraft(chatId, [draft[index]!])}
				>
					×
				</button>
			</li>
		))}
	</ul>
);

const rectangle = (start: Point, end: Point): Region => ({
	x: Math.min(start.x, end.x),
	y: Math.min(start.y, end.y),
	width: Math.abs(end.x - start.x),
	height: Math.abs(end.y - start.y),
});

export const PreviewFeedback = ({
	capture,
	mode,
	onSave,
	onCancel,
}: {
	capture: AgentPreviewCapture;
	mode: FeedbackMode;
	onSave: (region: AgentPreviewFeedbackRegion) => void;
	onCancel: () => void;
}) => {
	const [region, setRegion] = useState<Region>();
	const [drag, setDrag] = useState<Region>();
	const [note, setNote] = useState("");
	const [notice, setNotice] = useState("");
	const imageRef = useRef<HTMLImageElement>(null);
	const start = useRef<Point | undefined>(undefined);

	const toImage = (event: PointerEvent, clamp: boolean): Point | undefined => {
		const bounds = imageRef.current?.getBoundingClientRect();
		if (!bounds?.width || !bounds.height) return;
		const scale = Math.min(bounds.width / capture.width, bounds.height / capture.height);
		const x = (event.clientX - bounds.left - (bounds.width - capture.width * scale) / 2) / scale;
		const y = (event.clientY - bounds.top - (bounds.height - capture.height * scale) / 2) / scale;
		if (!clamp && (x < 0 || y < 0 || x >= capture.width || y >= capture.height)) return;
		return {
			x: Math.round(Math.min(capture.width, Math.max(0, x))),
			y: Math.round(Math.min(capture.height, Math.max(0, y))),
		};
	};

	const pick = (point: Point) => {
		let best: Region | undefined;
		for (const element of capture.elements) {
			const box = {
				...element,
				width: Math.min(element.width, capture.width - element.x),
				height: Math.min(element.height, capture.height - element.y),
			};
			if (point.x < box.x || point.y < box.y || point.x >= box.x + box.width || point.y >= box.y + box.height)
				continue;
			if (!best || box.width * box.height < best.width * best.height) best = box;
		}
		if (best) setRegion(best);
		else setNotice("No supported element here. Try dragging to select.");
	};

	const clearDrag = () => {
		start.current = undefined;
		setDrag(undefined);
	};
	const mark = drag ?? region;
	return (
		<div className='preview-feedback'>
			<div
				className='preview-feedback-frame'
				data-selecting={!region}
				onPointerDown={(event) => {
					if (region || !event.isPrimary || event.button !== 0) return;
					const point = toImage(event, false);
					if (!point) return;
					setNotice("");
					start.current = point;
					event.currentTarget.setPointerCapture(event.pointerId);
				}}
				onPointerMove={(event) => {
					if (
						mode !== "rectangle"
						|| !start.current
						|| !event.currentTarget.hasPointerCapture(event.pointerId)
					)
						return;
					const point = toImage(event, true);
					if (point) setDrag(rectangle(start.current, point));
				}}
				onPointerUp={(event) => {
					if (!start.current || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
					const from = start.current;
					clearDrag();
					const point = toImage(event, mode === "rectangle");
					if (!point) return;
					if (mode === "element") {
						pick(point);
						return;
					}
					const next = rectangle(from, point);
					if (next.width && next.height) setRegion(next);
				}}
				onLostPointerCapture={clearDrag}
			>
				<img ref={imageRef} src={imageSource(capture)} alt='Captured web preview' draggable={false} />
				{mark && (
					<div
						className='preview-feedback-image-plane'
						style={{
							aspectRatio: capture.width / capture.height,
							width: `min(100cqw, ${(100 * capture.width) / capture.height}cqh)`,
						}}
					>
						<div className='preview-feedback-mark' style={markStyle(capture, mark)} />
					</div>
				)}
			</div>
			{notice && (
				<p className='preview-feedback-notice' role='status'>
					{notice}
				</p>
			)}
			{region && (
				<form
					className='preview-feedback-note'
					onSubmit={(event) => {
						event.preventDefault();
						if (note.trim()) onSave({ ...region, note: note.trim() });
					}}
					onKeyDown={(event) => {
						if (event.key === "Escape") {
							event.stopPropagation();
							onCancel();
						}
					}}
				>
					<textarea
						autoFocus
						aria-label='Annotation comment'
						placeholder='Add a comment…'
						rows={2}
						maxLength={maxNoteLength}
						value={note}
						onChange={(event) => setNote(event.target.value)}
					/>
					<div>
						<button type='button' onClick={onCancel}>
							Cancel
						</button>
						<button type='submit' disabled={!note.trim()}>
							Add annotation
						</button>
					</div>
				</form>
			)}
		</div>
	);
};

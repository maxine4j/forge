import { agentPreviewCaptureSchema, type AgentPreview } from "@forge/contracts/agents";
import { useEffect, useRef, useState, type ReactNode } from "react";

import {
	PreviewFeedback,
	clearPreviewFeedbackDraft,
	readPreviewFeedbackDraft,
	writePreviewFeedbackDraft,
} from "./preview-feedback.tsx";

const minWidth = 25;
const maxWidth = 75;
const dividerWidth = 8;
const clamp = (width: number) => Math.max(minWidth, Math.min(maxWidth, width));
const statusText = {
	requested: "Loading web preview…",
	streaming: "",
	unavailable: "Web preview is unavailable.",
	failed: "Could not render the web preview.",
};
const streamErrorText = "Could not load the web preview stream.";

const PreviewFrame = ({ src, status }: { src: string; status: AgentPreview["status"] }) => {
	const [failed, setFailed] = useState(false);
	const message =
		status === "failed" || status === "unavailable"
			? statusText[status]
			: failed
				? streamErrorText
				: statusText[status];
	return (
		<>
			<img src={src} alt='Live web preview' draggable={false} onError={() => setFailed(true)} />
			{message && <p role='status'>{message}</p>}
		</>
	);
};

const framePath = (chatId: string, revision: number) =>
	`/api/agents/${encodeURIComponent(chatId)}/preview/${revision}/frames`;
const capturePath = (chatId: string, revision: number) =>
	`/api/agents/${encodeURIComponent(chatId)}/preview/${revision}/capture`;
const captureErrorText = "Could not capture the web preview screenshot. Try again.";

export const ChatPreview = ({
	chatId,
	preview,
	children,
}: {
	chatId: string;
	preview?: AgentPreview;
	children: ReactNode;
}) => {
	const [width, setWidth] = useState(50);
	const [dragging, setDragging] = useState(false);
	const [draftKey, setDraftKey] = useState(0);
	const [captureError, setCaptureError] = useState<{ chatId: string; message: string }>();
	const [capturing, setCapturing] = useState(false);
	const captureRequest = useRef<AbortController | undefined>(undefined);
	// Each chat keeps its own in-memory draft, so switching chats restores it.
	const draft = readPreviewFeedbackDraft(chatId);
	useEffect(() => () => captureRequest.current?.abort(), [chatId]);
	const captureScreenshot = async () => {
		if (!preview || captureRequest.current) return;
		const controller = new AbortController();
		captureRequest.current = controller;
		setCapturing(true);
		setCaptureError(undefined);
		try {
			const response = await fetch(capturePath(chatId, preview.revision), {
				credentials: "same-origin",
				headers: { accept: "application/json" },
				signal: controller.signal,
			});
			if (!response.ok) throw new Error("capture failed");
			const capture = agentPreviewCaptureSchema.parse(await response.json());
			writePreviewFeedbackDraft(chatId, { capture, revision: preview.revision, regions: [] });
			setDraftKey((current) => current + 1);
		} catch (failure) {
			if (failure instanceof Error && failure.name === "AbortError") return;
			setCaptureError({ chatId, message: captureErrorText });
		} finally {
			if (captureRequest.current === controller) captureRequest.current = undefined;
			setCapturing(false);
		}
	};
	return (
		<div
			className='chat-preview-layout'
			data-preview={Boolean(preview)}
			style={{
				gridTemplateColumns: preview
					? `minmax(0, ${width}fr) ${dividerWidth}px minmax(0, ${100 - width}fr)`
					: "minmax(0, 1fr)",
			}}
		>
			{children}
			{preview && (
				<>
					<div
						className='chat-preview-divider'
						role='separator'
						tabIndex={0}
						aria-label='Chat width'
						aria-orientation='vertical'
						aria-valuemin={minWidth}
						aria-valuemax={maxWidth}
						aria-valuenow={width}
						aria-valuetext={`${width}%`}
						onKeyDown={(event) => {
							if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
							event.preventDefault();
							setWidth((current) => clamp(current + (event.key === "ArrowLeft" ? -5 : 5)));
						}}
						onPointerDown={(event) => {
							if (!event.isPrimary || event.button !== 0) return;
							event.currentTarget.setPointerCapture(event.pointerId);
							setDragging(true);
						}}
						onPointerMove={(event) => {
							const divider = event.currentTarget;
							if (!divider.hasPointerCapture(event.pointerId)) return;
							const bounds = divider.parentElement!.getBoundingClientRect();
							const position = event.clientX - bounds.left - dividerWidth / 2;
							setWidth(clamp(Math.round((position / (bounds.width - dividerWidth)) * 100)));
						}}
						onLostPointerCapture={() => setDragging(false)}
					/>
					<div className='chat-preview-pane'>
						<PreviewFrame
							key={framePath(chatId, preview.revision)}
							src={framePath(chatId, preview.revision)}
							status={preview.status}
						/>
						{preview.status === "streaming" && (
							<button
								className='chat-preview-capture'
								type='button'
								disabled={capturing}
								onClick={() => void captureScreenshot()}
							>
								Capture screenshot
							</button>
						)}
						{captureError?.chatId === chatId && (
							<p className='chat-preview-capture-error' role='alert'>
								{captureError.message}
							</p>
						)}
						{draft && (
							<PreviewFeedback
								key={draftKey}
								chatId={chatId}
								draft={draft}
								onDiscard={() => {
									clearPreviewFeedbackDraft(chatId);
									setDraftKey((current) => current + 1);
								}}
							/>
						)}
					</div>
					{dragging && <div className='chat-preview-drag-overlay' />}
				</>
			)}
		</div>
	);
};

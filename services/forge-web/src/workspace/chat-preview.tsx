import {
	agentPreviewCaptureSchema,
	previewFeedbackMaxRegions,
	type AgentPreview,
	type AgentPreviewCapture,
} from "@forge/contracts/agents";
import { useEffect, useId, useRef, useState, type MouseEvent, type ReactNode } from "react";

import {
	PreviewFeedback,
	addPreviewAnnotation,
	usePreviewFeedbackDraft,
	type FeedbackMode,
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

const PreviewFrame = ({
	path,
	status,
	selecting,
}: {
	path: string;
	status: AgentPreview["status"];
	selecting: boolean;
}) => {
	const [failed, setFailed] = useState(false);
	const [clickFailed, setClickFailed] = useState(false);
	const clicking = useRef(false);
	const message =
		status === "failed" || status === "unavailable"
			? statusText[status]
			: failed
				? streamErrorText
				: statusText[status];
	const interactive = status === "streaming" && !failed && !selecting;
	const forwardClick = async (event: MouseEvent<HTMLImageElement>) => {
		if (!interactive || clicking.current) return;
		const image = event.currentTarget;
		if (!image.naturalWidth || !image.naturalHeight) return;
		// Fit the coordinates to the displayed image inside its letterboxed element.
		const bounds = image.getBoundingClientRect();
		const scale = Math.min(bounds.width / image.naturalWidth, bounds.height / image.naturalHeight);
		const width = image.naturalWidth * scale;
		const height = image.naturalHeight * scale;
		const x = (event.clientX - bounds.left - (bounds.width - width) / 2) / width;
		const y = (event.clientY - bounds.top - (bounds.height - height) / 2) / height;
		if (!(x >= 0 && x < 1 && y >= 0 && y < 1)) return;
		clicking.current = true;
		setClickFailed(false);
		try {
			const response = await fetch(`${path}/click`, {
				method: "POST",
				credentials: "same-origin",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ x, y }),
			});
			setClickFailed(!response.ok);
		} catch {
			setClickFailed(true);
		} finally {
			clicking.current = false;
		}
	};
	return (
		<>
			<img
				src={`${path}/frames`}
				alt='Live web preview'
				draggable={false}
				data-interactive={interactive}
				onError={() => setFailed(true)}
				onClick={(event) => void forwardClick(event)}
			/>
			{message && <p role='status'>{message}</p>}
			{clickFailed && interactive && (
				<p className='chat-preview-click-error' role='alert'>
					Could not interact with the web preview. Try again.
				</p>
			)}
		</>
	);
};

const previewPath = (chatId: string, revision: number) =>
	`/api/agents/${encodeURIComponent(chatId)}/preview/${revision}`;
const captureErrorText = "Could not capture the web preview screenshot. Try again.";

export const ChatPreview = ({
	chatId,
	preview,
	heading,
	children,
}: {
	chatId: string;
	preview?: AgentPreview;
	heading: ReactNode;
	children: ReactNode;
}) => {
	const [width, setWidth] = useState(50);
	const [dragging, setDragging] = useState(false);
	const [tab, setTab] = useState<"chat" | "preview">("chat");
	const tabsId = useId();
	const [selection, setSelection] = useState<{
		capture: AgentPreviewCapture;
		revision: number;
		mode: FeedbackMode;
	}>();
	const [captureError, setCaptureError] = useState("");
	const [capturing, setCapturing] = useState<FeedbackMode>();
	const captureRequest = useRef<AbortController | undefined>(undefined);
	const count = usePreviewFeedbackDraft(chatId)?.length ?? 0;
	const path = preview ? previewPath(chatId, preview.revision) : undefined;
	useEffect(() => () => captureRequest.current?.abort(), [chatId]);
	const captureScreenshot = async (mode: FeedbackMode) => {
		if (!preview || !path || captureRequest.current) return;
		const controller = new AbortController();
		captureRequest.current = controller;
		setCapturing(mode);
		setCaptureError("");
		try {
			const response = await fetch(`${path}/capture`, {
				credentials: "same-origin",
				headers: { accept: "application/json" },
				signal: controller.signal,
			});
			if (!response.ok) throw new Error("capture failed");
			const capture = agentPreviewCaptureSchema.parse(await response.json());
			if (controller.signal.aborted) return;
			if (mode === "element" && capture.elements.length === 0) {
				setCaptureError("Element selection is unavailable. Try dragging to select.");
				return;
			}
			setSelection({ capture, revision: preview.revision, mode });
		} catch (failure) {
			if (failure instanceof Error && failure.name === "AbortError") return;
			setCaptureError(captureErrorText);
		} finally {
			if (captureRequest.current === controller) captureRequest.current = undefined;
			setCapturing(undefined);
		}
	};
	return (
		<>
			{heading}
			{preview && (
				<div className='chat-preview-tabs' role='tablist' aria-label='Chat view'>
					{(["chat", "preview"] as const).map((name) => (
						<button
							key={name}
							type='button'
							role='tab'
							id={`${tabsId}-${name}-tab`}
							aria-controls={`${tabsId}-${name}`}
							aria-selected={tab === name}
							tabIndex={tab === name ? 0 : -1}
							onClick={() => setTab(name)}
							onKeyDown={(event) => {
								if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
								event.preventDefault();
								const next =
									event.key === "Home"
										? "chat"
										: event.key === "End"
											? "preview"
											: name === "chat"
												? "preview"
												: "chat";
								setTab(next);
								document.getElementById(`${tabsId}-${next}-tab`)?.focus();
							}}
						>
							{name === "chat" ? "Chat log" : "Web preview"}
						</button>
					))}
				</div>
			)}
			<div
				className='chat-preview-layout'
				data-preview={Boolean(preview)}
				data-tab={tab}
				style={
					{
						"--chat-preview-columns": `minmax(0, ${width}fr) ${dividerWidth}px minmax(0, ${100 - width}fr)`,
					} as React.CSSProperties
				}
			>
				<div
					className='chat-preview-conversation'
					id={`${tabsId}-chat`}
					role={preview ? "tabpanel" : undefined}
					aria-labelledby={preview ? `${tabsId}-chat-tab` : undefined}
				>
					{children}
				</div>
				{preview && path && (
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
						<div
							className='chat-preview-pane'
							id={`${tabsId}-preview`}
							role='tabpanel'
							aria-labelledby={`${tabsId}-preview-tab`}
						>
							<div
								className='chat-preview-stage'
								onKeyDown={(event) => {
									if (event.key === "Escape") setSelection(undefined);
								}}
							>
								<PreviewFrame
									key={path}
									path={path}
									status={preview.status}
									selecting={Boolean(selection || capturing || dragging)}
								/>
								{captureError && (
									<p className='chat-preview-capture-error' role='alert'>
										{captureError}
									</p>
								)}
								{selection && (
									<PreviewFeedback
										capture={selection.capture}
										mode={selection.mode}
										onSave={(region) => {
											addPreviewAnnotation(chatId, {
												capture: selection.capture,
												revision: selection.revision,
												region,
											});
											setSelection(undefined);
										}}
										onCancel={() => setSelection(undefined)}
									/>
								)}
							</div>
							{(preview.status === "streaming" || selection || capturing) && (
								<div className='preview-feedback-toolbar' aria-label='Annotation tools' role='group'>
									{(
										[
											["rectangle", "Drag to select"],
											["element", "Select element"],
										] as const
									).map(([mode, label]) => (
										<button
											key={mode}
											type='button'
											aria-pressed={(selection?.mode ?? capturing) === mode}
											disabled={Boolean(
												capturing || selection || count >= previewFeedbackMaxRegions,
											)}
											onClick={() => void captureScreenshot(mode)}
										>
											{label}
										</button>
									))}
									{selection && (
										<button type='button' onClick={() => setSelection(undefined)}>
											Exit selection
										</button>
									)}
									<span
										className='preview-feedback-count'
										role='status'
										aria-label={`${count} of ${previewFeedbackMaxRegions} annotations added`}
									>
										{count}/{previewFeedbackMaxRegions}
									</span>
								</div>
							)}
						</div>
						{dragging && <div className='chat-preview-drag-overlay' />}
					</>
				)}
			</div>
		</>
	);
};

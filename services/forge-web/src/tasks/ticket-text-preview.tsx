import { useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { PlanMarkdown } from "../agents/agent-activity.tsx";

const visibleLineLimit = 4;

function getTextLines(content: HTMLElement) {
	const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
	const range = document.createRange();
	const fragments: DOMRect[] = [];
	while (walker.nextNode()) {
		const node = walker.currentNode;
		for (const match of node.textContent!.matchAll(/[^\n]+/g)) {
			const text = match[0];
			if (!text.trim()) continue;
			range.setStart(node, match.index + text.length - text.trimStart().length);
			range.setEnd(node, match.index + text.trimEnd().length);
			for (const rect of range.getClientRects()) {
				if (rect.width > 0 && rect.height > 0) fragments.push(rect);
			}
		}
	}
	fragments.sort((a, b) => a.top - b.top);

	// Inline fragments on the same line share a vertical band, even at different font sizes.
	const lines: { overlapBottom: number; bottom: number }[] = [];
	for (const rect of fragments) {
		const line = lines.at(-1);
		if (line && rect.top < line.overlapBottom) {
			line.overlapBottom = Math.min(line.overlapBottom, rect.bottom);
			line.bottom = Math.max(line.bottom, rect.bottom);
		} else {
			lines.push({ overlapBottom: rect.bottom, bottom: rect.bottom });
		}
	}
	return lines;
}

export const TicketTextPreview = ({
	text,
	children,
}: {
	text: string;
	children?: (content: ReactNode) => ReactNode;
}) => {
	const [expandedSource, setExpandedSource] = useState<string>();
	const [clipHeight, setClipHeight] = useState<number>();
	const contentRef = useRef<HTMLDivElement>(null);
	const previewId = useId();
	const expanded = expandedSource === text;

	useLayoutEffect(() => {
		const content = contentRef.current!;
		const measure = () => {
			const lines = getTextLines(content);
			const bottom = lines.length > visibleLineLimit ? lines[visibleLineLimit - 1]!.bottom : undefined;
			setClipHeight(bottom === undefined ? undefined : bottom - content.getBoundingClientRect().top);
			for (const element of content.querySelectorAll<HTMLElement>("a[href], pre")) {
				element.inert =
					!expanded
					&& bottom !== undefined
					&& !Array.from(element.getClientRects()).some(
						(rect) => rect.width > 0 && rect.height > 0 && rect.top < bottom,
					);
			}
		};
		measure();
		const resize = new ResizeObserver(measure);
		resize.observe(content);
		// Markdown loads lazily and may replace the fallback without changing the content box size.
		const mutation = new MutationObserver(measure);
		mutation.observe(content, { childList: true, characterData: true, subtree: true });
		document.fonts.addEventListener("loadingdone", measure);
		return () => {
			resize.disconnect();
			mutation.disconnect();
			document.fonts.removeEventListener("loadingdone", measure);
		};
	}, [text, expanded]);

	const content = (
		<div id={previewId} className='ticket-text-preview' style={expanded ? undefined : { maxHeight: clipHeight }}>
			<div ref={contentRef}>
				<PlanMarkdown text={text} />
			</div>
		</div>
	);
	return (
		<>
			{children ? children(content) : content}
			{clipHeight !== undefined && (
				<div className='ticket-text-disclosure'>
					<button
						type='button'
						aria-controls={previewId}
						aria-expanded={expanded}
						onClick={() => setExpandedSource(expanded ? undefined : text)}
					>
						{expanded ? "Show less" : "Show more"}
					</button>
				</div>
			)}
		</>
	);
};

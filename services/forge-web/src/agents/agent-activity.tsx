import { readFinalJson, type AgentItem, type FinalJsonObject } from "@forge/contracts/agents";
import { gfmTableFromMarkdown } from "mdast-util-gfm-table";
import { gfmTable } from "micromark-extension-gfm-table";
import { lazy, Suspense, useState, type ReactNode } from "react";
import type { Components, ExtraProps } from "react-markdown";

import { TicketLink } from "../navigation/ticket-link.tsx";

const Markdown = lazy(() => import("react-markdown"));

type Element = NonNullable<ExtraProps["node"]>;

function remarkTables(this: { data(): object }) {
	const data = this.data() as {
		micromarkExtensions?: ReturnType<typeof gfmTable>[];
		fromMarkdownExtensions?: ReturnType<typeof gfmTableFromMarkdown>[];
	};
	(data.micromarkExtensions ??= []).push(gfmTable());
	(data.fromMarkdownExtensions ??= []).push(gfmTableFromMarkdown());
}

const linkTicketReferences =
	() => (tree: { children: readonly (Element["children"][number] | { type: "doctype" })[] }) => {
		const visit = (element: Element) => {
			if (["a", "code", "pre"].includes(element.tagName)) return;
			element.children = element.children.flatMap((child): Element["children"] => {
				if (child.type === "element") visit(child);
				if (child.type !== "text") return [child];
				const parts = child.value.split(/(?<![\p{L}\p{M}\p{N}_])(TASK-[1-9]\d{0,14})(?![\p{L}\p{M}\p{N}_])/u);
				if (parts.length === 1) return [child];
				return parts.flatMap((value, index): Element["children"] => {
					if (!value) return [];
					if (index % 2 === 0) return [{ type: "text", value }];
					return [
						{
							type: "element",
							tagName: "a",
							properties: { dataForgeTicket: value },
							children: [{ type: "text", value }],
						},
					];
				});
			});
		};
		for (const child of tree.children) {
			if (child.type === "element") visit(child);
		}
	};

const ticketComponents: Components = {
	a: ({ node, children, ...props }) => {
		const id = node?.properties["dataForgeTicket"];
		return typeof id === "string" ? <TicketLink id={id}>{children}</TicketLink> : <a {...props}>{children}</a>;
	},
};

const tableComponents: Components = {
	table: ({ node: _node, ...props }) => (
		<div className='agent-markdown-table' role='region' aria-label='Markdown table' tabIndex={0}>
			<table {...props} />
		</div>
	),
};

export const PlanMarkdown = ({
	text,
	linkTickets = false,
	tables = false,
}: {
	text: string;
	linkTickets?: boolean;
	tables?: boolean;
}) => (
	<Suspense fallback={<div>{text}</div>}>
		<Markdown
			skipHtml
			disallowedElements={["img"]}
			remarkPlugins={tables ? [remarkTables] : undefined}
			rehypePlugins={linkTickets ? [linkTicketReferences] : undefined}
			components={{ ...(linkTickets && ticketComponents), ...(tables && tableComponents) }}
		>
			{text}
		</Markdown>
	</Suspense>
);

const isTrailingTrivia = (character: string): boolean => character === "`" || /\s/.test(character);

// End of the meaningful text: trailing whitespace and fence markers are not content.
const contentEnd = (text: string): number => {
	let end = text.length;
	while (end > 0 && isTrailingTrivia(text[end - 1]!)) end -= 1;
	return end;
};

// Finds the brace matching the closing brace that ends the text at `end`, so that
// free text above the object cannot hide it.
const matchingOpenBrace = (text: string, end: number, trackStrings: boolean): number | undefined => {
	if (end <= 0 || text[end - 1] !== "}") return undefined;
	const opens: number[] = [];
	let depth = 0;
	let quoted = false;
	let escaped = false;
	for (let index = 0; index < end; index += 1) {
		const character = text[index]!;
		if (trackStrings && quoted) {
			if (escaped) escaped = false;
			else if (character === "\\") escaped = true;
			else if (character === '"') quoted = false;
			continue;
		}
		if (trackStrings && character === '"') {
			quoted = true;
			continue;
		}
		if (character === "{") {
			opens[depth] = index;
			depth += 1;
		} else if (character === "}" && depth > 0) {
			depth -= 1;
			if (index === end - 1) return opens[depth];
		}
	}
	return undefined;
};

// Text before the object stays visible as Markdown, without a fence opener line.
const leadingProse = (text: string, start: number): string | undefined => {
	const lines = text.slice(0, start).replace(/\s+$/, "").split("\n");
	if (/^\s*```[^\n]*$/.test(lines.at(-1) ?? "")) lines.pop();
	const prose = lines.join("\n").trim();
	return prose.length > 0 ? prose : undefined;
};

export function parseJsonObject(text: string): FinalJsonObject | undefined {
	const json = readFinalJson(text);
	if (json) return json === "non-object" ? undefined : json;

	// Chat also displays trailing objects outside the managed report formats.
	const end = contentEnd(text);
	if (end === 0) return undefined;
	for (const trackStrings of [true, false]) {
		const start = matchingOpenBrace(text, end, trackStrings);
		if (start === undefined) continue;
		const payload = text.slice(start, end);
		const parsed = readFinalJson(payload);
		if (parsed && parsed !== "non-object" && parsed.payload === payload) {
			const prose = leadingProse(text, start);
			return { ...parsed, ...(prose && { prose }) };
		}
	}
	return undefined;
}

const JsonRow = ({ name, value }: { name: string; value: unknown }) => {
	const [open, setOpen] = useState(false);
	const container = value !== null && typeof value === "object";
	const entries = container ? Object.entries(value) : [];
	return (
		<div className='agent-json-row'>
			{container ? (
				<button type='button' aria-expanded={open} onClick={() => setOpen(!open)}>
					{open ? "▾" : "▸"} {name}: {Array.isArray(value) ? `[${entries.length}]` : `{${entries.length}}`}
				</button>
			) : (
				<div>
					<span className='agent-json-key'>{name}</span>:{" "}
					<span className={`agent-json-${value === null ? "null" : typeof value}`}>
						{JSON.stringify(value)}
					</span>
				</div>
			)}
			{container && open && (
				<div className='agent-json-children'>
					{entries.map(([key, child]) => (
						<JsonRow key={key} name={key} value={child} />
					))}
				</div>
			)}
		</div>
	);
};

const JsonTree = ({ value, payload }: { value: Record<string, unknown>; payload: string }) => {
	const [status, setStatus] = useState("");
	return (
		<div className='agent-json'>
			<div className='agent-json-header'>
				<button
					type='button'
					onClick={async () => {
						try {
							await navigator.clipboard.writeText(payload);
							setStatus("Copied JSON");
						} catch {
							setStatus("Could not copy JSON");
						}
					}}
				>
					Copy JSON
				</button>
			</div>
			<div role='status'>{status}</div>
			{Object.entries(value).map(([key, child]) => (
				<JsonRow key={key} name={key} value={child} />
			))}
			{Object.keys(value).length === 0 && <span>{"{}"}</span>}
		</div>
	);
};

const ToolGroup = ({ items }: { items: AgentItem[] }) => {
	const running = items.some((item) => item.status === "running");
	const failed = items.some((item) => item.status === "failed");
	const status = running
		? "running"
		: failed
			? "failed"
			: items.every((item) => item.status === "completed")
				? "completed"
				: undefined;
	return (
		<details className='agent-tool-group'>
			<summary>
				<span className='agent-tool-indicator' data-status={status} aria-hidden='true'>
					{running ? "◌" : failed ? "!" : status === "completed" ? "✓" : "·"}
				</span>
				<span className={running ? "agent-working-highlight" : undefined}>
					{running ? "Working" : failed ? "Tool calls failed" : "Explored"} · {items.length} tool{" "}
					{items.length === 1 ? "call" : "calls"}
				</span>
				<span className='agent-tool-chevron' aria-hidden='true'>
					›
				</span>
			</summary>
			<div className='agent-tool-list'>
				{items.map((item) => (
					<details key={item.id} className='agent-activity' data-status={item.status}>
						<summary>
							<span className={item.status === "running" ? "agent-working-highlight" : undefined}>
								{item.title ?? item.text.split("\n").at(0) ?? "Tool activity"}
							</span>
							<small>
								{item.status === "running"
									? "Running"
									: item.status === "failed"
										? "Failed"
										: item.status === "interrupted"
											? "Interrupted"
											: item.status === "completed"
												? "Completed"
												: "Tool activity"}
							</small>
						</summary>
						<pre>{item.text}</pre>
					</details>
				))}
			</div>
		</details>
	);
};

export const AgentActivity = ({
	items,
	planAction,
	planText,
	planMarkdown,
}: {
	items: AgentItem[];
	planAction?: ReactNode;
	planText?: string;
	planMarkdown?: string;
}) => {
	const latestPlan = items.findLast((item) => item.kind === "plan" && item.text.trim() === planText?.trim());
	const groups: AgentItem[][] = [];
	for (const item of items) {
		const last = groups.at(-1);
		if (item.role === "activity" && last?.at(0)?.role === "activity") last.push(item);
		else groups.push([item]);
	}
	return groups.map((group) => {
		const item = group.at(0)!;
		const json =
			item.role === "assistant" && item.kind !== "plan" && item.finalAnswer
				? parseJsonObject(item.text)
				: undefined;
		return item.role === "activity" ? (
			<ToolGroup key={item.id} items={group} />
		) : (
			<article
				key={item.id}
				className={`agent-message agent-message-${item.role}`}
				aria-label={item.role === "user" ? "You" : "Codex"}
			>
				{item.role === "user" ? (
					<div>{item.text}</div>
				) : item.kind === "plan" ? (
					<PlanMarkdown
						text={item === latestPlan ? (planMarkdown ?? item.text) : item.text}
						linkTickets
						tables
					/>
				) : json ? (
					<>
						{json.prose && (
							<div className='agent-markdown'>
								<PlanMarkdown text={json.prose} linkTickets tables />
							</div>
						)}
						<JsonTree value={json.value} payload={json.payload} />
					</>
				) : (
					<div className='agent-markdown'>
						<PlanMarkdown text={item.text} linkTickets tables />
					</div>
				)}
				{item === latestPlan && planAction}
			</article>
		);
	});
};

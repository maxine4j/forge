import type { AgentView } from "@forge/contracts/agents";
import { Fragment, useEffect, useId, useState } from "react";

import { formatTokens } from "../cost/cost-metrics.tsx";

const cachedShare = new Intl.NumberFormat("en-AU", {
	style: "percent",
	minimumFractionDigits: 1,
	maximumFractionDigits: 1,
});

/** Elapsed milliseconds as `d h m s`; leading zero units are omitted and seconds keep two decimals. */
export const formatDuration = (ms: number | undefined): string => {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "Unavailable";
	const seconds = ms / 1000;
	if (seconds < 1) return `${seconds.toFixed(2)} s`;
	const total = Math.floor(ms);
	const days = Math.floor(total / 86_400_000);
	const hours = Math.floor((total % 86_400_000) / 3_600_000);
	const minutes = Math.floor((total % 3_600_000) / 60_000);
	const parts = [
		days ? `${days}d` : "",
		days || hours ? `${hours}h` : "",
		days || hours || minutes ? `${minutes}m` : "",
		`${((total % 60_000) / 1000).toFixed(2)}s`,
	].filter(Boolean);
	return parts.join(" ");
};
const rate = (tokens: number, ms: number | undefined) =>
	ms && ms > 0 ? `${((tokens * 1000) / ms).toFixed(1)} tokens/s` : "Unavailable";
const inputTokens = (value: number | undefined, cached: number | undefined) =>
	value === undefined
		? "Unavailable"
		: `${formatTokens(value)}${value > 0 && cached !== undefined ? ` (${cachedShare.format(cached / value)} cached)` : ""}`;

interface Row {
	label: string;
	value: string;
	section?: true;
}

export const AgentPerformanceStat = ({ view, agentName }: { view: AgentView; agentName?: string }) => {
	const id = useId();
	const [open, setOpen] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const p = view.performance?.turnId === view.thread.turnId ? view.performance : undefined;
	const measured = p && p.requestCount > 0 && p.requestDurationMs > 0;
	const prefilling =
		["running", "waiting"].includes(view.thread.status) && !p?.requestCount && view.thread.turnStartedAt !== undefined;
	// A prefilling turn has no measured request yet, so the elapsed turn clock stands in for request time.
	const [elapsed, setElapsed] = useState(() => Date.now());
	useEffect(() => {
		if (!prefilling) return;
		setElapsed(Date.now());
		const timer = setInterval(() => setElapsed(Date.now()), 100);
		return () => clearInterval(timer);
	}, [prefilling, view.thread.turnStartedAt]);
	const requestTime = measured
		? formatDuration(p.requestDurationMs)
		: prefilling
			? formatDuration(Math.max(0, elapsed - view.thread.turnStartedAt!))
			: "Unavailable";
	const rows: Row[] = [
		...(agentName ? [{ label: "Agent:", value: agentName }] : []),
		{ label: "Provider:", value: view.thread.providerName ?? "Unavailable" },
		{ label: "Model:", value: view.thread.model ?? "Unavailable" },
		...(view.thread.reasoningEffort ? [{ label: "Thinking:", value: view.thread.reasoningEffort }] : []),
		...(view.contextWindow ? [{ label: "Context:", value: `${formatTokens(view.contextWindow.used)} tokens` }] : []),
		{ label: "Input:", value: inputTokens(p?.inputTokens, p?.cachedInputTokens), section: true },
		{ label: "Output:", value: p ? formatTokens(p.outputTokens) : "Unavailable" },
		{ label: "Model-request time:", value: requestTime },
		{ label: "Time to first token:", value: formatDuration(p?.firstTokenLatencyMs) },
		{ label: "Generation speed:", value: rate(p?.outputTokens ?? 0, p?.generationDurationMs) },
		{ label: "Effective rate:", value: measured ? rate(p.outputTokens, p.requestDurationMs) : "Unavailable" },
	];
	const label = measured
		? rate(p.outputTokens, p.requestDurationMs)
		: ["running", "waiting"].includes(view.thread.status) && !p?.requestCount
			? "Prefilling..."
			: "Unavailable";
	return (
		<div
			className={`agent-performance${open ? " agent-performance-open" : ""}${dismissed ? " agent-performance-dismissed" : ""}`}
			onMouseEnter={() => setDismissed(false)}
		>
			<button
				type='button'
				aria-label={`Inference speed: ${label}`}
				aria-describedby={id}
				onFocus={() => setDismissed(false)}
				onClick={() => {
					setDismissed(open);
					setOpen(!open);
				}}
				onBlur={() => {
					setOpen(false);
					setDismissed(false);
				}}
				onKeyDown={(event) => {
					if (event.key === "Escape") {
						event.preventDefault();
						event.stopPropagation();
						setOpen(false);
						setDismissed(true);
					}
				}}
			>
				{label}
			</button>
			<dl id={id} role='tooltip' className='agent-performance-tooltip'>
				{rows.map((row) => (
					<Fragment key={row.label}>
						<dt className={row.section ? "agent-performance-section" : undefined}>{row.label}</dt>
						<dd>{row.value}</dd>
					</Fragment>
				))}
			</dl>
		</div>
	);
};

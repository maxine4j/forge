import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";

import { SectionHeader } from "../section-header.tsx";
import { presentForgeLog } from "./forge-log-presenter.ts";

import "./forge-logs.css";

interface LogEntry {
	id: number;
	source: "stdout" | "stderr";
	line: string;
}

const connectionLabels = {
	connecting: "Connecting to Forge logs…",
	live: "Live",
	reconnecting: "Reconnecting to Forge logs…",
	paused: "Paused",
};

const LogRow = memo(function LogRow({ entry }: { entry: LogEntry }) {
	const log = presentForgeLog(entry.line);
	return (
		<details className={"forge-log-row forge-log-" + log.level}>
			<summary>
				<span className='forge-log-label'>{log.level}</span>
				<span className='forge-log-label'>{entry.source}</span>
				{log.time && <time>{log.time}</time>}
				{log.status && <span className='forge-log-label'>{log.status}</span>}
				{log.request && <span>{log.request}</span>}
				<span>{log.message}</span>
			</summary>
			<div className='forge-log-details'>
				<pre>{log.context}</pre>
				{log.diagnostics && <pre aria-label='Diagnostics'>{log.diagnostics}</pre>}
			</div>
		</details>
	);
});

export function ForgeLogsSettings() {
	const [entries, setEntries] = useState<LogEntry[]>([]);
	const [live, setLive] = useState(true);
	const [connection, setConnection] = useState<keyof typeof connectionLabels>("connecting");
	const [copyFeedback, setCopyFeedback] = useState("");
	const sequence = useRef(0);
	const scroll = useRef<HTMLDivElement>(null);
	const follow = useRef(true);
	const stream = useRef<EventSource | null>(null);

	useEffect(() => {
		const close = () => {
			stream.current?.close();
			stream.current = null;
		};
		const sync = () => {
			if (!live || document.hidden) {
				close();
				setConnection("paused");
				return;
			}
			if (stream.current) return;
			const source = new EventSource("/api/settings/logs/events");
			stream.current = source;
			setConnection("connecting");
			source.onopen = () => {
				if (stream.current === source) setConnection("live");
			};
			source.onerror = () => {
				if (stream.current === source) setConnection("reconnecting");
			};
			source.addEventListener("log", (event: MessageEvent<string>) => {
				if (stream.current !== source || document.hidden) return;
				try {
					const record = JSON.parse(event.data) as Partial<LogEntry> | null;
					if (
						!record
						|| (record.source !== "stdout" && record.source !== "stderr")
						|| typeof record.line !== "string"
					)
						return;
					const entry = { id: sequence.current++, source: record.source, line: record.line };
					setEntries((previous) => [...previous.slice(-999), entry]);
				} catch {
					// Ignore malformed event payloads and keep the connection.
				}
			});
		};
		sync();
		document.addEventListener("visibilitychange", sync);
		return () => {
			document.removeEventListener("visibilitychange", sync);
			close();
		};
	}, [live]);

	useLayoutEffect(() => {
		const list = scroll.current;
		if (list && follow.current) list.scrollTop = list.scrollHeight;
	}, [entries]);

	const copy = async () => {
		try {
			await navigator.clipboard.writeText(entries.map(({ line }) => line).join("\n"));
			setCopyFeedback("Logs copied");
		} catch {
			setCopyFeedback("Could not copy logs");
		}
	};

	return (
		<section className='forge-logs-settings' aria-label='Forge logs'>
			<SectionHeader
				title='Forge logs'
				actions={
					<>
						<button
							type='button'
							className='quiet'
							onClick={() => {
								if (live) {
									stream.current?.close();
									stream.current = null;
								}
								setLive(!live);
							}}
						>
							{live ? "Pause" : "Resume"}
						</button>
						<button type='button' className='quiet' disabled={!entries.length} onClick={() => void copy()}>
							Copy logs
						</button>
					</>
				}
			/>
			<div className='forge-log-status'>
				<span role='status'>{connectionLabels[connection]}</span>
				<span role='status'>{copyFeedback}</span>
			</div>
			<div
				className='forge-log-list'
				role='region'
				aria-label='Log entries'
				tabIndex={0}
				ref={scroll}
				onScroll={({ currentTarget }) => {
					follow.current =
						currentTarget.scrollHeight - currentTarget.clientHeight - currentTarget.scrollTop <= 2;
				}}
			>
				{entries.length === 0 && <p className='forge-log-empty'>No logs received yet.</p>}
				{entries.map((entry) => (
					<LogRow key={entry.id} entry={entry} />
				))}
			</div>
		</section>
	);
}

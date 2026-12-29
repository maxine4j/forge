import { ticketChatThreadsSchema, type TicketChatThread } from "@forge/contracts/tickets";
import { useEffect, useState } from "react";

import { subscribeLiveUpdates } from "../api/live-updates.ts";
import { ResourcePoller } from "../api/resource-poller.ts";
import type { IWorkspaceApi } from "../api/workspace-api.ts";

const phases = { planning: "Planner", implementation: "Implementer", "code-review": "Reviewer" } as const;
type Subtask = NonNullable<TicketChatThread["subtask"]>;
const statuses = {
	creating: { label: "Starting", tone: "running" },
	running: { label: "In progress", tone: "running" },
	completed: { label: "Completed", tone: "completed", icon: "m4 8 3 3 5-6" },
	failed: { label: "Failed", tone: "failed", icon: "m5 5 6 6m0-6-6 6" },
	waiting: { label: "Waiting for input", tone: "attention", icon: "M8 4v5m0 3h.01" },
	uncertain: { label: "Needs attention", tone: "attention", icon: "M8 4v5m0 3h.01" },
	interrupted: { label: "Interrupted", tone: "attention", icon: "M6 5v6m4-6v6" },
	idle: { label: "Idle", tone: "neutral", icon: "M6 8h4" },
	unknown: { label: "Status unavailable", tone: "neutral", icon: "M6 8h4" },
} as const;
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function useTicketChatThreads(api: IWorkspaceApi, ticketId: string, open: boolean) {
	const [threads, setThreads] = useState<TicketChatThread[]>();
	const [unavailable, setUnavailable] = useState(false);
	useEffect(() => {
		if (!open) return;
		const resource = new ResourcePoller(
			(signal) =>
				api.read(
					`tickets/${ticketId}/chat-threads?preview=true`,
					ticketChatThreadsSchema,
					"GET",
					undefined,
					signal,
				),
			(value) => {
				setThreads(value);
				setUnavailable(false);
			},
			() => setUnavailable(true),
			{ interval: false, retryInterval: 4000 },
		);
		const unsubscribeWorkflow = subscribeLiveUpdates("workflow", () => resource.refresh());
		const unsubscribeChats = subscribeLiveUpdates("chats", () => resource.refresh());
		resource.refresh();
		return () => {
			unsubscribeWorkflow();
			unsubscribeChats();
			resource.stop();
		};
	}, [api, ticketId, open]);
	return { threads, unavailable };
}

function ThreadCard({
	thread,
	number,
	openThread,
}: {
	thread: TicketChatThread;
	number: number;
	openThread: (id: string) => void;
}) {
	const title = `Attempt ${number}${thread.predecessorId ? " · Handoff" : ""}`;
	const status = statuses[thread.status ?? "unknown"];
	const metadata = [thread.providerName, thread.model].filter(Boolean).join(" · ");
	return (
		<li className={thread.predecessorId && thread.subtask ? "ticket-thread-handoff" : undefined}>
			<button
				type='button'
				className='ticket-thread-card'
				data-thread-id={thread.id}
				aria-label={title}
				aria-describedby={`thread-details-${thread.id}`}
				onClick={() => openThread(thread.id)}
			>
				<span className='ticket-thread-card-title'>{title}</span>
				<span className='ticket-thread-card-body' id={`thread-details-${thread.id}`}>
					<span className='ticket-thread-card-metadata'>
						<span className='ticket-thread-status' data-tone={status.tone}>
							{"icon" in status ? (
								<svg
									width='14'
									height='14'
									viewBox='0 0 16 16'
									fill='none'
									stroke='currentColor'
									strokeWidth='1.7'
									strokeLinecap='round'
									strokeLinejoin='round'
									aria-hidden='true'
								>
									<circle cx='8' cy='8' r='7' />
									<path d={status.icon} />
								</svg>
							) : (
								<span className='loading-spinner' aria-hidden='true' />
							)}
							{status.label}
						</span>
						{thread.createdAt && (
							<time dateTime={thread.createdAt}>{dateFormat.format(new Date(thread.createdAt))}</time>
						)}
						{metadata && <span>{metadata}</span>}
					</span>
					<span className='ticket-thread-preview'>
						{thread.preview?.length
							? thread.preview.map((message, index) => (
									<span className='ticket-thread-preview-line' key={index}>
										<span>{message.role === "assistant" ? phases[thread.phase] : "Prompt"}</span>
										<span>{message.text}</span>
									</span>
								))
							: thread.preview
								? "No recent messages"
								: "Preview unavailable"}
					</span>
				</span>
				<svg
					className='ticket-thread-chevron'
					width='16'
					height='16'
					viewBox='0 0 16 16'
					fill='none'
					stroke='currentColor'
					strokeWidth='1.5'
					strokeLinecap='round'
					strokeLinejoin='round'
					aria-hidden='true'
				>
					<path d='m6 4 4 4-4 4' />
				</svg>
			</button>
		</li>
	);
}

export function TicketChatThreads({
	threads,
	openThread,
}: {
	threads: TicketChatThread[];
	openThread: (id: string) => void;
}) {
	// The API preserves workflow reference order for rows without creation times.
	const chronological = threads
		.map((thread, order) => ({ thread, order }))
		.sort((a, b) => {
			const left = a.thread.createdAt;
			const right = b.thread.createdAt;
			return (
				(left && right ? left.localeCompare(right) : left ? 1 : right ? -1 : a.order - b.order)
				|| a.thread.id.localeCompare(b.thread.id)
			);
		})
		.map(({ thread }) => thread);
	const row = (thread: TicketChatThread, number: number) => (
		<ThreadCard key={thread.id} thread={thread} number={number} openThread={openThread} />
	);
	return (
		<div className='ticket-thread-list'>
			{Object.entries(phases).map(([phase, name]) => {
				const attempts = chronological.filter((thread) => thread.phase === phase);
				if (!attempts.length) return null;
				const groups = new Map<string, { subtask: Subtask; attempts: TicketChatThread[] }>();
				const entries = attempts.flatMap<{ thread?: TicketChatThread }>((thread) => {
					if (!thread.subtask) return [{ thread }];
					const key = `${thread.subtask.revision}:${thread.subtask.number}`;
					const group = groups.get(key);
					if (group) {
						group.attempts.push(thread);
						return [];
					}
					groups.set(key, { subtask: thread.subtask, attempts: [thread] });
					return [{}];
				});
				const orderedGroups = [...groups.entries()].sort(
					([, a], [, b]) => a.subtask.revision - b.subtask.revision || a.subtask.number - b.subtask.number,
				);
				let groupIndex = 0;
				let attempt = 0;
				return (
					<section key={phase}>
						<h3>{name}</h3>
						<ul>
							{entries.map(({ thread }) => {
								if (thread) return row(thread, ++attempt);
								const [key, group] = orderedGroups[groupIndex++]!;
								return (
									<li key={key} className='ticket-thread-subtask'>
										<h4>
											Subtask {group.subtask.number} · {group.subtask.title}
										</h4>
										<ul>{group.attempts.map((value, index) => row(value, index + 1))}</ul>
									</li>
								);
							})}
						</ul>
					</section>
				);
			})}
		</div>
	);
}

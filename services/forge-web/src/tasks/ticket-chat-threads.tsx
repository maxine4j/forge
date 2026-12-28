import { ticketChatThreadsSchema, type TicketChatThread } from "@forge/contracts/tickets";
import { useEffect, useState } from "react";

import { subscribeLiveUpdates } from "../api/live-updates.ts";
import { ResourcePoller } from "../api/resource-poller.ts";
import type { IWorkspaceApi } from "../api/workspace-api.ts";

const phases = { planning: "Planner", implementation: "Implementer", "code-review": "Reviewer" } as const;
type Subtask = NonNullable<TicketChatThread["subtask"]>;

export function useTicketChatThreads(api: IWorkspaceApi, ticketId: string, open: boolean) {
	const [threads, setThreads] = useState<TicketChatThread[]>();
	const [unavailable, setUnavailable] = useState(false);
	useEffect(() => {
		if (!open) return;
		const resource = new ResourcePoller(
			(signal) => api.read(`tickets/${ticketId}/chat-threads`, ticketChatThreadsSchema, "GET", undefined, signal),
			(value) => {
				setThreads(value);
				setUnavailable(false);
			},
			() => setUnavailable(true),
			{ interval: false, retryInterval: 4000 },
		);
		const unsubscribe = subscribeLiveUpdates("workflow", () => resource.refresh());
		resource.refresh();
		return () => {
			unsubscribe();
			resource.stop();
		};
	}, [api, ticketId, open]);
	return { threads, unavailable };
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
		<li key={thread.id} className={thread.predecessorId && thread.subtask ? "ticket-thread-handoff" : undefined}>
			<button type='button' data-thread-id={thread.id} onClick={() => openThread(thread.id)}>
				Attempt {number}
				{thread.predecessorId && " · Handoff"}
			</button>
		</li>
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

import type { Epic, EpicChildCounts, EpicSummary } from "@forge/contracts/tickets";

/** Zero-filled child status counts; progress always counts only unarchived children. */
export const emptyEpicChildCounts = (): EpicChildCounts => ({ backlog: 0, todo: 0, "in-progress": 0, done: 0 });

export const summarizeEpic = (epic: Epic, counts: EpicChildCounts): EpicSummary => {
	const total = counts.backlog + counts.todo + counts["in-progress"] + counts.done;
	return {
		...epic,
		counts,
		total,
		done: counts.done,
		complete: total > 0 && counts.done === total,
	};
};

import type { Ticket } from "@forge/contracts/tickets";
import { useEffect, useState } from "react";

const doneWindow = 604_800_000;
const completionTime = (ticket: Ticket) => Date.parse(ticket.completedAt ?? "");
const recentDone = (tickets: Ticket[], now: number) =>
	tickets
		.filter((ticket) => ticket.status === "done")
		.map((ticket) => ({ ticket, completedAt: completionTime(ticket) }))
		.filter(({ completedAt }) => now - doneWindow < completedAt && completedAt <= now)
		.sort((a, b) => b.completedAt - a.completedAt)
		.map(({ ticket }) => ticket);

/** Done tickets completed within the past seven elapsed days, newest completion first. */
export const useRecentDoneTickets = (tickets: Ticket[]) => {
	// The collection is only read from the timer and effects, so evaluation never happens during render.
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const evaluatedAt = Date.now();
		// oxlint-disable-next-line react/set-state-in-effect
		setNow(evaluatedAt);
		let next = Number.POSITIVE_INFINITY;
		for (const ticket of tickets) {
			if (ticket.status !== "done") continue;
			const completedAt = completionTime(ticket);
			const boundary = completedAt > evaluatedAt ? completedAt : completedAt + doneWindow;
			if (boundary > evaluatedAt) next = Math.min(next, boundary);
		}
		if (!Number.isFinite(next)) return;
		const timer = setTimeout(() => setNow(Date.now()), Math.min(Math.max(1, next - Date.now()), 2_147_483_647));
		return () => clearTimeout(timer);
	}, [tickets]);
	return recentDone(tickets, now);
};

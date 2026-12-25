import type { Ticket, TicketQuotaWindow } from "@forge/contracts/tickets";

import { AgentAvatar } from "./agent-avatar.tsx";

export type TicketActivity = "resetting" | "attention" | "failed" | "pending" | NonNullable<Ticket["agentStatus"]>;

/**
 * One formatter for the quota details shared by the Notifications feed and the ticket Chat. Every
 * reported exhausted window keeps its own reset time in the viewer's local time with the exact
 * timestamp beside it; missing identity or reset time says exactly that.
 */
export const quotaWaitDetails = (windows: TicketQuotaWindow[] = []): string => {
	const details = windows.map((window) => {
		const label =
			window.window === "five-hour"
				? "5-hour limit"
				: window.window === "weekly"
					? "weekly limit"
					: "usage limit window (identity unavailable)";
		return window.resetsAt
			? `${label} resets at ${new Date(window.resetsAt).toLocaleString()} (${window.resetsAt})`
			: `${label} reset time unavailable`;
	});
	const summary = details.length ? ` ${details.join("; ")}.` : "";
	return `OpenAI usage limit reached.${summary} The ticket is pending until Codex reports quota is available again.`;
};

const activityLabel = (activity: TicketActivity) => (activity === "pending" ? "Pending" : `Agent ${activity}`);

export const TicketActivityIcon = ({ activity }: { activity: TicketActivity }) =>
	activity === "resetting" ? (
		<span
			className='ticket-agent-status is-working'
			role='img'
			aria-label='Cancellation and cleanup pending'
			title='Cancellation and cleanup pending'
		>
			↻
		</span>
	) : activity === "attention" ? (
		<span
			className='ticket-agent-status ticket-attention'
			role='img'
			aria-label='Action required'
			title='Action required'
		/>
	) : (
		<svg
			className={`ticket-agent-status ${activity === "working" ? "is-working" : activity === "failed" ? "ticket-agent-failed" : ""}`}
			role='img'
			aria-label={activityLabel(activity)}
			viewBox='0 0 16 16'
			fill='none'
			stroke='currentColor'
			strokeWidth='1.5'
		>
			<title>{activityLabel(activity)}</title>
			{activity === "queued" ? (
				<>
					<circle cx='8' cy='8' r='6' />
					<path d='M8 4v4l3 2' />
				</>
			) : activity === "pending" ? (
				<>
					<circle cx='8' cy='8' r='6' />
					<path d='M6.5 5.5v5m3-5v5' strokeLinecap='round' />
				</>
			) : activity === "working" ? (
				<path d='M8 2a6 6 0 1 1-6 6' strokeLinecap='round' />
			) : (
				<>
					<circle cx='8' cy='8' r='6' />
					<path d='M6 6l4 4m0-4-4 4' strokeLinecap='round' />
				</>
			)}
		</svg>
	);

export const TicketIndicator = ({ ticket }: { ticket: Ticket }) => {
	const activity = ticket.resetting ? "resetting" : ticket.needsAttention ? "attention" : ticket.agentStatus;
	const icon = activity && <TicketActivityIcon activity={activity} />;
	return ticket.assignee ? (
		<span className='ticket-indicators'>
			{icon}
			<AgentAvatar
				colour={ticket.assignee.avatarColour}
				symbol={ticket.assignee.avatarSymbol}
				name={ticket.assignee.name}
			/>
		</span>
	) : (
		icon
	);
};

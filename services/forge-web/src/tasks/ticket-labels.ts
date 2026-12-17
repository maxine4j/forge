import { ticketPriorities, type Ticket, type TicketPriority, type TicketStatus } from "@forge/contracts/tickets";

export const ticketLabels: Record<TicketStatus, string> = {
	backlog: "Backlog",
	todo: "Ready for development",
	"in-progress": "In progress",
	done: "Done",
};

export const ticketPriorityOrder = ticketPriorities;

/** Stable sorting keeps the API's board-position order within each priority. */
export const compareTicketPriority = (left: Ticket, right: Ticket) =>
	ticketPriorities.indexOf(left.priority) - ticketPriorities.indexOf(right.priority);

export const ticketPriorityLabels: Record<TicketPriority, string> = {
	P0: "P0 Critical",
	P1: "P1 Major",
	P2: "P2 High",
	P3: "P3 Standard",
	P4: "P4 Low",
};

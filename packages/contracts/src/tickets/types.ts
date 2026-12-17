import type { TicketAssignee } from "../task-agents/index.ts";

export type TicketStatus = "backlog" | "todo" | "in-progress" | "done";
export type TicketPriority = "P0" | "P1" | "P2" | "P3" | "P4";
export interface CreateTicket {
	epicId?: string | null;
	projectId: string;
	executionSettings?: import("./index.ts").TicketExecutionSettings;
	dependencyIds?: string[];
	title: string;
	description: string;
	priority?: TicketPriority;
}
export interface MoveTicket {
	status: TicketStatus;
	beforeId?: string;
	scope?: "global";
}
export interface Ticket extends Omit<CreateTicket, "projectId" | "priority"> {
	id: string;
	projectId: string | null;
	priority: TicketPriority;
	status: TicketStatus;
	createdAt: string;
	completedAt?: string;
	archivedAt?: string;
	needsAttention?: true;
	agentStatus?: "queued" | "working";
	assignee?: TicketAssignee;
	subtaskProgress?: import("./index.ts").TicketSubtaskProgress;
	canReturnToBacklog?: true;
	resetting?: true;
}

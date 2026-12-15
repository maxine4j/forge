import type { TicketAssignee } from "../task-agents/index.ts";

export type TicketStatus = "backlog" | "todo" | "in-progress" | "done";
export interface CreateTicket {
	epicId?: string | null;
	projectId: string;
	executionSettings?: import("./index.ts").TicketExecutionSettings;
	dependencyIds?: string[];
	title: string;
	description: string;
}
export interface MoveTicket {
	status: TicketStatus;
	beforeId?: string;
}
export interface Ticket extends Omit<CreateTicket, "projectId"> {
	id: string;
	projectId: string | null;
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

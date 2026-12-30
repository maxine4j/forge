import type { Project } from "@forge/contracts";

export type ProjectSection = "code" | "pipelines" | "board" | "backlog" | "terminals" | "chats";
export type ProjectRouteIndex = ReadonlyMap<string, { project: Project; slug: string }>;

export type ForgeRoute =
	| { page: "projects" | "legacy-backlog" | "notifications" | "settings" | "costs" | "not-found" }
	| { page: "active-tasks"; section: "overview" | "board" }
	| { page: "project"; projectKey: string; section: ProjectSection; pipelineRunId?: string };

export type ModalOwner =
	| "ticket"
	| "epic"
	| "create-ticket"
	| "create-epic"
	| "create-repo"
	| "board-settings"
	| "task-agent"
	| "model-provider"
	| "remove-provider"
	| "archive"
	| "return";
export interface ModalEntry {
	id: string;
	owner: ModalOwner;
	depth: number;
	parent: { url: string; state: NavigationState };
	selection?: string;
	previousTicketTab?: string;
	ticketThread?: string;
}
export interface NavigationState {
	modal?: ModalEntry;
}

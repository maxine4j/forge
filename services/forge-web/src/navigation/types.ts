export type ForgeRoute =
	| { page: "projects" | "legacy-backlog" | "notifications" | "config" | "agents" | "not-found" }
	| { page: "project"; projectId: string; section: "code" | "pipelines" | "board" | "backlog" | "terminals" };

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
}
export interface NavigationState {
	modal?: ModalEntry;
	chatList?: { url: string; depth: number };
}

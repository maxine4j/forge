import type {
	AgentContextWindow,
	AgentItem,
	AgentRequest,
	AgentStatus,
	AgentTurnFailure,
} from "@forge/contracts/agents";
export type ExecutionReconciliation =
	| { state: "active"; turnId: string }
	| { state: "inactive" | "missing" }
	| { state: "unavailable" };

export interface TurnContextSample {
	used: number;
	peak: number;
	max?: number;
	crossed: boolean;
}

export interface AgentRuntimeView {
	status: AgentStatus;
	/** The Codex chat title shown to the user, when the runtime has reported one. */
	displayTitle?: string;
	turnId?: string;
	plan?: string;
	finalAnswer?: string;
	terminalItem?: { turnId: string; itemId: string; text?: string };
	items: AgentItem[];
	requests: AgentRequest[];
	truncated: boolean;
	contextWindow?: AgentContextWindow;
	turnFailure?: AgentTurnFailure;
}
/** Non-item runtime fields; incremental reads never clone the transcript items. */
export interface AgentRuntimeMetadata {
	status: AgentStatus;
	turnId?: string;
	requests: AgentRequest[];
	truncated: boolean;
	contextWindow?: AgentContextWindow;
	turnFailure?: AgentTurnFailure;
	displayTitle?: string;
}
export interface AgentTranscriptCursor {
	generation: number;
	revision: number;
}
/** Latest item edits after a transcript cursor revision, resolved against the live view. */
export interface AgentTranscriptUpdates {
	revision: number;
	removed: string[];
	upserts: { item: AgentItem; index: number }[];
}

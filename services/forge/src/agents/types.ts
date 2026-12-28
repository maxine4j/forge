import type { AgentContextWindow, AgentThread, AgentRequest } from "@forge/contracts/agents";
import type { InferenceProvider } from "@forge/contracts/settings";
import type { TicketChatThread } from "@forge/contracts/tickets";
/** Private role of a managed thread; "code-review" threads run with enforced read-only tool access. */
export type ManagedRole = "planning" | "implementation" | "code-review";
export type TicketThreadOwnership = Pick<TicketChatThread, "subtask" | "predecessorId"> & { ticketId: string };
export interface AgentThreadRecord extends AgentThread {
	codexId?: string;
	/** Private dispatch owner. Null means there was no dispatch and absent predates ownership tracking. */
	executionOwner?: string | null;
	requests: AgentRequest[];
	managed?: boolean;
	managedRole?: ManagedRole;
	ticketOwnership?: TicketThreadOwnership;
	upstreamRecovery?: true;
	abandoned?: boolean;
	contextWindow?: AgentContextWindow;
	provider?: InferenceProvider;
	capacityProviderId?: string;
	capacityClaimReleased?: true;
}

export type ChatCompletionDecision = { kind: "deliver"; excerpt?: string } | { kind: "suppress" };

/** Persists one live standalone chat completion decision. */
export interface IChatCompletionRecorder {
	recordChatCompletion(
		chatId: string,
		turnId: string,
		observedAt: string,
		decision: ChatCompletionDecision,
	): Promise<void>;
}

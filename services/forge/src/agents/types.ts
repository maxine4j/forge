import type { AgentContextWindow, AgentThread, AgentRequest } from "@forge/contracts/agents";
import type { InferenceProvider } from "@forge/contracts/settings";
export interface AgentThreadRecord extends AgentThread {
	codexId?: string;
	requests: AgentRequest[];
	managed?: boolean;
	managedRole?: "planning" | "implementation";
	upstreamRecovery?: true;
	abandoned?: boolean;
	contextWindow?: AgentContextWindow;
	provider?: InferenceProvider;
	capacityProviderId?: string;
}

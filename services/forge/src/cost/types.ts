import type { TicketWorkflow } from "@forge/contracts/tickets";

export interface CostSettings {
	localCurrency: string;
	monthlyPlanLocal: number;
}

export interface BillingSnapshot extends CostSettings {
	usdToLocal?: number;
	usdToAud?: number;
	rateDate?: string;
	fetchedAt?: string;
	rates?: TokenCounts;
	ratesBackfilled?: boolean;
	benchmark?: { model: string; rates?: TokenCounts; backfilled?: boolean };
}

export interface TicketUsageScope {
	phase: TicketWorkflow["phase"];
	ticketId: string;
}

export type UsageScope = { projectId: string; providerId?: string; providerKind?: "openai" | "ollama" } & (
	| { phase: "chat"; ticketId?: undefined }
	| TicketUsageScope
);

export interface TokenCounts {
	input: number;
	cached: number;
	output: number;
}

export interface CostWindow {
	from: string;
	to: string;
}

export type UsageSnapshot = UsageScope & {
	threadId: string;
	startedAt: string;
	durationMs?: number;
	outcome?: "completed" | "failed" | "interrupted";
	completedAt?: string;
	longContext?: TokenCounts;
	requestPricingIncomplete?: boolean;
	billing: BillingSnapshot;
	apiUsd?: number;
	pricingUnavailable?: boolean;
	model?: string;
	input?: number;
	cached?: number;
	output?: number;
};

export type UsageTurn = UsageSnapshot & {
	turnId: string;
	requestUsage?: { requests: number; input: number; output: number };
};

export interface AccountLimits {
	plan?: string;
	windows: { bucketId?: string; bucket: string; minutes?: number; usedPercent: number; resetsAt?: string }[];
}

import type { Costs } from "@forge/contracts";

import { apiCostUsd, hasLongContextPricing, longContextThreshold } from "./api-pricing.ts";
import type { QuotaInterval } from "./quota-attribution.ts";
import type { UsageTurn } from "./types.ts";

export const summarizeProviderCosts = (
	turns: UsageTurn[],
	weeklyPercentPerUsd?: number,
): Costs["providerTotals"]["ollama"] => {
	const summary: Costs["providerTotals"]["ollama"] = {
		input: 0,
		cached: 0,
		output: 0,
		turns: turns.length,
		apiAud: turns.length ? undefined : 0,
		incomplete: 0,
		incompleteTokens: 0,
		weeklySavedPercent: turns.length ? undefined : 0,
		incompleteWeekly: 0,
	};
	const details: NonNullable<typeof summary.details> = {
		pricedTurns: 0,
		noPrice: 0,
		noFx: 0,
		backfilled: 0,
		approximate: 0,
		durationMs: 0,
		timedTurns: 0,
		completedTurns: 0,
		failedTurns: 0,
		interruptedTurns: 0,
		unknownOutcome: 0,
		partialTurns: 0,
		benchmarkModels: [],
	};
	summary.details = details;
	for (const turn of turns) {
		const { input, cached, output } = turn;
		summary.input += input ?? 0;
		summary.cached += cached ?? 0;
		summary.output += output ?? 0;
		const counts =
			input === undefined || cached === undefined || output === undefined ? undefined : { input, cached, output };
		if (!counts) {
			summary.incompleteTokens++;
			if (turn.requestUsage) {
				details.requestUsage ??= { requests: 0, input: 0, output: 0 };
				details.requestUsage.requests += turn.requestUsage.requests;
				details.requestUsage.input += turn.requestUsage.input;
				details.requestUsage.output += turn.requestUsage.output;
			}
		} else if (turn.outcome === "interrupted" || turn.outcome === "failed") details.partialTurns++;
		const ollama = turn.providerKind === "ollama";
		const benchmark = turn.billing.benchmark;
		const benchmarkHasLongContextRates = ollama && hasLongContextPricing(benchmark?.model);
		const longContext = benchmarkHasLongContextRates ? turn.longContext : undefined;
		const usd = ollama ? counts && apiCostUsd(benchmark?.rates, counts, longContext) : turn.apiUsd;
		const rate = turn.billing.localCurrency === "AUD" ? turn.billing.usdToLocal : turn.billing.usdToAud;
		if (turn.durationMs !== undefined) {
			details.durationMs += turn.durationMs;
			details.timedTurns++;
		}
		if (turn.outcome === "completed") details.completedTurns++;
		else if (turn.outcome === "interrupted") details.interruptedTurns++;
		else if (turn.outcome === "failed") details.failedTurns++;
		else details.unknownOutcome++;
		if (benchmark && !details.benchmarkModels.includes(benchmark.model))
			details.benchmarkModels.push(benchmark.model);
		if (!(ollama ? benchmark?.rates : turn.billing.rates) || turn.pricingUnavailable) details.noPrice++;
		if (usd !== undefined) {
			details.pricedTurns++;
			details.apiUsd = (details.apiUsd ?? 0) + usd;
			if (rate === undefined) details.noFx++;
			if (ollama ? benchmark?.backfilled : turn.billing.ratesBackfilled) details.backfilled++;
			if (
				turn.requestPricingIncomplete
				|| (benchmarkHasLongContextRates && !longContext && (input ?? 0) > longContextThreshold)
			)
				details.approximate++;
		}
		if (usd === undefined || rate === undefined) summary.incomplete++;
		else summary.apiAud = (summary.apiAud ?? 0) + usd * rate;
		if (ollama) {
			const uncached =
				counts
				&& apiCostUsd(benchmark?.rates, { ...counts, cached: 0 }, longContext && { ...longContext, cached: 0 });
			if (uncached !== undefined) {
				details.uncachedUsd = (details.uncachedUsd ?? 0) + uncached;
				if (rate !== undefined) details.uncachedAud = (details.uncachedAud ?? 0) + uncached * rate;
			}
			if (usd === undefined || (usd > 0 && weeklyPercentPerUsd === undefined)) summary.incompleteWeekly++;
			else summary.weeklySavedPercent = (summary.weeklySavedPercent ?? 0) + usd * (weeklyPercentPerUsd ?? 0);
		}
	}
	return summary;
};

export const openaiProviderTotals = (turns: UsageTurn[]): Costs["providerTotals"]["openai"] => {
	const {
		input,
		cached,
		output,
		turns: count,
		apiAud,
		incomplete,
		incompleteTokens,
		details,
	} = summarizeProviderCosts(turns);
	return { input, cached, output, turns: count, apiAud, incomplete, incompleteTokens, details };
};

export const observedWeeklyPercentPerUsd = (intervals: QuotaInterval[]): number | undefined => {
	const buckets = new Set<string>();
	let percent = 0;
	let usd = 0;
	for (const interval of intervals) {
		for (const allocation of interval.allocations) {
			buckets.add(interval.bucketId);
			percent += allocation.percent;
			usd += allocation.apiUsd;
		}
	}
	return buckets.size === 1 && percent > 0 && usd > 0 ? percent / usd : undefined;
};

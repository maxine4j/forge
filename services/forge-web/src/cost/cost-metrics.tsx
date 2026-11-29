import type { Costs, CostSummary, TicketCost } from "@forge/contracts";

const compactTokens = new Intl.NumberFormat("en-AU", { notation: "compact", maximumSignificantDigits: 3 });
const cachedPercent = new Intl.NumberFormat("en-AU", { style: "percent" });

export const formatTokens = (value: number): string => compactTokens.format(value).toLowerCase();

export const InputTokens = ({ input, cached }: { input: number; cached: number }) => (
	<span className='cost-input-tokens'>
		{formatTokens(input)}{" "}
		<span className='cost-cache-share cost-muted'>({cachedPercent.format(input ? cached / input : 0)} cached)</span>
	</span>
);

export const money = (value: number | undefined, currency: string) =>
	value === undefined
		? "—"
		: new Intl.NumberFormat("en-AU", {
				style: "currency",
				currency,
				currencyDisplay: "narrowSymbol",
				minimumFractionDigits: 2,
				maximumFractionDigits: 2,
			}).format(value);
export const formatPercent = (value?: number) =>
	value === undefined
		? "—"
		: `${new Intl.NumberFormat("en-AU", { minimumSignificantDigits: 3, maximumSignificantDigits: 3 }).format(value)}%`;
type ProviderUsage = Costs["providerTotals"]["openai"];

export const ProviderCoverage = ({ usage }: { usage: ProviderUsage }) => {
	const details = usage.details;
	if (!details) return null;
	return (
		<>
			<small>
				{details.pricedTurns} of {usage.turns} turns priced in USD
			</small>
			{usage.incompleteTokens > 0 && <small>{usage.incompleteTokens} missing token counts</small>}
			{details.requestUsage && (
				<small>
					Partial request usage · {formatTokens(details.requestUsage.input)} in ·{" "}
					{formatTokens(details.requestUsage.output)} out across {details.requestUsage.requests} requests
				</small>
			)}
			{details.partialTurns > 0 && (
				<small>{details.partialTurns} interrupted or failed with recorded usage</small>
			)}
			{details.noPrice > 0 && <small>{details.noPrice} missing model prices</small>}
			{details.noFx > 0 && <small>{details.noFx} missing AUD exchange rates</small>}
			{details.backfilled > 0 && (
				<small>{details.backfilled} estimated with backfilled prices or benchmarks</small>
			)}
			{details.approximate > 0 && <small>{details.approximate} with incomplete long-context pricing</small>}
		</>
	);
};

export const OllamaEstimate = ({ usage }: { usage?: ProviderUsage }) => {
	if (!usage?.turns) return "—";
	const details = usage.details;
	return (
		<>
			<span>AUD {money(usage.apiAud, "AUD")}</span>
			<small>USD {money(details?.apiUsd, "USD")}</small>
			{Boolean(details?.benchmarkModels.length) && <small>{details?.benchmarkModels.join(", ")}</small>}
			{details?.uncachedUsd !== undefined && (
				<small>
					All input uncached · AUD {money(details.uncachedAud, "AUD")} / USD{" "}
					{money(details.uncachedUsd, "USD")}
				</small>
			)}
			<ProviderCoverage usage={usage} />
		</>
	);
};

export const ProviderTurnStats = ({ usage }: { usage: ProviderUsage }) => {
	const details = usage.details;
	return (
		<>
			<small>{usage.turns} turns</small>
			{details && (
				<>
					<small>
						{details.completedTurns} completed · {details.failedTurns} failed · {details.interruptedTurns}{" "}
						interrupted · {details.unknownOutcome} unknown
					</small>
					<small>
						{Math.round(details.durationMs / 1000)} s recorded across {details.timedTurns} turns
					</small>
				</>
			)}
		</>
	);
};
export const Money = ({ summary, metric }: { summary: CostSummary; metric: "api" | "effective" }) => (
	<>
		{summary.localCurrencies.map((local) => (
			<span key={local.currency}>
				{local.currency} {money(local[metric], local.currency)}
				{local.incomplete > 0 && " (conversion incomplete)"}
				<br />
			</span>
		))}
		<small>USD {money(summary[metric === "api" ? "apiUsd" : "effectiveUsd"], "USD")}</small>
		{metric === "api" && summary.providerTotals?.openai.turns ? (
			<ProviderCoverage usage={summary.providerTotals.openai} />
		) : (
			summary.incomplete[metric] > 0 && (
				<small>
					Partial / unavailable: {summary.incomplete[metric]}{" "}
					{summary.incomplete[metric] === 1 ? "turn" : "turns"} missing{" "}
					{metric === "api" ? "pricing or usage" : "quota attribution or conversion"}
				</small>
			)
		)}
	</>
);
export const WeeklyUsage = ({ summary }: { summary: CostSummary }) => (
	<>
		{summary.weeklyBuckets.length > 1
			? summary.weeklyBuckets.map((bucket) => (
					<span key={bucket.bucketId}>
						{bucket.bucketId}: {formatPercent(bucket.percent)}
						<br />
					</span>
				))
			: formatPercent(summary.weeklyUsagePercent)}
		{summary.incomplete.weekly > 0 && (
			<small>{summary.incomplete.weekly} turns with incomplete quota attribution</small>
		)}
		{Boolean(summary.quotaBackfilledTurns) && (
			<small>{summary.quotaBackfilledTurns} turns estimated from historical observations</small>
		)}
	</>
);
export const CostMetrics = ({ summary }: { summary: CostSummary }) => (
	<>
		<dl className='cost-metrics'>
			<div className='cost-card'>
				<dt>Estimated OpenAI API cost</dt>
				<dd>
					<Money summary={summary} metric='api' />
				</dd>
			</div>
			{Boolean(summary.providerTotals?.ollama.turns) && (
				<div className='cost-card'>
					<dt>Ollama · OpenAI equivalent</dt>
					<dd>
						<OllamaEstimate usage={summary.providerTotals?.ollama} />
					</dd>
				</div>
			)}
			<div className='cost-card'>
				<dt>Weekly limit spent (estimate)</dt>
				<dd>
					<WeeklyUsage summary={summary} />
				</dd>
			</div>
			<div className='cost-card'>
				<dt>Effective cost (estimate)</dt>
				<dd>
					<Money summary={summary} metric='effective' />
				</dd>
			</div>
		</dl>
		{summary.providerTotals && (
			<dl className='cost-metrics'>
				{(["openai", "ollama"] as const).map((kind) => {
					const usage = summary.providerTotals?.[kind];
					if (!usage?.turns) return null;
					return (
						<div key={kind} className='cost-card'>
							<dt>{kind === "openai" ? "OpenAI usage" : "Ollama usage"}</dt>
							<dd>
								<InputTokens input={usage.input} cached={usage.cached} /> in ·{" "}
								{formatTokens(usage.output)} out
								<ProviderTurnStats usage={usage} />
							</dd>
						</div>
					);
				})}
			</dl>
		)}
		<p className='cost-muted'>
			Quota attribution and effective costs are estimates. Account counters include external activity and delayed
			updates. Historical local amounts use each turn’s saved exchange rate. Effective cost uses the saved monthly
			plan price divided by 4.33.
		</p>
	</>
);
export const PhaseCosts = ({ phases }: { phases: TicketCost["phases"] }) => (
	<div className='cost-table-scroll'>
		<table className='cost-table'>
			<caption>Cost by phase</caption>
			<thead>
				<tr>
					<th>Phase</th>
					<th>Estimated OpenAI API cost</th>
					<th>Ollama · OpenAI equivalent</th>
					<th>Weekly limit spent (estimate)</th>
					<th>Effective cost (estimate)</th>
					<th>Tokens / turns</th>
				</tr>
			</thead>
			<tbody>
				{phases.map((phase) => (
					<tr key={phase.phase}>
						<th>{phase.phase}</th>
						<td>
							<Money summary={phase} metric='api' />
						</td>
						<td>
							<OllamaEstimate usage={phase.providerTotals?.ollama} />
						</td>
						<td>
							<WeeklyUsage summary={phase} />
						</td>
						<td>
							<Money summary={phase} metric='effective' />
						</td>
						<td>
							{formatTokens(phase.input + phase.output)} / {phase.turns}
							{phase.incomplete.tokens > 0 && <small>Incomplete token usage</small>}
							{(["openai", "ollama"] as const).map((kind) => {
								const usage = phase.providerTotals?.[kind];
								if (!usage?.turns) return null;
								return (
									<div key={kind}>
										<small>
											{kind === "openai" ? "OpenAI" : "Ollama"} ·{" "}
											<InputTokens input={usage.input} cached={usage.cached} /> in ·{" "}
											{formatTokens(usage.output)} out
										</small>
										<ProviderTurnStats usage={usage} />
									</div>
								);
							})}
						</td>
					</tr>
				))}
			</tbody>
		</table>
	</div>
);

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

export const OllamaEstimate = ({ usage }: { usage?: ProviderUsage }) =>
	usage?.turns && usage.apiAud !== undefined ? `AUD ${money(usage.apiAud, "AUD")}` : "—";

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
export const Money = ({ summary, metric }: { summary: CostSummary; metric: "api" | "effective" }) => {
	const amounts = summary.localCurrencies.filter((local) => local[metric] !== undefined);
	return amounts.length
		? amounts.map((local) => (
				<div key={local.currency}>
					{local.currency} {money(local[metric], local.currency)}
				</div>
			))
		: "—";
};

export const WeeklyUsage = ({ summary }: { summary: CostSummary }) =>
	summary.weeklyBuckets.length > 1
		? summary.weeklyBuckets.map((bucket) => (
				<div key={bucket.bucketId}>
					{bucket.bucketId}: {formatPercent(bucket.percent)}
				</div>
			))
		: formatPercent(summary.weeklyUsagePercent);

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

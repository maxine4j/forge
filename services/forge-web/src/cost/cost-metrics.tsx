import type { Costs, CostSummary, TicketCost } from "@forge/contracts";
import type { ReactNode } from "react";

import ollamaIcon from "../assets/ollama.svg";
import { InterfaceIcon } from "../navigation/interface-icon.tsx";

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
export const providerLabels = { openai: "OpenAI", ollama: "Ollama" } as const;

export const ProviderEstimate = ({ value, currency = false }: { value?: number; currency?: boolean }) => (
	<span>{value === undefined ? "Unavailable" : currency ? `AUD ${money(value, "AUD")}` : formatPercent(value)}</span>
);

export const ProviderCostCard = ({
	kind,
	usage,
	estimate = <ProviderEstimate value={usage.apiAud} currency />,
	children,
}: {
	kind: keyof typeof providerLabels;
	usage: ProviderUsage;
	estimate?: ReactNode;
	children?: ReactNode;
}) => (
	<section className='cost-card cost-provider' aria-label={providerLabels[kind]}>
		<h3 className='provider-metrics-name'>
			{kind === "ollama" ? (
				<img src={ollamaIcon} alt='' width='16' height='16' />
			) : (
				<InterfaceIcon name='cloud' />
			)}
			{providerLabels[kind]}
		</h3>
		<dl className='cost-metrics'>
			<div>
				<dt>Input tokens</dt>
				<dd>
					<InputTokens input={usage.input} cached={usage.cached} />
				</dd>
			</div>
			<div>
				<dt>Output tokens</dt>
				<dd>{formatTokens(usage.output)}</dd>
			</div>
			<div>
				<dt>{kind === "ollama" ? "OpenAI API equivalent (estimate)" : "Estimated API cost"}</dt>
				<dd>{estimate}</dd>
			</div>
			{children}
		</dl>
	</section>
);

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
		{summary.providerTotals && (
			<div className='cost-provider-summary'>
				{summary.providerTotals.openai.turns > 0 && (
					<ProviderCostCard
						kind='openai'
						usage={summary.providerTotals.openai}
						estimate={<Money summary={summary} metric='api' />}
					/>
				)}
				{summary.providerTotals.ollama.turns > 0 && (
					<ProviderCostCard kind='ollama' usage={summary.providerTotals.ollama} />
				)}
			</div>
		)}
		<dl className='cost-metrics'>
			{!summary.providerTotals?.openai.turns && (
				<div className='cost-card'>
					<dt>Estimated API cost</dt>
					<dd>
						<Money summary={summary} metric='api' />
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
	</>
);
export const PhaseCosts = ({
	phases,
	showProviderDetails = true,
}: {
	phases: TicketCost["phases"];
	showProviderDetails?: boolean;
}) => (
	<div className='cost-table-scroll'>
		<table className='cost-table cost-phase-table'>
			<caption>Cost by phase</caption>
			<thead>
				<tr>
					<th>Phase</th>
					<th>Estimated API cost</th>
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
							<PhaseApiCost phase={phase} />
						</td>
						<td>
							<WeeklyUsage summary={phase} />
						</td>
						<td>
							<Money summary={phase} metric='effective' />
						</td>
						<td>
							{formatTokens(phase.input + phase.output)} / {phase.turns}
							{showProviderDetails
								&& (["openai", "ollama"] as const).map((kind) => {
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

const PhaseApiCost = ({ phase }: { phase: TicketCost["phases"][number] }) => {
	const ollama = phase.providerTotals?.ollama;
	if (!ollama?.turns) return <Money summary={phase} metric='api' />;
	if (!phase.providerTotals?.openai.turns) return <OllamaEstimate usage={ollama} />;
	return (
		<>
			<div>
				<small>OpenAI</small>
				<Money summary={phase} metric='api' />
			</div>
			<div>
				<small>Ollama equivalent</small>
				<OllamaEstimate usage={ollama} />
			</div>
		</>
	);
};

import { CalculatingBar, LoadingSkeleton, SkeletonBar } from "../loading-skeleton.tsx";
import { providerLabels } from "./cost-metrics.tsx";

export const CostSkeleton = () => (
	<LoadingSkeleton label='Loading cost data'>
		<div className='cost-skeleton'>
			<div className='cost-provider-summary'>
				{Object.values(providerLabels).map((provider) => (
					<section className='cost-card cost-provider' key={provider}>
						<h3>{provider}</h3>
						<div className='cost-metrics'>
							{["Input tokens", "Output tokens", "Estimated API cost", "Weekly limit"].map((label) => (
								<div className='skeleton-lines' key={label}>
									<SkeletonBar width='6rem' />
									<SkeletonBar width='4rem' />
								</div>
							))}
						</div>
					</section>
				))}
			</div>
			<section className='cost-card'>
				<h3>Current Codex account limits</h3>
				<div className='cost-quota-grid'>
					{["5-hour window", "Weekly window"].map((label) => (
						<div className='cost-phase' key={label}>
							<span>{label}</span>
							<CalculatingBar label={label} />
						</div>
					))}
				</div>
			</section>
			<section className='cost-card skeleton-lines'>
				<h3>Usage and cost by provider</h3>
				<SkeletonBar width='65%' />
				<SkeletonBar width='85%' />
			</section>
			<section className='cost-card'>
				<h3>Weekly budget burndown</h3>
				<div className='cost-chart cost-budget-chart cost-skeleton-chart cost-skeleton-burndown' />
			</section>
			<div className='cost-charts'>
				<section className='cost-card'>
					<h3>Token usage over time</h3>
					<div className='cost-chart cost-token-chart cost-skeleton-chart cost-skeleton-columns'>
						{["36%", "58%", "42%", "72%", "63%", "86%", "52%", "77%"].map((height) => (
							<span key={height} style={{ height }} />
						))}
					</div>
				</section>
				<section className='cost-card'>
					<h3>Ticket tokens by phase</h3>
					<div className='cost-phases'>
						{["74%", "92%", "46%", "30%"].map((width) => (
							<div className='cost-phase' key={width}>
								<SkeletonBar width='5rem' />
								<span className='cost-bar'>
									<span style={{ width }} />
								</span>
							</div>
						))}
					</div>
				</section>
			</div>
		</div>
	</LoadingSkeleton>
);

import type { ReactNode } from "react";

export const SkeletonBar = ({ width }: { width: string }) => <span className='skeleton-bar' style={{ width }} />;

export const CalculatingBar = ({ label }: { label: string }) => (
	<progress className='calculating-bar' max={100} aria-label={label} />
);

export const LoadingStatus = ({ label }: { label: string }) => (
	<span className='visually-hidden' role='status' aria-label={label}>
		{label}…
	</span>
);

export const LoadingSpinner = () => <span className='loading-spinner' aria-hidden='true' />;

export const LoadingSkeleton = ({ label, children }: { label: string; children: ReactNode }) => (
	<>
		<LoadingStatus label={label} />
		<div aria-hidden='true'>{children}</div>
	</>
);

export const PanelSkeleton = ({
	label,
	count = 1,
	layout = "stack",
}: {
	label: string;
	count?: number;
	layout?: "stack" | "grid" | "rows";
}) => (
	<LoadingSkeleton label={label}>
		<div className={`skeleton-panels skeleton-panels-${layout}`}>
			{Array.from({ length: count }, (_, index) => (
				<div className='skeleton-panel skeleton-lines' key={index}>
					<SkeletonBar width='10rem' />
					<SkeletonBar width='55%' />
					<SkeletonBar width='35%' />
				</div>
			))}
		</div>
	</LoadingSkeleton>
);

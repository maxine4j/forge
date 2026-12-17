import type { ReactNode } from "react";

type SectionHeaderProps = {
	title: ReactNode;
	id?: string;
	heading?: "h1" | "h2";
	description?: ReactNode;
	actions?: ReactNode;
	banded?: boolean;
	className?: string;
};

export const SectionHeader = ({
	title,
	id,
	heading: Heading = "h2",
	description,
	actions,
	banded = false,
	className = "",
}: SectionHeaderProps) => (
	<header className={`section-heading${banded ? " section-heading-banded" : ""} ${className}`}>
		<div className='section-heading-copy'>
			<Heading id={id}>{title}</Heading>
			{description}
		</div>
		{actions && <div className='section-heading-actions'>{actions}</div>}
	</header>
);

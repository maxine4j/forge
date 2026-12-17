import { ticketPrioritySchema, type TicketPriority } from "@forge/contracts/tickets";

import { Dropdown, DropdownOption } from "../dropdown.tsx";
import { ticketPriorityLabels, ticketPriorityOrder } from "./ticket-labels.ts";

const priorityPaths: Record<TicketPriority, string> = {
	P0: "M3 8l5-4 5 4M3 12l5-4 5 4",
	P1: "M3 10l5-4 5 4",
	P2: "M3 6h10M3 10h10",
	P3: "M3 6l5 4 5-4",
	P4: "M3 4l5 4 5-4M3 8l5 4 5-4",
};

export const TicketPriorityIcon = ({ priority }: { priority: TicketPriority }) => (
	<svg
		className={`ticket-priority-icon priority-${priority}`}
		aria-hidden='true'
		width='16'
		height='16'
		viewBox='0 0 16 16'
	>
		<path
			d={priorityPaths[priority]}
			fill='none'
			stroke='currentColor'
			strokeWidth='2'
			strokeLinecap='round'
			strokeLinejoin='round'
		/>
	</svg>
);

export const TicketPrioritySelection = ({
	value,
	change,
	disabled,
}: {
	value: TicketPriority;
	change: (priority: TicketPriority) => void;
	disabled: boolean;
}) => (
	<label>
		Priority
		<Dropdown
			aria-label='Priority'
			value={value}
			disabled={disabled}
			onChange={(value) => change(ticketPrioritySchema.parse(value))}
		>
			{ticketPriorityOrder.map((priority) => (
				<DropdownOption key={priority} value={priority} icon={<TicketPriorityIcon priority={priority} />}>
					{ticketPriorityLabels[priority]}
				</DropdownOption>
			))}
		</Dropdown>
	</label>
);

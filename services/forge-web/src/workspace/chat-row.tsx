import type { ProjectChatSummary } from "@forge/contracts/agents";
import type { ReactNode } from "react";

export const ProjectChatRow = ({
	chat,
	selected,
	actions,
	select,
}: {
	chat: ProjectChatSummary;
	selected: boolean;
	actions?: ReactNode;
	select: () => void;
}) => (
	<div className='project-chat-row'>
		<button
			type='button'
			aria-current={selected ? "page" : undefined}
			className={chat.attention ? "chat-attention" : undefined}
			onClick={select}
		>
			<span className='chat-row-title'>{chat.title}</span>
			{chat.attention ? (
				<span role='img' aria-label='Needs attention' className='chat-attention-dot' />
			) : (
				chat.working && <span role='img' aria-label='Working' className='chat-spinner' />
			)}
		</button>
		{actions}
	</div>
);

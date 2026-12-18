import { ticketStatuses } from "@forge/contracts/tickets";
import type { ReactNode } from "react";

import { LoadingSkeleton as Skeleton, SkeletonBar as Bar } from "../loading-skeleton.tsx";
import type { ProjectSection } from "../navigation/types.ts";
import { BoardWeeklyLimitSkeleton } from "../tasks/board-weekly-limit.tsx";
import { ToolbarButton } from "../toolbar-button.tsx";
import { FileIcon } from "./file-icon.tsx";

export const ProjectsSkeleton = () => (
	<Skeleton label='Loading projects'>
		<div className='project-list'>
			{["9rem", "13rem", "11rem"].map((width) => (
				<div className='project' key={width}>
					<Bar width='1.25rem' />
					<div className='project-info skeleton-lines'>
						<Bar width={width} />
						<Bar width='7rem' />
					</div>
					<Bar width='3rem' />
				</div>
			))}
		</div>
	</Skeleton>
);

export const FileSkeletonRows = () =>
	["35%", "52%", "44%"].map((width) => (
		<tr key={width} className='skeleton-file-row' aria-hidden='true'>
			<td>
				<div className='skeleton-file-name'>
					<Bar width='1rem' />
					<Bar width={width} />
				</div>
			</td>
			<td className='file-commit'>
				<Bar width='60%' />
			</td>
			<td>
				<Bar width='4.5rem' />
			</td>
		</tr>
	));

export const ReadmePanel = ({ children }: { children: ReactNode }) => (
	<section className='repository-readme' aria-label='README'>
		<div className='readme-heading'>
			<FileIcon name='README.md' />
			<strong>README</strong>
		</div>
		{children}
	</section>
);

export const ReadmeSkeleton = () => (
	<div className='readme-content skeleton-lines skeleton-readme' aria-hidden='true'>
		<Bar width='32%' />
		<Bar width='76%' />
		<Bar width='54%' />
	</div>
);

export const CodeSkeleton = ({
	label,
	showReadme,
	showSync,
}: {
	label: string;
	showReadme: boolean;
	showSync: boolean;
}) => (
	<Skeleton label={label}>
		<div className='repository-toolbar skeleton-controls'>
			<Bar width='6.5rem' />
			{showSync && (
				<div className='repository-sync-actions'>
					<ToolbarButton
						className='dropdown-trigger'
						type='button'
						aria-label='Upstream sync options'
						disabled
					>
						⋯
					</ToolbarButton>
					<ToolbarButton className='repository-sync-button' type='button' disabled>
						Sync
					</ToolbarButton>
				</div>
			)}
		</div>
		<div className='repository-main'>
			<table className='repository-files'>
				<thead>
					<tr>
						<th>
							<Bar width='2.5rem' />
						</th>
						<th className='file-commit'>
							<Bar width='7rem' />
						</th>
						<th>
							<span className='repository-date-heading'>
								<Bar width='6rem' />
							</span>
						</th>
					</tr>
				</thead>
				<tbody>
					<FileSkeletonRows />
				</tbody>
			</table>
		</div>
		{showReadme && (
			<ReadmePanel>
				<ReadmeSkeleton />
			</ReadmePanel>
		)}
	</Skeleton>
);

const TicketToolbarSkeleton = ({ section }: { section: "board" | "backlog" }) => (
	<div className={`tasks-toolbar tasks-toolbar-${section} skeleton-controls`}>
		{section === "board" ? <BoardWeeklyLimitSkeleton /> : <Bar width='5rem' />}
		<div className='task-board-actions'>
			<Bar width='6rem' />
			<Bar width='7rem' />
		</div>
	</div>
);

export const ProjectTabSkeleton = ({
	section,
	label,
	search,
}: {
	section: ProjectSection;
	label: string;
	search: URLSearchParams;
}) => {
	if (section === "code")
		return (
			<CodeSkeleton
				label={label}
				showReadme={!search.has("file") && !search.has("view")}
				showSync={!search.has("branch") && search.get("view") !== "commit"}
			/>
		);
	return (
		<Skeleton label={label}>
			{section === "chats" && (
				<div className='project-chats' data-chat-detail={search.has("chat") || search.has("draft")}>
					<div className='project-chat-list skeleton-lines'>
						<div className='skeleton-controls'>
							<Bar width='100%' />
						</div>
						{["85%", "65%", "75%"].map((width) => (
							<div className='skeleton-chat-row' key={width}>
								<Bar width={width} />
							</div>
						))}
					</div>
					<div className='project-chat-detail skeleton-chat-detail'>
						<Bar width='12rem' />
					</div>
				</div>
			)}
			{section === "board" && (
				<div className='tasks'>
					<TicketToolbarSkeleton section={section} />
					<div className='kanban-columns'>
						{ticketStatuses.map((status) => (
							<div className='kanban-column' key={status}>
								<div className='kanban-column-heading'>
									<Bar width='5rem' />
								</div>
								<div className='ticket-card skeleton-ticket-card skeleton-lines'>
									<Bar width='35%' />
									<Bar width='83%' />
								</div>
							</div>
						))}
					</div>
				</div>
			)}
			{section === "backlog" && (
				<div className='tasks'>
					<TicketToolbarSkeleton section={section} />
					<div className='backlog-section'>
						<div className='backlog-section-header'>
							<Bar width='11rem' />
						</div>
						{["48%", "34%", "56%"].map((width) => (
							<div className='skeleton-list-row' key={width}>
								<Bar width='4rem' />
								<Bar width={width} />
								<Bar width='3rem' />
							</div>
						))}
					</div>
				</div>
			)}
			{section === "pipelines" && (
				<div className='pipelines'>
					<div className='section-heading pipeline-page-heading skeleton-controls'>
						<Bar width='10rem' />
						<Bar width='7rem' />
					</div>
					<div className='pipeline-history'>
						<div className='pipeline-history-heading'>
							<Bar width='6rem' />
						</div>
						{["55%", "72%", "63%"].map((width) => (
							<div className='pipeline-history-row' key={width}>
								<Bar width='1rem' />
								<div className='skeleton-lines'>
									<Bar width={width} />
									<Bar width='40%' />
								</div>
								<Bar width='3.5rem' />
								<Bar width='7rem' />
							</div>
						))}
					</div>
				</div>
			)}
			{section === "terminals" && (
				<>
					<div className='terminal-status'>
						<Bar width='8rem' />
					</div>
					<div className='terminal-view skeleton-lines'>
						<Bar width='12rem' />
						<Bar width='5rem' />
					</div>
				</>
			)}
		</Skeleton>
	);
};

import { ticketDiffSchema, type TicketDiff } from "@forge/contracts/tickets";
import { useEffect, useId, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { PanelSkeleton } from "../loading-skeleton.tsx";
import { ChangedFilesTree } from "../workspace/changed-files-tree.tsx";
import { FragmentRows } from "../workspace/commit-view.tsx";

const names = ["committed", "staged", "unstaged", "untracked"] as const;
type Section = (typeof names)[number];

export const TicketDiffPanel = ({ api, ticketId }: { api: IWorkspaceApi; ticketId: string }) => {
	const [result, setResult] = useState<TicketDiff | "error">();
	const [selection, setSelection] = useState<{ section: Section; path: string }>();
	const id = useId();
	const patchId = (section: Section, path: string) => `${id}-${section}-${encodeURIComponent(path)}`;
	useEffect(() => {
		const controller = new AbortController();
		let stale = false;
		void api
			.read(`tickets/${encodeURIComponent(ticketId)}/diff`, ticketDiffSchema, "GET", undefined, controller.signal)
			.then((value) => {
				if (!stale) setResult(value);
			})
			.catch(() => {
				if (!stale) setResult("error");
			});
		return () => {
			stale = true;
			controller.abort();
		};
	}, [api, ticketId]);
	if (!result) return <PanelSkeleton label='Loading diff' count={2} />;
	if (result === "error" || (result.status === "unavailable" && result.reason === "git-unavailable"))
		return <p>Comparison unavailable.</p>;
	if (result.status === "unavailable") return <p>No ticket branch available.</p>;
	const sections = names.flatMap((name) => {
		const value = result[name];
		return value && (value.status === "unavailable" || value.files.length || value.truncated)
			? [{ name, value }]
			: [];
	});
	const patches = sections.flatMap(({ name, value }) =>
		value.status === "available" ? value.files.map((file) => ({ name, file })) : [],
	);
	return (
		<>
			{!sections.length && <p>No changes to show.</p>}
			{sections.length > 0 && (
				<section aria-label='File tree'>
					<h3>File tree</h3>
					{sections.map(({ name, value }) => (
						<section key={name}>
							<h4>{name[0]!.toUpperCase() + name.slice(1)}</h4>
							{value.status === "unavailable" ? (
								<p>Section unavailable.</p>
							) : (
								<>
									{value.truncated && <p role='status'>File list incomplete.</p>}
									<ChangedFilesTree
										files={value.files.map((item) => ({
											path: item.path,
											status: item.status,
											additions: 0,
											deletions: 0,
											binary: item.preview.kind === "binary",
										}))}
										filter=''
										displayedStats={() => ""}
										selected={selection?.section === name ? selection.path : undefined}
										select={(path) => {
											setSelection({ section: name, path });
											const patch = document.getElementById(patchId(name, path));
											const panel = patch?.closest<HTMLElement>(".ticket-diff");
											if (!patch || !panel) return;
											patch.focus({ preventScroll: true });
											panel.scrollBy({
												top:
													patch.getBoundingClientRect().top
													- panel.getBoundingClientRect().top,
											});
										}}
									/>
								</>
							)}
						</section>
					))}
				</section>
			)}
			{patches.length > 0 && (
				<section aria-label='File diffs'>
					<h3>File diffs</h3>
					{patches.map(({ name, file }) => (
						<article className='ticket-diff-patch' key={patchId(name, file.path)}>
							<h4 id={patchId(name, file.path)} tabIndex={-1}>
								{file.path} <small>· {name}</small>
							</h4>
							{file.preview.kind === "binary" && <p>Binary content — no text preview.</p>}
							{file.preview.kind === "empty" && <p>No textual changes.</p>}
							{file.preview.kind === "failed" && <p>Patch unavailable.</p>}
							{file.preview.kind === "truncated" && <p role='status'>Patch incomplete.</p>}
							{(file.preview.kind === "text" || file.preview.kind === "truncated") && (
								<div className='commit-patch-scroll'>
									<table className='commit-patch unified'>
										<tbody>
											{file.preview.hunks.map((hunk, index) => (
												<FragmentRows
													key={index}
													header={hunk.header}
													lines={hunk.lines}
													split={false}
												/>
											))}
										</tbody>
									</table>
								</div>
							)}
						</article>
					))}
				</section>
			)}
		</>
	);
};

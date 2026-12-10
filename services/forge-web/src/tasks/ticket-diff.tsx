import { ticketDiffSchema, type TicketDiff } from "@forge/contracts/tickets";
import { useEffect, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { ChangedFilesTree } from "../workspace/changed-files-tree.tsx";
import { FragmentRows } from "../workspace/commit-view.tsx";

const names = ["committed", "staged", "unstaged", "untracked"] as const;
type Section = (typeof names)[number];

export const TicketDiffPanel = ({ api, ticketId }: { api: IWorkspaceApi; ticketId: string }) => {
	const [result, setResult] = useState<TicketDiff | "error">();
	const [selection, setSelection] = useState<{ section: Section; path: string }>();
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
	if (!result) return <p role='status'>Loading diff…</p>;
	if (result === "error" || (result.status === "unavailable" && result.reason === "git-unavailable"))
		return <p>Comparison unavailable.</p>;
	if (result.status === "unavailable") return <p>No ticket branch available.</p>;
	const first = names.flatMap((section) => {
		const value = result[section];
		return value?.status === "available" && value.files[0] ? [{ section, path: value.files[0].path }] : [];
	})[0];
	const active = selection ?? first;
	const section = active && result[active.section];
	const file = section?.status === "available" ? section.files.find((item) => item.path === active?.path) : undefined;
	const clean = names.every((name) => {
		const value = result[name];
		return !value || (value.status === "available" && !value.files.length && !value.truncated);
	});
	return (
		<>
			<p>{result.branch ? "Ticket branch tip vs merge base with main" : "Squash-merged commit vs its parent"}</p>
			<p>
				{result.branch ?? "main"} · {result.branch ? "tip" : "squash"} <code>{result.head.slice(0, 7)}</code> ·{" "}
				{result.branch ? "merge base" : "parent"} <code>{result.baseSha.slice(0, 7)}</code>
			</p>
			{clean && <p>No changes to show.</p>}
			<div className='ticket-diff-layout'>
				<div>
					{names.map((name) => {
						const value = result[name];
						if (!value || (value.status === "available" && !value.files.length && !value.truncated))
							return null;
						return (
							<section key={name}>
								<h3>{name[0]!.toUpperCase() + name.slice(1)}</h3>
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
											selected={active?.section === name ? active.path : undefined}
											select={(path) => setSelection({ section: name, path })}
										/>
									</>
								)}
							</section>
						);
					})}
				</div>
				{file && (
					<div className='ticket-diff-patch'>
						<h3>{file.path}</h3>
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
					</div>
				)}
			</div>
		</>
	);
};

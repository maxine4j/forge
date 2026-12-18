import {
	pipelineHistorySchema,
	pipelineRunSchema,
	type PipelineRun,
	type PipelineRunSummary,
} from "@forge/contracts/pipelines";
import { useEffect, useState } from "react";
import { Link } from "react-router";

import { ResourcePoller } from "../api/resource-poller.ts";
import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { PanelSkeleton } from "../loading-skeleton.tsx";
import { pipelineRunPath, projectPath } from "../navigation/routes.ts";
import { SectionHeader } from "../section-header.tsx";
import { useErrorState, useFailureToast, useToast } from "../toasts/toasts.tsx";
import { PipelineBuilds } from "./pipeline-builds.tsx";
import { PipelineRunDialog } from "./pipeline-run-dialog.tsx";

const active = (run: PipelineRun) => run.state === "pending" || run.state === "running";
const runDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const stateGlyph = {
	succeeded: "✓",
	failed: "×",
	pending: "·",
	running: "↻",
	skipped: "–",
	cancelled: "–",
	interrupted: "!",
};
const pageSize = 20;

function duration(run: PipelineRunSummary): string | undefined {
	if (!run.startedAt || !run.finishedAt) return;
	const seconds = Math.floor((Date.parse(run.finishedAt) - Date.parse(run.startedAt)) / 1000);
	if (!Number.isFinite(seconds) || seconds < 0) return;
	if (seconds < 60) return `${seconds}s`;
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	return hours ? `${hours}h ${minutes}m` : `${minutes}m ${seconds % 60}s`;
}

function RunStatus({ state }: { state: PipelineRunSummary["state"] }) {
	return (
		<span className={`pipeline-run-status state-${state}`} role='img' aria-label={state} title={state}>
			{stateGlyph[state]}
		</span>
	);
}

function RunBranch({ branch }: { branch: string }) {
	const { notify } = useToast();
	const copy = async () => {
		try {
			await navigator.clipboard.writeText(branch);
			notify("Branch copied.", "success");
		} catch {
			notify("Could not copy branch.");
		}
	};
	return (
		<button
			className='pipeline-branch'
			type='button'
			aria-label={`Copy branch ${branch}`}
			title={branch}
			onClick={() => void copy()}
		>
			<code>{branch}</code>
		</button>
	);
}

function RunProvider({ run }: { run: PipelineRunSummary }) {
	const remote = run.remoteRun;
	return (
		<>
			<span>{run.provider === "github-actions" ? "GitHub Actions" : "Local act"}</span>
			{remote && (
				<span>
					{" · Remote branch "}
					<code>{remote.branch}</code>
				</span>
			)}
			{remote?.runId && (
				<span>
					{" · "}
					<a href={`https://github.com/${remote.repository}/actions/runs/${remote.runId}`}>Open in GitHub</a>
				</span>
			)}
		</>
	);
}

function RunHistory({ api, base, projectSlug }: { api: IWorkspaceApi; base: string; projectSlug: string }) {
	const [offset, setOffset] = useState(0);
	const [result, setResult] = useState<{ runs: PipelineRunSummary[]; hasMore: boolean }>();
	const [error, setError] = useErrorState();
	useEffect(() => {
		const abort = new AbortController();
		void api
			.read(`${base}/pipeline-runs?offset=${offset}`, pipelineHistorySchema, "GET", undefined, abort.signal)
			.then((value) => {
				if (!abort.signal.aborted) setResult(value);
			})
			.catch((failure: Error) => {
				if (!abort.signal.aborted) setError(failure.message);
			});
		return () => abort.abort();
	}, [api, base, offset, setError]);
	const page = (next: number) => {
		setResult(undefined);
		setError("");
		setOffset(next);
	};
	const runs = result?.runs ?? [];
	return (
		<section className='pipelines' aria-label='Pipelines'>
			<SectionHeader
				title='Pipeline runs'
				actions={<PipelineRunDialog api={api} base={base} projectSlug={projectSlug} />}
			/>
			<div className='pipeline-history'>
				<div className='pipeline-history-heading'>
					<h3>Recent runs</h3>
					{runs.length > 0 && (
						<span>
							{result?.hasMore || offset > 0
								? `${offset + 1}–${offset + runs.length}`
								: `${runs.length} ${runs.length === 1 ? "run" : "runs"}`}
						</span>
					)}
				</div>
				{runs.length ? (
					<ul className='pipeline-history-list'>
						{runs.map((run) => {
							const elapsed = duration(run);
							return (
								<li className='pipeline-history-row' key={run.id}>
									<RunStatus state={run.state} />
									<div className='pipeline-run-identity'>
										<Link to={pipelineRunPath(projectSlug, run.id)}>{run.workflowName}</Link>
										<div>
											{run.event} · <code>{run.commit.slice(0, 7)}</code>
										</div>
										<div>
											<RunProvider run={run} />
											{run.requiredCheck && <> · Required merge check · {run.ticketId}</>}
										</div>
									</div>
									<RunBranch branch={run.branch} />
									<div className='pipeline-run-timing'>
										<time dateTime={run.createdAt}>{runDate.format(new Date(run.createdAt))}</time>
										{elapsed && <span>{elapsed}</span>}
									</div>
								</li>
							);
						})}
					</ul>
				) : result || error ? (
					<p className='pipeline-history-empty' role='status'>
						{error ? "Pipeline runs are unavailable." : "No pipeline runs yet."}
					</p>
				) : (
					<PanelSkeleton label='Loading runs' count={3} layout='rows' />
				)}
				{(offset > 0 || result?.hasMore) && (
					<nav className='pipeline-history-pagination' aria-label='Run history pages'>
						{offset > 0 && <button onClick={() => page(offset - pageSize)}>Newer runs</button>}
						{result?.hasMore && <button onClick={() => page(offset + pageSize)}>Older runs</button>}
					</nav>
				)}
			</div>
		</section>
	);
}

function RunPage({
	api,
	base,
	runId,
	projectSlug,
}: {
	api: IWorkspaceApi;
	base: string;
	runId: string;
	projectSlug: string;
}) {
	const [run, setRun] = useState<PipelineRun>();
	const [error, setError] = useErrorState();
	const resource = `${base}/pipeline-runs/${runId}`;
	useFailureToast(run?.failure, runId);
	useEffect(() => {
		let loaded = false;
		let interval = 2000;
		const current = new ResourcePoller(
			(signal) => api.read(resource, pipelineRunSchema, "GET", undefined, signal),
			(value) => {
				loaded = true;
				interval = value.provider === "github-actions" ? 10_000 : 2000;
				setRun(value);
				setError("");
				if (!active(value)) current.stop();
			},
			(message) => {
				setError(message);
				// A missing run or failed initial read has no established status to poll.
				if (!loaded) current.stop();
			},
			{ interval: () => interval },
		);
		current.refresh();
		return () => current.stop();
	}, [api, resource, setError]);
	return (
		<section className='pipelines'>
			<Link className='pipeline-back-link' to={projectPath(projectSlug, "pipelines")}>
				<span aria-hidden='true'>← </span>All runs
			</Link>
			{run ? (
				<section aria-label='Selected pipeline run'>
					<SectionHeader
						title={
							<>
								<RunStatus state={run.state} /> {run.workflowName}
							</>
						}
					/>
					<div className='pipeline-run-summary'>
						<RunBranch branch={run.branch} />
						<span>
							Commit <code>{run.commit}</code>
						</span>
						<span className={`pipeline-state state-${run.state}`}>{run.state}</span>
						<RunProvider run={run} />
						{run.requiredCheck && <span>Required merge check · {run.ticketId}</span>}
					</div>
					<PipelineBuilds run={run} />
				</section>
			) : error ? (
				<p role='status'>Pipeline run is unavailable.</p>
			) : (
				<PanelSkeleton label='Loading pipeline run' />
			)}
		</section>
	);
}

export function Pipelines({
	projectId,
	projectSlug,
	runId,
	api,
}: {
	projectId: string;
	projectSlug: string;
	runId: string | undefined;
	api: IWorkspaceApi;
}) {
	const base = `projects/${projectId}`;
	return runId ? (
		<RunPage key={runId} api={api} base={base} runId={runId} projectSlug={projectSlug} />
	) : (
		<RunHistory api={api} base={base} projectSlug={projectSlug} />
	);
}

import {
	pipelineBuildLogsSchema,
	type PipelineBuildLogs,
	type PipelineJob,
	type PipelineRun,
} from "@forge/contracts/pipelines";
import { useEffect, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";

const nodeWidth = 208;
const columnWidth = 264;
const rowHeight = 132;
const nodeHeight = 112;
const padding = 16;

interface BuildNode {
	index: number;
	job: PipelineJob;
	dependencies: BuildNode[];
	column: number;
	row: number;
}

function layout(jobs: PipelineJob[]): BuildNode[] {
	const byId = new Map<string, BuildNode[]>();
	const nodes = jobs.map((job, index): BuildNode => {
		const node = { job, index, dependencies: [], column: -1, row: 0 };
		byId.set(job.id, [...(byId.get(job.id) ?? []), node]);
		return node;
	});
	for (const node of nodes) {
		node.dependencies = [...new Set(node.job.needs)].flatMap((id) => byId.get(id) ?? []);
	}
	const ordered: BuildNode[] = [];
	let remaining = nodes;
	for (let column = 0; remaining.length; column++) {
		const ready = remaining.filter((node) => node.dependencies.every((dep) => dep.column >= 0));
		// Malformed dependency cycles still leave every build reachable in the last column.
		const layer = ready.length ? ready : remaining;
		layer.forEach((node, row) => Object.assign(node, { column, row }));
		ordered.push(...layer);
		remaining = remaining.filter((node) => node.column < 0);
	}
	return ordered;
}

function BuildLabel({ job }: { job: PipelineJob }) {
	const matrix = Object.entries(job.matrix)
		.map(([key, value]) => `${key}=${String(value)}`)
		.join(", ");
	return (
		<>
			<strong>{job.name}</strong>
			{matrix && <small>{matrix}</small>}
			<span className={`pipeline-state state-${job.state}`}>{job.state}</span>
		</>
	);
}

function PipelineGraph({ nodes, onSelect }: { nodes: BuildNode[]; onSelect: (index: number) => void }) {
	const x = (node: BuildNode) => padding + node.column * columnWidth;
	const y = (node: BuildNode) => padding + node.row * rowHeight;
	const width = x(nodes.at(-1)!) + nodeWidth + padding;
	const height = Math.max(...nodes.map(y)) + nodeHeight + padding;
	return (
		<section aria-label='Pipeline graph' className='pipeline-graph' tabIndex={0}>
			<div className='pipeline-graph-canvas' style={{ width, height }}>
				<svg width={width} height={height} aria-hidden='true'>
					{nodes.flatMap((node) =>
						node.dependencies
							.filter((dep) => dep.column < node.column)
							.map((dep) => {
								const start = x(dep) + nodeWidth;
								const end = x(node);
								const mid = end - (columnWidth - nodeWidth) / 2;
								return (
									<path
										key={`${dep.index}:${node.index}`}
										d={`M ${start} ${y(dep) + nodeHeight / 2} H ${mid} V ${y(node) + nodeHeight / 2} H ${end}`}
									/>
								);
							}),
					)}
				</svg>
				{nodes.map((node) => {
					const needs = [...new Set(node.dependencies.map((dep) => dep.job.name))].join(", ");
					return (
						<button
							key={node.index}
							className='pipeline-graph-build'
							style={{ left: x(node), top: y(node), width: nodeWidth, height: nodeHeight }}
							onClick={() => onSelect(node.index)}
							title={needs ? `${node.job.name} · Needs: ${needs}` : node.job.name}
						>
							<BuildLabel job={node.job} />
							{needs && <small>Needs: {needs}</small>}
						</button>
					);
				})}
			</div>
		</section>
	);
}

const stepKey = (id: string | null, phase: string) => JSON.stringify([id, phase]);
const phaseOrder = new Map([
	["Pre", 0],
	["Main", 1],
	["Post", 2],
]);

function BuildDetails({
	run,
	index,
	api,
	base,
}: {
	run: PipelineRun;
	index: number;
	api: IWorkspaceApi;
	base: string;
}) {
	const [logs, setLogs] = useState<PipelineBuildLogs>();
	const [failed, setFailed] = useState(false);
	const active = run.state === "pending" || run.state === "running";
	useEffect(() => {
		if (active) return;
		const abort = new AbortController();
		void api
			.read(
				`${base}/pipeline-runs/${run.id}/builds/${index}/logs`,
				pipelineBuildLogsSchema,
				"GET",
				undefined,
				abort.signal,
			)
			.then(setLogs)
			.catch(() => {
				if (!abort.signal.aborted) setFailed(true);
			});
		return () => abort.abort();
	}, [api, base, index, run.id, active]);
	const job = run.jobs[index]!;
	const steps = [...job.steps].sort(
		(a, b) => (phaseOrder.get(a.phase) ?? 1) - (phaseOrder.get(b.phase) ?? 1) || a.order - b.order,
	);
	const output = new Map<string, string[]>();
	for (const line of logs?.lines ?? []) {
		const key = stepKey(line.stepId, line.phase);
		const lines = output.get(key);
		if (lines) lines.push(line.text);
		else output.set(key, [line.text]);
	}
	const jobOutput = output.get(stepKey(null, ""));
	const unavailable = failed || logs?.available === false;
	const emptyLog = active
		? "Logs are available after the run finishes."
		: logs
			? "No output recorded."
			: "Loading logs…";
	return (
		<section aria-label='Build details' className='pipeline-build-details'>
			<h4>{job.name}</h4>
			<p className={`pipeline-state state-${job.state}`}>{job.state}</p>
			{logs?.truncated && <p>Log output was truncated.</p>}
			{jobOutput && (
				<details>
					<summary>Build output</summary>
					<pre>{jobOutput.join("\n")}</pre>
				</details>
			)}
			{steps.length === 0 && <p>No steps recorded.</p>}
			{unavailable && <p role='status'>Build logs are unavailable.</p>}
			{!unavailable && !steps.length && !jobOutput && <p>{emptyLog}</p>}
			<ol>
				{steps.map((step) => (
					<li key={stepKey(step.id, step.phase)}>
						<details>
							<summary>
								<span className={`pipeline-state state-${step.state}`}>{step.state}</span>
								{" · "}
								{step.name}
								{step.phase && step.phase !== "Main" && ` · ${step.phase}`}
							</summary>
							{!unavailable && (
								<pre>{output.get(stepKey(step.id, step.phase))?.join("\n") ?? emptyLog}</pre>
							)}
						</details>
					</li>
				))}
			</ol>
		</section>
	);
}

export function PipelineBuilds({ run, api, base }: { run: PipelineRun; api: IWorkspaceApi; base: string }) {
	const [index, setIndex] = useState<number>();
	const nodes = layout(run.jobs);
	if (!nodes.length) return <p>No builds recorded.</p>;
	if (index === undefined || !run.jobs[index]) {
		return (
			<>
				{run.jobs.every((job) => job.needs === undefined) && (
					<p>Dependencies were not recorded for this run.</p>
				)}
				<PipelineGraph nodes={nodes} onSelect={setIndex} />
			</>
		);
	}
	return (
		<>
			<button onClick={() => setIndex(undefined)}>Back to graph</button>
			<div className='pipeline-build-layout'>
				<nav aria-label='Builds' className='pipeline-build-list'>
					{nodes.map((node) => (
						<button
							key={node.index}
							aria-current={node.index === index ? "true" : undefined}
							onClick={() => setIndex(node.index)}
						>
							<BuildLabel job={node.job} />
						</button>
					))}
				</nav>
				<BuildDetails key={index} run={run} index={index} base={base} api={api} />
			</div>
		</>
	);
}

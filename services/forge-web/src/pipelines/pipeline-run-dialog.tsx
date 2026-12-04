import { repositoryBranchesSchema } from "@forge/contracts";
import { pipelineDiscoverySchema, pipelineRunSchema, type PipelineDiscovery } from "@forge/contracts/pipelines";
import { forgeSettingsSchema, type ForgeSettings } from "@forge/contracts/settings";
import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption } from "../dropdown.tsx";
import { pipelineRunPath } from "../navigation/routes.ts";
import { useErrorState, useFailureToast } from "../toasts/toasts.tsx";

const eventDefault = (events: string[]) =>
	events.includes("workflow_dispatch") ? "workflow_dispatch" : events.includes("push") ? "push" : (events[0] ?? "");

export function PipelineRunDialog({
	api,
	base,
	projectSlug,
}: {
	api: IWorkspaceApi;
	base: string;
	projectSlug: string;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const submission = useRef<AbortController | undefined>(undefined);
	const navigate = useNavigate();
	const [open, setOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [branch, setBranch] = useState("main");
	const [branches, setBranches] = useState<string[]>([]);
	const [provider, setProvider] = useState<ForgeSettings["ciProvider"]>();
	const [discovery, setDiscovery] = useState<PipelineDiscovery>();
	const [path, setPath] = useState("");
	const [event, setEvent] = useState("");
	const [, setError] = useErrorState();
	const workflow = discovery?.workflows.find((workflow) => workflow.path === path);
	const remote = provider?.kind === "github-actions";
	useFailureToast(open ? workflow?.messages.join(" ") : undefined);
	useEffect(() => () => submission.current?.abort(), []);

	useEffect(() => {
		if (!open) return;
		const abort = new AbortController();
		void api
			.read("settings", forgeSettingsSchema, "GET", undefined, abort.signal)
			.then(({ ciProvider }) => {
				if (!abort.signal.aborted) setProvider(ciProvider);
			})
			.catch((error: Error) => {
				if (!abort.signal.aborted) setError(error.message);
			});
		void api
			.read(`${base}/repository/branches`, repositoryBranchesSchema, "GET", undefined, abort.signal)
			.then((values) => {
				if (!abort.signal.aborted) setBranches(values.map((value) => value.name));
			})
			.catch((error: Error) => {
				if (!abort.signal.aborted) setError(error.message);
			});
		return () => abort.abort();
	}, [api, base, open, setError]);

	useEffect(() => {
		if (!open) return;
		const abort = new AbortController();
		void api
			.read(
				`${base}/pipelines?branch=${encodeURIComponent(branch)}`,
				pipelineDiscoverySchema,
				"GET",
				undefined,
				abort.signal,
			)
			.then((value) => {
				if (abort.signal.aborted) return;
				setDiscovery(value);
				setPath(value.workflows[0]?.path ?? "");
				setEvent(eventDefault(value.workflows[0]?.events ?? []));
			})
			.catch((error: Error) => {
				if (!abort.signal.aborted) setError(error.message);
			});
		return () => abort.abort();
	}, [api, base, branch, open, setError]);

	const unavailable =
		!provider
		|| !workflow
		|| !event
		|| (remote && event !== "push")
		|| workflow.messages.some(
			(message) => event === "workflow_dispatch" || !message.startsWith("workflow_dispatch requires"),
		);
	const submit = async () => {
		if (submission.current || unavailable) return;
		const request = new AbortController();
		submission.current = request;
		setBusy(true);
		setError("");
		try {
			const run = await api.read(
				`${base}/pipeline-runs`,
				pipelineRunSchema,
				"POST",
				{ branch, workflowPath: path, event },
				request.signal,
			);
			if (request.signal.aborted) return;
			dialog.current?.close();
			void navigate(pipelineRunPath(projectSlug, run.id));
		} catch (error) {
			if (!request.signal.aborted && error instanceof Error) setError(error.message);
		} finally {
			submission.current = undefined;
			if (!request.signal.aborted) setBusy(false);
		}
	};

	return (
		<>
			<button
				className='primary pipeline-run'
				aria-haspopup='dialog'
				onClick={() => {
					setBranch("main");
					setProvider(undefined);
					setDiscovery(undefined);
					setPath("");
					setEvent("");
					setOpen(true);
					dialog.current?.showModal();
				}}
			>
				Run
			</button>
			<dialog
				ref={dialog}
				className='ticket-dialog pipeline-run-dialog'
				aria-labelledby='pipeline-run-dialog-heading'
				onClose={() => setOpen(false)}
				onCancel={(event) => {
					if (submission.current) event.preventDefault();
				}}
			>
				<h2 id='pipeline-run-dialog-heading'>Run pipeline</h2>
				<form
					onSubmit={(event) => {
						event.preventDefault();
						void submit();
					}}
				>
					<p>
						{remote ? (
							<>
								Provider: GitHub Actions · <code>{provider.repository}</code>
							</>
						) : provider ? (
							"Provider: Local act"
						) : (
							"Loading CI provider…"
						)}
					</p>
					<label>
						Branch
						<Dropdown
							aria-label='Branch'
							value={branch}
							disabled={busy}
							onChange={(value) => {
								setDiscovery(undefined);
								setPath("");
								setEvent("");
								setError("");
								setBranch(value);
							}}
						>
							<DropdownOption value='main'>main</DropdownOption>
							{branches
								.filter((value) => value !== "main")
								.map((value) => (
									<DropdownOption key={value}>{value}</DropdownOption>
								))}
						</Dropdown>
					</label>
					<label>
						Pipeline
						<Dropdown
							aria-label='Pipeline'
							value={path}
							disabled={busy || !discovery?.workflows.length}
							onChange={(value) => {
								setPath(value);
								setEvent(
									eventDefault(
										discovery?.workflows.find((candidate) => candidate.path === value)?.events
											?? [],
									),
								);
							}}
						>
							<DropdownOption value=''>Select pipeline</DropdownOption>
							{discovery?.workflows.map((candidate) => (
								<DropdownOption key={candidate.path} value={candidate.path}>
									{candidate.name} ({candidate.path.split("/").at(-1)})
								</DropdownOption>
							))}
						</Dropdown>
					</label>
					<label>
						Event
						<Dropdown
							aria-label='Event'
							value={remote ? "push" : event}
							disabled={busy || remote || !workflow?.events.length}
							onChange={setEvent}
						>
							{(remote ? ["push"] : workflow?.events)?.map((value) => (
								<DropdownOption key={value}>{value}</DropdownOption>
							))}
						</Dropdown>
					</label>
					{remote && (
						<>
							<p>
								GitHub evaluates push filters against the generated branch and may start other eligible
								workflows.
							</p>
							{workflow && !workflow.events.includes("push") && (
								<p>This workflow does not declare push.</p>
							)}
						</>
					)}
					{discovery?.workflows.length === 0 && <p>No workflows found on this branch.</p>}
					<div className='ticket-dialog-actions'>
						<button type='button' disabled={busy} onClick={() => dialog.current?.close()}>
							Cancel
						</button>
						<button className='primary pipeline-run' type='submit' disabled={busy || unavailable}>
							{busy ? "Starting…" : "Run"}
						</button>
					</div>
				</form>
			</dialog>
		</>
	);
}

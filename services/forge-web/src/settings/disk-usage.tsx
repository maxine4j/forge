import { dockerOperationSchema, type DockerOperation } from "@forge/contracts/docker";
import {
	diskCleanupResultSchema,
	diskUsageSchema,
	type DiskCleanup,
	type DiskEntry,
	type DiskUsage,
} from "@forge/contracts/settings";
import { useEffect, useRef, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { LoadingSpinner } from "../loading-skeleton.tsx";
import { useModalDialog } from "../navigation/controller.tsx";
import { SectionHeader } from "../section-header.tsx";

type Confirmation = { title: string; warning: string } & (
	| { cleanup: DiskCleanup }
	| { docker: "prune" | "prune-volumes" | "reset" }
);
const statuses: Record<DiskEntry["status"], string> = {
	"in-use": "In use",
	ready: "Ready",
	failed: "Failed",
	orphaned: "Orphaned",
	archived: "Archived",
	idle: "Unused",
	shared: "Shared cache",
	protected: "Protected",
};
const groups = [
	{ kind: "artifact", title: "Pipeline artifacts" },
	{ kind: "worktree", title: "Worktrees" },
	{ kind: "cache", title: "Development caches" },
	{ kind: "data", title: "Persistent application data" },
] as const;

const formatBytes = (bytes: number | null) => {
	if (bytes === null) return "Unavailable";
	const units = ["B", "KiB", "MiB", "GiB", "TiB"];
	const unit = bytes < 1024 ? 0 : Math.min(Math.floor(Math.log2(bytes) / 10), units.length - 1);
	return `${(bytes / 1024 ** unit).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${units.at(unit)}`;
};
const total = (entries: DiskEntry[]) => {
	const bytes = entries.reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
	return entries.some((entry) => entry.bytes === null) ? `${formatBytes(bytes)} measured` : formatBytes(bytes);
};
const message = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);
const operationText = (operation: DockerOperation) => {
	if (operation.target === "reset")
		return operation.status === "running"
			? operation.progress
			: operation.status === "completed"
				? operation.reclaimedBytes === null || operation.reclaimedBytes === undefined
					? "Docker storage reset completed. Reclaimed storage could not be measured."
					: `Docker storage reset completed. Reclaimed ${formatBytes(operation.reclaimedBytes)}.`
				: `Docker storage reset failed. ${operation.failures.join(". ")}.`;
	return operation.status === "running"
		? operation.progress
		: operation.status === "completed"
			? "Docker prune completed."
			: `Docker prune was incomplete. ${operation.failures.join(". ")}.`;
};

export const DiskUsageSettings = ({ api }: { api: IWorkspaceApi }) => {
	const [usage, setUsage] = useState<DiskUsage>();
	const [revision, setRevision] = useState(0);
	const [scanError, setScanError] = useState("");
	const [confirmation, setConfirmation] = useState<Confirmation>();
	const [busy, setBusy] = useState(false);
	const [feedback, setFeedback] = useState("");
	const [operation, setOperation] = useState<DockerOperation>();
	const dialog = useRef<HTMLDialogElement>(null);
	useModalDialog(dialog, confirmation !== undefined);

	useEffect(() => {
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const reload = () => {
			if (document.visibilityState === "visible") setRevision((value) => value + 1);
		};
		void api
			.read("settings/disk-usage", diskUsageSchema, "GET", undefined, controller.signal)
			.then(
				(value) => {
					if (controller.signal.aborted) return;
					setUsage(value);
					setScanError("");
				},
				(error: unknown) => {
					if (!controller.signal.aborted) setScanError(message(error, "Could not measure disk usage."));
				},
			)
			.finally(() => {
				if (!controller.signal.aborted) timer = setTimeout(reload, 60_000);
			});
		document.addEventListener("visibilitychange", reload);
		return () => {
			controller.abort();
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", reload);
		};
	}, [api, revision]);

	useEffect(() => {
		if (operation?.status !== "running") return;
		const controller = new AbortController();
		const timer = setTimeout(() => {
			void api
				.read(
					`board/docker/operations/${operation.id}`,
					dockerOperationSchema,
					"GET",
					undefined,
					controller.signal,
				)
				.then(
					(result) => {
						if (controller.signal.aborted) return;
						setOperation(result);
						if (result.status !== "running") setRevision((value) => value + 1);
					},
					(error: unknown) => {
						if (controller.signal.aborted) return;
						setOperation(undefined);
						setRevision((value) => value + 1);
						setFeedback(message(error, "Docker operation status is unavailable."));
					},
				);
		}, 1500);
		return () => {
			clearTimeout(timer);
			controller.abort();
		};
	}, [api, operation]);

	const apply = async (action: Confirmation) => {
		setConfirmation(undefined);
		setFeedback("");
		setBusy(true);
		try {
			if ("docker" in action) {
				if (action.docker === "reset") {
					setOperation(await api.read("settings/disk-usage/docker-reset", dockerOperationSchema, "POST", {}));
					return;
				}
				setOperation(
					await api.read("settings/disk-usage/docker-prune", dockerOperationSchema, "POST", {
						target: action.docker,
					}),
				);
				return;
			}
			const result = await api.read(
				"settings/disk-usage/cleanup",
				diskCleanupResultSchema,
				"POST",
				action.cleanup,
			);
			setFeedback(
				[
					`${result.removed} removed.`,
					result.skipped ? `${result.skipped} skipped because they are in use or no longer eligible.` : "",
					result.failures.length ? `Could not remove ${result.failures.join(", ")}.` : "",
				]
					.filter(Boolean)
					.join(" "),
			);
			setRevision((value) => value + 1);
		} catch (error) {
			const reset = "docker" in action && action.docker === "reset";
			if (reset) setRevision((value) => value + 1);
			setFeedback(message(error, reset ? "Docker storage reset failed." : "Disk cleanup failed."));
		} finally {
			setBusy(false);
		}
	};
	const cleaning = busy || operation?.status === "running";
	const eligible =
		usage?.entries.filter((entry) => entry.canDelete && (entry.kind === "worktree" || entry.kind === "artifact"))
		?? [];
	const confirmBulk = (mode: "unused" | "orphaned") => {
		const count =
			mode === "unused" ? eligible.length : eligible.filter((entry) => entry.status === "orphaned").length;
		setConfirmation({
			title:
				mode === "unused"
					? "Delete all unused artifacts and worktrees?"
					: "Delete all orphaned artifacts and worktrees?",
			warning: `${count} currently eligible. This permanently removes pipeline files and local checkout changes. Git branches and saved run history are kept. Eligibility is checked again before deletion.`,
			cleanup: { mode },
		});
	};
	const confirmEntry = (entry: DiskEntry) => {
		if (entry.kind === "data") return;
		const warning = {
			artifact: "This permanently removes pipeline files, including diagnostics. Saved run history is kept.",
			worktree:
				"This permanently removes the checkout, including uncommitted, untracked and ignored files. The Git branch is kept.",
			cache: "Tools may need to download these files again. Finish any jobs outside Forge that rely on this cache.",
		}[entry.kind];
		setConfirmation({
			title: `Delete ${entry.label}?`,
			warning,
			cleanup: { mode: "item", target: { kind: entry.kind, id: entry.id } },
		});
	};

	return (
		<section className='disk-usage' aria-labelledby='disk-usage-heading'>
			<SectionHeader id='disk-usage-heading' title='Disk usage' />
			{!usage && !scanError && (
				<p className='loading-spinner-row' role='status'>
					<LoadingSpinner />
					<span>Measuring disk usage…</span>
				</p>
			)}
			{scanError && <p role='alert'>{scanError}</p>}
			{feedback && <p role='status'>{feedback}</p>}
			{usage && (
				<>
					<p>
						{usage.filesystem
							&& `${formatBytes(usage.filesystem.available)} available of ${formatBytes(usage.filesystem.total)} on Forge’s data filesystem. `}
						Listed Forge data totals {total(usage.entries)}. Shared files can count toward more than one
						item.
					</p>
					{!usage.mountCheckAvailable && <p>Cleanup is paused while Forge checks Docker bind mounts.</p>}
					<div className='disk-actions'>
						<button
							type='button'
							disabled={cleaning || !eligible.length}
							onClick={() => confirmBulk("unused")}
						>
							Delete all unused
						</button>
						<button
							type='button'
							disabled={cleaning || !eligible.some((entry) => entry.status === "orphaned")}
							onClick={() => confirmBulk("orphaned")}
						>
							Delete orphaned
						</button>
					</div>
					{groups.map(({ kind, title }) => {
						const rows = usage.entries
							.filter((entry) => entry.kind === kind)
							.sort((a, b) => (b.bytes ?? 0) - (a.bytes ?? 0));
						return (
							<details key={kind} open={kind === "artifact" || kind === "worktree" ? true : undefined}>
								<summary>
									{title} · {total(rows)}
								</summary>
								{kind === "worktree" && (
									<p>
										Ready worktrees and checkouts used by Forge are protected. Archived, failed and
										orphaned checkouts require verifiable Git ownership.
									</p>
								)}
								{rows.length === 0 ? (
									<p>No {title.toLowerCase()} found.</p>
								) : (
									<ul className='disk-items'>
										{rows.map((entry) => (
											<li key={entry.id}>
												<span className='disk-item-label'>{entry.label}</span>
												<span>{formatBytes(entry.bytes)}</span>
												<span>{statuses[entry.status]}</span>
												{entry.kind !== "data" && (
													<button
														type='button'
														aria-label={`Delete ${entry.label}`}
														disabled={cleaning || !entry.canDelete}
														onClick={() => confirmEntry(entry)}
													>
														Delete
													</button>
												)}
											</li>
										))}
									</ul>
								)}
							</details>
						);
					})}
					<details open>
						<summary>Forge Docker storage</summary>
						{usage.docker ? (
							<ul className='disk-items'>
								{usage.docker.map((row) => (
									<li key={row.type}>
										<span className='disk-item-label'>{row.type}</span>
										<span>{row.size}</span>
										<span>
											{row.active} of {row.total} active · {row.reclaimable} reclaimable
										</span>
									</li>
								))}
							</ul>
						) : (
							<p>Forge Docker usage is unavailable.</p>
						)}
						<div className='disk-actions'>
							<button
								type='button'
								disabled={!usage.docker || usage.pipelineBusy || cleaning}
								onClick={() =>
									setConfirmation({
										title: "Run docker system prune -a?",
										warning:
											"This removes stopped containers, unused images and networks, and build cache from Forge’s Docker daemon. Running containers and volumes are kept.",
										docker: "prune",
									})
								}
							>
								Prune unused Docker resources
							</button>
							<button
								type='button'
								disabled={!usage.docker || usage.pipelineBusy || cleaning}
								onClick={() =>
									setConfirmation({
										title: "Delete unused Docker volumes?",
										warning:
											"This permanently deletes unused named and anonymous volumes from Forge’s Docker daemon. Anything saved only in those volumes will be lost.",
										docker: "prune-volumes",
									})
								}
							>
								Prune unused Docker volumes
							</button>
							<button
								type='button'
								disabled={cleaning || usage.pipelineBusy || usage.dockerResetSupported !== true}
								onClick={() =>
									setConfirmation({
										title: "Reset Docker storage?",
										warning:
											"This permanently removes all nested Docker images, containers, volumes, and build cache. Running nested containers will be interrupted.",
										docker: "reset",
									})
								}
							>
								Reset Docker storage
							</button>
						</div>
						{usage.pipelineBusy && <p>Docker prune is available when the pipeline finishes.</p>}
						{usage.dockerResetSupported !== true && (
							<p>Docker storage reset is unavailable in this deployment.</p>
						)}
						{operation && <p role='status'>{operationText(operation)}</p>}
						<p>
							Host Docker logs and host images are managed outside Forge. Their usage is unavailable here.
						</p>
					</details>
				</>
			)}
			<dialog
				ref={dialog}
				className='ticket-dialog ticket-archive-dialog'
				aria-labelledby='disk-confirm-title'
				aria-describedby='disk-confirm-warning'
				onCancel={(event) => {
					event.preventDefault();
					setConfirmation(undefined);
				}}
			>
				{confirmation && (
					<>
						<h3 id='disk-confirm-title'>{confirmation.title}</h3>
						<p id='disk-confirm-warning'>{confirmation.warning}</p>
						<div className='ticket-dialog-actions'>
							<button type='button' autoFocus onClick={() => setConfirmation(undefined)}>
								Cancel
							</button>
							<button type='button' className='danger' onClick={() => void apply(confirmation)}>
								{"docker" in confirmation
									? confirmation.docker === "reset"
										? "Reset"
										: "Prune"
									: "Delete"}
							</button>
						</div>
					</>
				)}
			</dialog>
		</section>
	);
};

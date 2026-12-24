import {
	upstreamSyncResultSchema,
	upstreamSyncStatusSchema,
	upstreamRecoveryStatusSchema,
	repositoryBranchesSchema,
	repositoryTreeSchema,
	repositoryTreeMetadataSchema,
	repositoryFileSchema,
	repositoryHistorySchema,
	repositoryCommitResultSchema,
	type UpstreamSyncStatus,
	type UpstreamRecoveryStatus,
	type RepositoryBranch,
	type RepositoryTree,
	type RepositoryCommit,
	type RepositoryFile,
	type RepositoryHistory,
} from "@forge/contracts";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useNavigate } from "react-router";

import { ResourcePoller } from "../api/resource-poller.ts";
import { UpstreamConflictError, type IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption, DropdownSurface } from "../dropdown.tsx";
import { LoadingStatus } from "../loading-skeleton.tsx";
import { resolveRoute } from "../navigation/routes.ts";
import { useErrorState, useToast, useFailureToast } from "../toasts/toasts.tsx";
import { ToolbarButton } from "../toolbar-button.tsx";
import { CommitView } from "./commit-view.tsx";
import { Editor } from "./editor.tsx";
import { FileIcon } from "./file-icon.tsx";
import { CodeSkeleton, FileSkeletonRows, ReadmePanel, ReadmeSkeleton } from "./project-skeleton.tsx";
import { RepositoryFileTree } from "./repository-file-tree.tsx";
import { recoveryActive, recoveryOutcome, UpstreamRecoveryDialog } from "./upstream-recovery-dialog.tsx";

const ChangedAt = ({ date }: { date?: string }) =>
	date ? (
		<time dateTime={date}>
			{new Date(date).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" })}
		</time>
	) : (
		<span>—</span>
	);

const Readme = ({ content }: { content: string }) => (
	<div className='readme-content'>
		{content.split(/\n\s*\n/u).map((block, index) => {
			if (block.startsWith("# ")) return <h1 key={index}>{block.slice(2)}</h1>;
			if (block.startsWith("## ")) return <h2 key={index}>{block.slice(3)}</h2>;
			if (block.startsWith("### ")) return <h3 key={index}>{block.slice(4)}</h3>;
			if (block.startsWith("```"))
				return (
					<pre key={index}>
						<code>{block.replace(/^```[^\n]*\n/u, "").replace(/\n```$/u, "")}</code>
					</pre>
				);
			return <p key={index}>{block}</p>;
		})}
	</div>
);

interface Draft {
	original?: string;
	content: string;
}

const BranchBrowser = ({
	root,
	codePath,
	repositoryName,
	branch,
	api,
	dirtyChange,
	branchControl,
	search,
	syncVisible,
	syncBlocked,
	onSynced,
	refreshVersion,
	syncInProgress,
	onSyncingChange,
}: {
	branchControl: ReactNode;
	root: string;
	codePath: string;
	repositoryName: string;
	branch: string;
	api: IWorkspaceApi;
	dirtyChange: (branch: string, dirty: boolean) => void;
	search?: string;
	syncVisible: boolean;
	syncBlocked: boolean;
	onSynced: (branch: string) => void;
	refreshVersion: number;
	syncInProgress: boolean;
	onSyncingChange: (syncing: boolean) => void;
}) => {
	const navigate = useNavigate();
	const [retainedSearch, setRetainedSearch] = useState("");
	const selection = new URLSearchParams(search ?? retainedSearch);
	const path = selection.get("path") ?? "";
	const active = selection.get("file") ?? "";
	const showingHistory = selection.get("view") === "history";
	const commitLink = (sha: string) => {
		const query = new URLSearchParams(selection);
		query.set("branch", branch);
		query.set("view", "commit");
		query.set("sha", sha);
		return `${codePath}?${query}`;
	};
	if (search !== undefined && retainedSearch !== search) setRetainedSearch(search);
	const navigateCode = (directory: string, file = "", history = false) => {
		const query = new URLSearchParams({ branch });
		if (directory) query.set("path", directory);
		if (file) query.set("file", file);
		if (history) query.set("view", "history");
		if (`?${query}` === search) return;
		void navigate(`${codePath}?${query}`);
	};
	const editorId = useId();
	const [tree, setTree] = useState<RepositoryTree>();
	const [lastCommits, setLastCommits] = useState<{
		head: string;
		path: string;
		values: Map<string, RepositoryCommit | null>;
	}>();
	const [lastCommitsFailed, setLastCommitsFailed] = useState<{ head: string; path: string } | undefined>(undefined);
	const [baseHead, setBaseHead] = useState("");
	const [drafts, setDrafts] = useState<Record<string, Draft>>({});
	const [readmeResult, setReadmeResult] = useState<{ key: string; file?: RepositoryFile; error?: string }>();
	const [history, setHistory] = useState<RepositoryHistory>();
	const [busy, setBusy] = useState(false);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useErrorState();
	const [message, setMessage] = useState("");
	const [revision, setRevision] = useState(0);
	const { notify } = useToast();
	const [syncStatus, setSyncStatus] = useState<UpstreamSyncStatus>();
	const [syncing, setSyncing] = useState(false);
	const [recovery, setRecovery] = useState<UpstreamRecoveryStatus | null>(null);
	const recoveryPollingActive = useRef(false);
	const refreshRecovery = useRef<() => void>(undefined);
	const [recoveryOpen, setRecoveryOpen] = useState(false);
	const [confirmingRecovery, setConfirmingRecovery] = useState(false);
	const reportedRecovery = useRef<string>(undefined);
	const syncButton = useRef<HTMLButtonElement>(null);
	const forceSyncDialog = useRef<HTMLDialogElement>(null);
	const closeFileDialog = useRef<HTMLDialogElement>(null);
	const closedActiveFile = useRef("");
	const [closingFile, setClosingFile] = useState("");
	const forceSyncDialogId = useId();
	const driftUnavailable = useRef(false);
	const [seenRefresh, setSeenRefresh] = useState(refreshVersion);
	if (seenRefresh !== refreshVersion) {
		setSeenRefresh(refreshVersion);
		if (!Object.values(drafts).some((draft) => draft.original !== draft.content)) {
			setDrafts({});
			setBaseHead("");
		}
		setRevision((value) => value + 1);
	}
	const reportError = useCallback(
		(message: string) => {
			setError(message);
		},
		[setError],
	);
	const readyDrift = syncStatus?.state === "ready" ? syncStatus : undefined;
	const changed = Object.entries(drafts).filter(([, draft]) => draft.original !== draft.content);
	const dirty = changed.length > 0;
	const disabled = busy || loading || syncing || syncInProgress;
	const syncDisabled = disabled || dirty || syncBlocked;
	const resolving = confirmingRecovery || recoveryActive(recovery);
	const observeRecovery = useCallback((status: UpstreamRecoveryStatus | null) => {
		recoveryPollingActive.current = recoveryActive(status);
		setRecovery(status);
	}, []);
	const draft = drafts[active];
	const breadcrumbPath = active && !showingHistory ? active.split("/").slice(0, -1).join("/") : path;
	const entries = [...(tree?.entries ?? [])].sort((a, b) =>
		a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "directory" ? -1 : 1,
	);
	const readmePath = entries.find(
		(entry) => entry.kind === "file" && /^readme(?:\.(?:md|markdown|txt))?$/iu.test(entry.name),
	)?.path;
	const readmeKey = `${revision}:${readmePath ?? ""}`;
	const readme = readmeResult?.key === readmeKey ? readmeResult.file : undefined;
	const readmeError = readmeResult?.key === readmeKey ? readmeResult.error : undefined;
	const loadingFiles = loading && !tree;
	// Enrichment stays optional: rows, navigation, README and history never wait on it.
	const commitFor = (entryPath: string): RepositoryCommit | null | undefined =>
		lastCommits && tree && lastCommits.head === tree.head && lastCommits.path === tree.path
			? lastCommits.values.get(entryPath)
			: undefined;
	const enrichmentFailed =
		!!lastCommitsFailed && !!tree && lastCommitsFailed.head === tree.head && lastCommitsFailed.path === tree.path;
	const loadingReadme = !readme && !readmeError && (loadingFiles || !!readmePath);
	useFailureToast(readmeError);
	const loadTree = useCallback(
		(directory: string) =>
			api.read(
				`${root}/tree?branch=${encodeURIComponent(branch)}&path=${encodeURIComponent(directory)}`,
				repositoryTreeSchema,
			),
		[api, root, branch],
	);
	useEffect(() => {
		dirtyChange(branch, dirty);
	}, [dirtyChange, branch, dirty]);
	useEffect(() => {
		if (!syncVisible || syncing || confirmingRecovery) return;
		const poller = new ResourcePoller(
			(signal) =>
				api.read(`${root}/upstream-sync/recovery`, upstreamRecoveryStatusSchema, "GET", undefined, signal),
			observeRecovery,
			() => {}, // Keep the last observed state when a status read fails.
			{ interval: () => (recoveryPollingActive.current && !document.hidden ? 3000 : false) },
		);
		const refresh = () => {
			if (!document.hidden) poller.refresh();
		};
		refreshRecovery.current = refresh;
		document.addEventListener("visibilitychange", refresh);
		refresh();
		return () => {
			refreshRecovery.current = undefined;
			document.removeEventListener("visibilitychange", refresh);
			poller.stop();
		};
	}, [api, root, syncVisible, syncing, confirmingRecovery, observeRecovery]);
	useEffect(() => {
		if (!syncVisible || !recovery || reportedRecovery.current === recovery.id) return;
		const outcome = recoveryOutcome(recovery);
		if (!outcome || (recovery.phase === "stale" && !recovery.threadId)) return;
		reportedRecovery.current = recovery.id;
		if (!recoveryOpen) notify(outcome, recovery.phase === "synced" ? "success" : undefined);
		if (["synced", "partial", "publication-uncertain", "stale"].includes(recovery.phase)) {
			onSynced(recovery.branch);
		}
	}, [recovery, recoveryOpen, syncVisible, notify, onSynced]);
	useEffect(() => {
		if (!syncVisible || syncing) return;
		let cancelled = false;
		let checking = false;
		let unconfigured = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const updateStatus = (status: UpstreamSyncStatus) => {
			if (cancelled) return;
			setSyncStatus(status);
			if (status.state === "unavailable" && !driftUnavailable.current) {
				notify("Upstream drift unavailable.");
			}
			driftUnavailable.current = status.state === "unavailable";
		};
		const check = async () => {
			if (cancelled || checking || unconfigured || document.hidden) return;
			clearTimeout(timer);
			checking = true;
			try {
				const status = await api.read(`${root}/upstream-sync`, upstreamSyncStatusSchema);
				updateStatus(status);
				unconfigured = status.state === "unconfigured";
			} catch {
				updateStatus({ state: "unavailable" });
			} finally {
				checking = false;
				if (!cancelled && !unconfigured) timer = setTimeout(() => void check(), 90_000);
			}
		};
		const onVisibility = () => void check();
		document.addEventListener("visibilitychange", onVisibility);
		void check();
		return () => {
			cancelled = true;
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [api, root, revision, syncing, syncVisible, notify, recovery?.phase]);
	useEffect(() => {
		let cancelled = false;
		void loadTree(path)
			.then((value) => {
				if (cancelled) return;
				setTree(value);
				setBaseHead((current) => current || value.head);
			})
			.catch(() => {
				if (!cancelled) reportError("Files unavailable. Retry loading files.");
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [loadTree, path, revision, reportError]);
	useEffect(() => {
		if (!tree || !tree.entries.length || showingHistory) return;
		const controller = new AbortController();
		void api
			.read(
				`${root}/tree-metadata?head=${tree.head}&path=${encodeURIComponent(tree.path)}`,
				repositoryTreeMetadataSchema,
				"GET",
				undefined,
				controller.signal,
			)
			.then((value) => {
				if (controller.signal.aborted) return;
				// Merge by full path only when the response matches the current listing.
				if (value.head !== tree.head || value.path !== tree.path) return;
				setLastCommits({
					head: value.head,
					path: value.path,
					values: new Map(value.entries.map((entry) => [entry.path, entry.lastCommit])),
				});
				setLastCommitsFailed((current) =>
					current?.head === value.head && current.path === value.path ? undefined : current,
				);
			})
			.catch(() => {
				if (!controller.signal.aborted) setLastCommitsFailed({ head: tree.head, path: tree.path });
			});
		return () => {
			controller.abort();
		};
	}, [api, root, tree, showingHistory]);
	useEffect(() => {
		let cancelled = false;
		if (readmePath)
			void api
				.read(
					`${root}/file?branch=${encodeURIComponent(branch)}&path=${encodeURIComponent(readmePath)}`,
					repositoryFileSchema,
				)
				.then((value) => {
					if (!cancelled) setReadmeResult({ key: readmeKey, file: value });
				})
				.catch(() => {
					if (!cancelled)
						setReadmeResult({
							key: readmeKey,
							error: "README preview unavailable. Open the file to inspect it.",
						});
				});
		return () => {
			cancelled = true;
		};
	}, [api, root, branch, readmePath, readmeKey]);
	const run = async (action: () => Promise<void>) => {
		setBusy(true);
		setError("");
		try {
			await action();
		} catch (failure) {
			reportError(failure instanceof Error ? failure.message : "Operation failed");
		} finally {
			setBusy(false);
		}
	};
	useEffect(() => {
		if (closedActiveFile.current && closedActiveFile.current !== active) closedActiveFile.current = "";
		if (closedActiveFile.current === active && active) return;
		if (!active || Object.hasOwn(drafts, active) || showingHistory) return;
		let cancelled = false;
		void api
			.read(
				`${root}/file?branch=${encodeURIComponent(branch)}&path=${encodeURIComponent(active)}`,
				repositoryFileSchema,
			)
			.then((value) => {
				if (!cancelled && closedActiveFile.current !== active) {
					setError("");
					setDrafts((current) => ({
						...current,
						[active]: { original: value.content, content: value.content },
					}));
				}
			})
			.catch(() => {
				if (!cancelled) reportError("File unavailable. Select another file or return to files.");
			});
		return () => {
			cancelled = true;
		};
	}, [api, root, branch, active, drafts, showingHistory, revision, reportError, setError]);
	useEffect(() => {
		if (!showingHistory) return;
		let cancelled = false;
		void api
			.read(`${root}/history?branch=${encodeURIComponent(branch)}&offset=0`, repositoryHistorySchema)
			.then((value) => {
				if (!cancelled) {
					setHistory(value);
					setError("");
				}
			})
			.catch(() => {
				if (!cancelled) reportError("Commit history unavailable. Reopen history to retry.");
			});
		return () => {
			cancelled = true;
		};
	}, [api, root, branch, showingHistory, revision, reportError, setError]);
	const open = async (file: string) => {
		if (closedActiveFile.current === file) closedActiveFile.current = "";
		navigateCode(file.split("/").slice(0, -1).join("/"), file);
	};
	const closeFile = (file: string) => {
		const files = Object.keys(drafts);
		const index = files.indexOf(file);
		if (index < 0) return;
		if (active === file) {
			closedActiveFile.current = file;
			const next = files[index + 1] ?? files[index - 1];
			if (next) void open(next);
			else navigateCode(file.split("/").slice(0, -1).join("/"));
		}
		setDrafts((current) => {
			const next = { ...current };
			delete next[file];
			return next;
		});
	};
	const requestCloseFile = (file: string) => {
		if (disabled) return;
		const value = drafts[file];
		if (!value) return;
		if (value.original === value.content) closeFile(file);
		else {
			setClosingFile(file);
			closeFileDialog.current?.showModal();
		}
	};
	const browse = (directory: string) => {
		if (path !== directory) {
			setLoading(true);
			setTree(undefined);
		}
		navigateCode(directory);
	};
	const showHistory = async (more = false) => {
		const value = await api.read(
			`${root}/history?branch=${encodeURIComponent(branch)}&offset=${more ? (history?.commits.length ?? 0) : 0}`,
			repositoryHistorySchema,
		);
		if (more && history && value.head !== history.head)
			throw new Error("Branch changed. Reopen commit history to refresh.");
		setHistory(more && history ? { ...value, commits: [...history.commits, ...value.commits] } : value);
	};
	const syncUpstream = async (force = false) => {
		setSyncing(true);
		onSyncingChange(true);
		let targetBranch = force ? undefined : readyDrift?.branch;
		try {
			const result = await api.read(
				`${root}/upstream-sync`,
				upstreamSyncResultSchema,
				"POST",
				force ? { force: true } : undefined,
			);
			targetBranch = result.branch;
			notify(force ? `${result.branch} reset to upstream.` : `${result.branch} synced with upstream.`, "success");
		} catch (failure) {
			if (!force && failure instanceof UpstreamConflictError) {
				observeRecovery({ id: failure.recoveryId, branch: targetBranch ?? branch, phase: "offered" });
				setRecoveryOpen(true);
				targetBranch = undefined;
			} else {
				notify(failure instanceof Error ? failure.message : "Could not sync with upstream.");
			}
		} finally {
			// Failed pushes can still update the target branch locally.
			if (targetBranch) onSynced(targetBranch);
			setRevision((value) => value + 1);
			setSyncing(false);
			onSyncingChange(false);
		}
	};
	const startRecovery = async (agentId: string) => {
		if (!recovery || confirmingRecovery) return;
		setConfirmingRecovery(true);
		try {
			const status = await api.read(`${root}/upstream-sync/recovery`, upstreamRecoveryStatusSchema, "POST", {
				recoveryId: recovery.id,
				agentId,
			});
			if (status) observeRecovery(status);
		} catch (failure) {
			notify(failure instanceof Error ? failure.message : "Could not start conflict recovery.");
		} finally {
			setConfirmingRecovery(false);
		}
	};
	const viewRecovery = () => {
		setRecoveryOpen(true);
		refreshRecovery.current?.();
	};
	const historyButton = (
		<ToolbarButton
			className='history-button'
			aria-label='Commit history'
			title='Commit history'
			disabled={disabled}
			onClick={() => navigateCode(path, active, true)}
		>
			<svg width='18' height='18' viewBox='0 0 20 20' aria-hidden='true'>
				<path d='M3 8a7 7 0 1 1 0 5M3 3v5h5m2-3v5l3 2' fill='none' stroke='currentColor' strokeWidth='1.6' />
			</svg>
		</ToolbarButton>
	);
	const backToFiles = (
		<ToolbarButton disabled={disabled} onClick={() => navigateCode(path)}>
			Back to files
		</ToolbarButton>
	);
	const dateHeading = (
		<span className='repository-date-heading'>
			<span>Last commit date</span>
			{historyButton}
		</span>
	);
	return (
		<div className='branch-browser' aria-busy={disabled}>
			<div className='repository-toolbar'>
				{branchControl}
				{(path || active || Object.keys(drafts).length > 0) && (
					<nav aria-label='File path'>
						<button disabled={disabled} onClick={() => browse("")}>
							{repositoryName}
						</button>
						{breadcrumbPath
							.split("/")
							.filter(Boolean)
							.map((part, index, parts) => (
								<span key={index}>
									{" / "}
									<button
										disabled={disabled}
										onClick={() => browse(parts.slice(0, index + 1).join("/"))}
									>
										{part}
									</button>
								</span>
							))}
						{active && <span> / {active.split("/").at(-1)}</span>}
					</nav>
				)}
				{syncVisible && (syncStatus?.state !== "unconfigured" || resolving || recovery?.threadId) && (
					<div className='repository-sync-actions'>
						<DropdownSurface
							label='Upstream sync options'
							trigger='⋯'
							showChevron={false}
							size='toolbar'
							disabled={syncDisabled && !recovery?.threadId}
						>
							{(close) => (
								<>
									<button
										className='dropdown-option'
										type='button'
										disabled={syncDisabled || resolving}
										onClick={() => {
											close(true);
											forceSyncDialog.current?.showModal();
										}}
									>
										Force sync
									</button>
									{recovery?.threadId && (
										<button
											className='dropdown-option'
											type='button'
											onClick={() => {
												close();
												viewRecovery();
											}}
										>
											View conflict recovery
										</button>
									)}
								</>
							)}
						</DropdownSurface>
						<ToolbarButton
							className={`repository-sync-button${readyDrift && (readyDrift.ahead > 0 || readyDrift.behind > 0) ? " primary" : ""}`}
							type='button'
							ref={syncButton}
							disabled={syncDisabled && !resolving}
							aria-busy={syncing || resolving}
							title={dirty || syncBlocked ? "Commit or discard drafts before syncing." : undefined}
							onClick={() => (resolving ? viewRecovery() : void syncUpstream())}
						>
							{!!readyDrift?.ahead && (
								<>
									<span aria-label={`${readyDrift.ahead} ahead`}>↑{readyDrift.ahead}</span>{" "}
								</>
							)}
							{!!readyDrift?.behind && (
								<>
									<span aria-label={`${readyDrift.behind} behind`}>↓{readyDrift.behind}</span>{" "}
								</>
							)}
							{(syncing || resolving) && <span className='repository-sync-spinner' aria-hidden='true' />}
							{resolving ? "Resolving conflicts" : syncing ? "Syncing…" : "Sync"}
							{readyDrift && <span aria-label='Target branch'> {readyDrift.branch}</span>}
						</ToolbarButton>
						<dialog
							ref={forceSyncDialog}
							className='ticket-dialog ticket-archive-dialog'
							aria-labelledby={forceSyncDialogId}
							aria-describedby={`${forceSyncDialogId}-warning`}
						>
							<h3 id={forceSyncDialogId}>Force sync</h3>
							<p id={`${forceSyncDialogId}-warning`}>
								This resets Forge’s default branch to the upstream default branch. This can cause data
								loss. Commits that exist only on Forge’s default branch may be lost.
							</p>
							<div className='ticket-dialog-actions'>
								<button type='button' autoFocus onClick={() => forceSyncDialog.current?.close()}>
									Cancel
								</button>
								<button
									type='button'
									className='danger'
									disabled={syncDisabled || resolving}
									onClick={() => {
										forceSyncDialog.current?.close();
										void syncUpstream(true);
									}}
								>
									Force sync
								</button>
							</div>
						</dialog>
						{recoveryOpen && recovery && (
							<UpstreamRecoveryDialog
								key={recovery.id}
								api={api}
								state={recovery}
								starting={confirmingRecovery}
								start={(agentId) => void startRecovery(agentId)}
								close={() => {
									setRecoveryOpen(false);
									syncButton.current?.focus();
								}}
							/>
						)}
					</div>
				)}
			</div>

			{loadingFiles && <LoadingStatus label='Loading files' />}
			{!tree && !loading && (
				<ToolbarButton
					onClick={() => {
						setLoading(true);
						setError("");
						setRevision((value) => value + 1);
					}}
				>
					Retry loading files
				</ToolbarButton>
			)}
			<div className={active && !showingHistory ? "repository-layout has-file" : "repository-layout"}>
				{active && !showingHistory && (
					<aside className='repository-sidebar' aria-label='File tree'>
						<h3>Files</h3>
						<RepositoryFileTree
							key={revision}
							initial={path === "" ? tree : undefined}
							load={loadTree}
							open={(file) => run(() => open(file))}
							disabled={disabled}
							active={active}
						/>
					</aside>
				)}
				<div className='repository-main'>
					{!showingHistory && Object.keys(drafts).length > 0 && (
						<>
							<div className='editor-tabs' role='tablist' aria-label='Editor tabs'>
								{Object.entries(drafts).map(([file, value], index) => (
									<div
										key={file}
										className={`editor-tab${active === file ? " selected" : ""}`}
										role='presentation'
										onMouseDown={(event) => {
											if (event.button === 1) event.preventDefault();
										}}
										onAuxClick={(event) => {
											if (event.button === 1) {
												event.preventDefault();
												requestCloseFile(file);
											}
										}}
									>
										<button
											id={`${editorId}-tab-${index}`}
											role='tab'
											aria-selected={active === file}
											aria-controls={`${editorId}-panel`}
											disabled={disabled}
											onClick={() => void open(file)}
										>
											<FileIcon name={file} />
											{file}
											{value.original !== value.content ? "*" : ""}
										</button>
										<button
											type='button'
											className='editor-tab-close'
											aria-label={`Close ${file}`}
											disabled={disabled}
											onClick={() => requestCloseFile(file)}
										>
											✕
										</button>
									</div>
								))}
							</div>
							<dialog
								ref={closeFileDialog}
								className='ticket-dialog ticket-archive-dialog'
								aria-labelledby={`${editorId}-close-title`}
								onClose={() => setClosingFile("")}
							>
								<h2 id={`${editorId}-close-title`}>Discard changes to {closingFile}?</h2>
								<p>Changes will be lost.</p>
								<div className='ticket-dialog-actions'>
									<button type='button' autoFocus onClick={() => closeFileDialog.current?.close()}>
										Keep editing
									</button>
									<button
										type='button'
										className='danger'
										onClick={() => {
											closeFile(closingFile);
											closeFileDialog.current?.close();
										}}
									>
										Discard changes
									</button>
								</div>
							</dialog>
						</>
					)}
					{active && !showingHistory ? (
						<div className='editor-pane'>
							<section
								id={`${editorId}-panel`}
								role='tabpanel'
								aria-labelledby={`${editorId}-tab-${Object.keys(drafts).indexOf(active)}`}
							>
								{!draft && !error && <p role='status'>Loading file…</p>}
								{draft && (
									<div className='repository-code'>
										<Editor
											key={`${active}:${syncing || syncInProgress}`}
											path={active}
											content={draft.content}
											readOnly={syncing || syncInProgress}
											change={(content) =>
												setDrafts((current) => ({
													...current,
													[active]: { ...current[active]!, content },
												}))
											}
										/>
									</div>
								)}
							</section>
						</div>
					) : (
						<>
							{showingHistory && (
								<div className='file-list-header history-list-header'>
									{backToFiles}
									{dateHeading}
								</div>
							)}
							{showingHistory ? (
								<section className='commit-history' aria-label='Commit history'>
									{!history && !error && <p role='status'>Loading commits…</p>}
									{history?.commits.map((commit) => (
										<article key={commit.sha}>
											<div className='commit-history-details'>
												<strong>
													<Link to={commitLink(commit.sha)}>{commit.subject}</Link>
												</strong>
												<p>
													{commit.author} committed <ChangedAt date={commit.date} />
												</p>
											</div>
											<div className='commit-history-actions'>
												<Link to={commitLink(commit.sha)}>
													<code>{commit.sha.slice(0, 7)}</code>
												</Link>
												<button
													type='button'
													aria-label='Copy SHA'
													title='Copy SHA'
													onClick={() =>
														void navigator.clipboard
															.writeText(commit.sha)
															.catch(() => notify("Could not copy SHA."))
													}
												>
													<svg
														aria-hidden='true'
														width='16'
														height='16'
														viewBox='0 0 16 16'
														fill='none'
														stroke='currentColor'
														strokeWidth='1.5'
													>
														<rect x='5' y='1.75' width='9' height='9' rx='1' />
														<path d='M11 13.25v1H2.75a1 1 0 0 1-1-1V5h1' />
													</svg>
												</button>
											</div>
										</article>
									))}
									{history?.commits.length === 0 && <p>No commits yet.</p>}
									{history?.hasMore && (
										<ToolbarButton
											disabled={disabled}
											onClick={() => void run(() => showHistory(true))}
										>
											Load more commits
										</ToolbarButton>
									)}
								</section>
							) : (
								<>
									<table className='repository-files' aria-label='Repository files'>
										<thead>
											<tr>
												<th scope='col'>Name</th>
												<th scope='col' className='file-commit'>
													Last commit message
												</th>
												<th scope='col'>{dateHeading}</th>
											</tr>
										</thead>
										<tbody>
											{loadingFiles && <FileSkeletonRows />}
											{path && (
												<tr>
													<td>
														<button
															disabled={disabled}
															onClick={() =>
																browse(path.split("/").slice(0, -1).join("/"))
															}
														>
															<FileIcon name='..' directory />
															<span>..</span>
														</button>
													</td>
													<td className='file-commit' />
													<td />
												</tr>
											)}
											{entries.map((entry) => {
												const commit = commitFor(entry.path);
												return (
													<tr key={entry.path}>
														<td>
															<button
																aria-label={entry.name}
																disabled={disabled}
																onClick={() =>
																	entry.kind === "directory"
																		? browse(entry.path)
																		: void run(() => open(entry.path))
																}
															>
																<FileIcon
																	name={entry.name}
																	directory={entry.kind === "directory"}
																/>
																<span>{entry.name}</span>
															</button>
														</td>
														<td className='file-commit'>
															{commit === undefined ? (
																<span aria-hidden>…</span>
															) : (
																(commit?.subject ?? "—")
															)}
														</td>
														<td>
															{commit === undefined ? (
																<span aria-hidden>…</span>
															) : (
																<ChangedAt date={commit?.date} />
															)}
														</td>
													</tr>
												);
											})}
										</tbody>
									</table>
									{!entries.length && !loading && (
										<p className='repository-empty'>This directory is empty.</p>
									)}
									{enrichmentFailed && !loading && (
										<p className='notice' role='status'>
											Last commit details are unavailable. Names and navigation still work.
										</p>
									)}
									{tree?.truncated && (
										<p className='notice'>
											Directory exceeds the 1,000-entry limit. Some files are not shown.
										</p>
									)}
								</>
							)}
						</>
					)}
				</div>
			</div>
			{!active && !showingHistory && (loadingReadme || readme || readmeError) && (
				<ReadmePanel>
					{loadingReadme && (
						<>
							{!loadingFiles && <LoadingStatus label='Loading README' />}
							<ReadmeSkeleton />
						</>
					)}
					{readme && <Readme content={drafts[readme.path]?.content ?? readme.content} />}
				</ReadmePanel>
			)}
			{dirty && (
				<form
					className='commit-drafts'
					onSubmit={(event) => {
						event.preventDefault();
						void run(async () => {
							const files = changed.map(([file, value]) => ({ path: file, content: value.content }));
							const result = await api.read(`${root}/commit`, repositoryCommitResultSchema, "POST", {
								branch,
								expectedHead: baseHead,
								message,
								files,
							});
							setBaseHead(result.head);
							setDrafts((current) =>
								Object.fromEntries(
									Object.entries(current).map(([file, value]) => {
										const sent = files.find((entry) => entry.path === file);
										return [file, sent ? { ...value, original: sent.content } : value];
									}),
								),
							);
							setMessage("");
							notify(
								`Committed ${files.length} ${files.length === 1 ? "file" : "files"} to ${branch}.`,
								"success",
							);
							setLoading(true);
							setRevision((value) => value + 1);
						});
					}}
				>
					<p>
						{changed.length} changed {changed.length === 1 ? "file" : "files"} · Drafts stay in this browser
						until committed to <strong>{branch}</strong>.
					</p>
					<label>
						Commit message
						<input
							value={message}
							maxLength={4096}
							onChange={(event) => setMessage(event.target.value)}
							disabled={busy}
							required
						/>
					</label>
					<div className='toolbar'>
						<ToolbarButton className='primary' type='submit' disabled={disabled || !message.trim()}>
							Commit
						</ToolbarButton>
						<ToolbarButton
							type='button'
							disabled={disabled}
							onClick={() => {
								setDrafts({});
								navigateCode(path);
								setBaseHead("");
								setError("");
								setHistory(undefined);
								setLoading(true);
								setTree(undefined);
								setRevision((value) => value + 1);
							}}
						>
							Discard all drafts
						</ToolbarButton>
					</div>
				</form>
			)}
		</div>
	);
};

export const RepositoryBrowser = ({
	projectId,
	codePath,
	repositoryName,
	upstreamSyncAvailable,
	api,
	dirtyChange,
}: {
	projectId: string;
	codePath: string;
	repositoryName: string;
	upstreamSyncAvailable: boolean;
	api: IWorkspaceApi;
	dirtyChange: (branch: string, dirty: boolean) => void;
}) => {
	const location = useLocation();
	const navigate = useNavigate();
	const route = resolveRoute(location.pathname);
	const inCode = route.page === "project" && route.section === "code";
	const selection = new URLSearchParams(location.search);
	const showingCommit = inCode && selection.get("view") === "commit";
	const [branches, setBranches] = useState<RepositoryBranch[]>([]);
	const [loadingBranches, setLoadingBranches] = useState(true);
	const [retainedBranch, setRetainedBranch] = useState("");
	const defaultBranch = branches.find((value) => value.name === "main")?.name ?? branches.at(0)?.name ?? "";
	const branch = inCode ? (selection.get("branch") ?? defaultBranch) : retainedBranch;
	const branchExists = branches.some((value) => value.name === branch);
	useFailureToast(!showingCommit && branches.length > 0 && !branchExists ? "Branch unavailable." : undefined, branch);
	const branchLocations = useRef(new Map<string, string>());
	const [visited, setVisited] = useState<string[]>([]);
	const [error, setError] = useErrorState();
	const [revision, setRevision] = useState(0);
	const root = `projects/${projectId}/repository`;
	const [dirtyBranches, setDirtyBranches] = useState<Record<string, boolean>>({});
	const [branchVersions, setBranchVersions] = useState<Record<string, number>>({});
	const [syncInProgress, setSyncInProgress] = useState(false);
	const reportDirty = useCallback(
		(name: string, dirty: boolean) => {
			setDirtyBranches((current) => (current[name] === dirty ? current : { ...current, [name]: dirty }));
			dirtyChange(name, dirty);
		},
		[dirtyChange],
	);
	const refreshBranch = useCallback(
		(name: string) => {
			setBranchVersions((current) => ({ ...current, [name]: (current[name] ?? 0) + 1 }));
			setRevision((value) => value + 1);
		},
		[setRevision],
	);
	if (inCode && branchExists) {
		if (retainedBranch !== branch) setRetainedBranch(branch);
		if (!visited.includes(branch)) setVisited([...visited, branch]);
	}
	useEffect(() => {
		if (!inCode || !branchExists) return;
		branchLocations.current.set(branch, location.pathname + location.search);
	}, [inCode, branchExists, branch, location.pathname, location.search]);
	useEffect(() => {
		let cancelled = false;
		void api
			.read(`${root}/branches`, repositoryBranchesSchema)
			.then((values) => {
				if (cancelled) return;
				setBranches(values);
				setError("");
			})
			.catch(() => {
				if (!cancelled) setError("Branch list unavailable.");
			})
			.finally(() => {
				if (!cancelled) setLoadingBranches(false);
			});
		return () => {
			cancelled = true;
		};
	}, [api, root, revision, setError]);
	return (
		<div className='repository-browser'>
			{showingCommit && <CommitView root={root} api={api} />}
			{!showingCommit && loadingBranches && (
				<CodeSkeleton
					label='Loading branches'
					showReadme={!selection.has("file") && !selection.has("view")}
					showSync={upstreamSyncAvailable && inCode && !selection.has("branch")}
				/>
			)}
			{!showingCommit && branches.length > 0 && !branchExists && (
				<p>
					<ToolbarButton onClick={() => void navigate(codePath)}>Open default branch</ToolbarButton>
				</p>
			)}
			{error && (
				<p>
					<ToolbarButton
						onClick={() => {
							if (!branches.length && !showingCommit) {
								setLoadingBranches(true);
								setError("");
							}
							setRevision((value) => value + 1);
						}}
					>
						Retry branches
					</ToolbarButton>
				</p>
			)}
			{!showingCommit && !loadingBranches && !branches.length && !error && <p>No branches yet.</p>}
			{inCode && !showingCommit && !loadingBranches && !branches.length && !error && upstreamSyncAvailable && (
				<ToolbarButton
					className='repository-sync-button'
					type='button'
					disabled
					title='The upstream default branch must exist locally before syncing.'
				>
					Sync
				</ToolbarButton>
			)}
			{visited.map((value) => (
				<div key={value} hidden={branch !== value || showingCommit}>
					<BranchBrowser
						root={root}
						codePath={codePath}
						repositoryName={repositoryName}
						branch={value}
						search={inCode && branch === value && !showingCommit ? location.search : undefined}
						syncVisible={upstreamSyncAvailable && inCode && branch === value && !showingCommit}
						api={api}
						dirtyChange={reportDirty}
						syncBlocked={Object.values(dirtyBranches).some(Boolean)}
						onSynced={refreshBranch}
						refreshVersion={branchVersions[value] ?? 0}
						syncInProgress={syncInProgress}
						onSyncingChange={setSyncInProgress}
						branchControl={
							<div className='branch-picker'>
								<Dropdown
									aria-label='Branch'
									size='toolbar'
									trigger={
										<>
											<svg
												width='16'
												height='16'
												viewBox='0 0 16 16'
												fill='none'
												stroke='currentColor'
												aria-hidden='true'
												className='dropdown-icon'
											>
												<circle cx='4' cy='3' r='2' />
												<circle cx='12' cy='3' r='2' />
												<circle cx='4' cy='13' r='2' />
												<path d='M4 5v6m8-6c0 4-8 2-8 6' />
											</svg>
											<span className='dropdown-label'>{branch}</span>
										</>
									}
									value={branch}
									disabled={!branches.length}
									onChange={(value) => {
										void navigate(
											branchLocations.current.get(value)
												?? `${codePath}?${new URLSearchParams({ branch: value })}`,
										);
									}}
								>
									{branches.map((value) => (
										<DropdownOption key={value.name} value={value.name}>
											{value.name}
										</DropdownOption>
									))}
								</Dropdown>
							</div>
						}
					/>
				</div>
			))}
		</div>
	);
};

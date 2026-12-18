import {
	boardSettingsSchema,
	boardStopSchema,
	projectBoardSettingsSchema,
	type ProjectBoardSettings,
	type BoardSettings,
	type BoardSettingsUpdate,
} from "@forge/contracts/tickets";
import { useEffect, useId, useRef, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption } from "../dropdown.tsx";
import { PanelSkeleton } from "../loading-skeleton.tsx";
import { useDialogDismissal, useModalDialog, useModalNavigation } from "../navigation/controller.tsx";
import { InterfaceIcon } from "../navigation/interface-icon.tsx";
import { useErrorState } from "../toasts/toasts.tsx";
import { ToolbarButton } from "../toolbar-button.tsx";

export const useBoardSettings = (api: IWorkspaceApi, visible: boolean) => {
	const [settings, setSettings] = useState<BoardSettings>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useErrorState();
	const [notice, setNotice] = useState("");
	const [loadAttempt, setLoadAttempt] = useState(0);
	const updating = useRef(false);
	const [limitDraft, setLimitDraft] = useState<number>();
	const nextLimit = useRef<number | undefined>(undefined);
	useEffect(() => {
		if (!visible || settings) return;
		let current = true;
		void api.read("board/settings", boardSettingsSchema).then(
			(value) => {
				if (!current) return;
				setSettings(value);
			},
			(failure: unknown) => {
				if (current) setError(failure instanceof Error ? failure.message : "Cannot load board settings.");
			},
		);
		return () => {
			current = false;
		};
	}, [api, loadAttempt, settings, visible, setError]);
	const act = async (operation: () => Promise<void>) => {
		if (updating.current) return;
		updating.current = true;
		setBusy(true);
		setError("");
		setNotice("");
		try {
			await operation();
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "Cannot update board settings.");
		} finally {
			updating.current = false;
			setBusy(false);
		}
	};
	const update = (input: BoardSettingsUpdate, message: string) =>
		act(async () => {
			const value = await api.read("board/settings", boardSettingsSchema, "PATCH", input);
			setSettings(value);
			setNotice(message);
		});
	const saveLimit = (limit: number) => {
		if (updating.current && nextLimit.current === undefined) return;
		const saving = nextLimit.current !== undefined;
		nextLimit.current = limit;
		setLimitDraft(limit);
		if (saving) return;
		void act(async () => {
			try {
				let savedLimit = settings?.maxInProgressTickets;
				// Serialize writes and coalesce changes made while a write is in flight.
				while (nextLimit.current !== undefined && nextLimit.current !== savedLimit) {
					const requested = nextLimit.current;
					const value = await api.read("board/settings", boardSettingsSchema, "PATCH", {
						maxInProgressTickets: requested,
					});
					setSettings(value);
					savedLimit = value.maxInProgressTickets;
					if (nextLimit.current === requested) break;
				}
				setNotice(`In progress tickets are limited to ${savedLimit}.`);
			} finally {
				nextLimit.current = undefined;
				setLimitDraft(undefined);
			}
		});
	};
	const stop = () =>
		act(async () => {
			const result = await api.read("board/settings/stop", boardStopSchema, "POST");
			setSettings(result.settings);
			const message = `Interruption requested for ${result.requested} ${result.requested === 1 ? "agent" : "agents"}. Executions settled: ${result.recovered}.`;
			if (result.failed)
				setError(
					`${message} ${result.failed} ${result.failed === 1 ? "execution remains" : "executions remain"} unresolved. Retry Stop all agents to reconcile again.`,
				);
			else setNotice(message);
		});
	const dispatchLabel = settings?.dispatch === "running" ? "Pause new tickets" : "Resume ticket dispatch";
	const toggleDispatch = () =>
		settings?.dispatch === "running"
			? update({ dispatch: "paused" }, "New tickets are paused.")
			: update({ dispatch: "running" }, "Ticket dispatch resumed.");
	const retry = () => {
		setError("");
		setLoadAttempt((attempt) => attempt + 1);
	};
	return { settings, busy, error, notice, update, stop, dispatchLabel, toggleDispatch, retry, limitDraft, saveLimit };
};

const boardConcurrencyStops = [1, 2, 3, 4, 5, 10];

export const BoardToolbarControls = ({
	board,
	disabled,
}: {
	board: ReturnType<typeof useBoardSettings>;
	disabled: boolean;
}) => {
	const navigation = useModalNavigation();
	const { settings, busy, dispatchLabel, toggleDispatch } = board;
	return (
		<>
			<ToolbarButton
				type='button'
				className='board-icon-button'
				aria-label='Board settings'
				title='Board settings'
				disabled={disabled}
				onClick={() => navigation.open("board-settings")}
			>
				<InterfaceIcon name='settings' />
			</ToolbarButton>
			<ToolbarButton
				type='button'
				className='board-icon-button'
				aria-label={dispatchLabel}
				title={dispatchLabel}
				disabled={!settings || busy || disabled}
				onClick={() => void toggleDispatch()}
			>
				<InterfaceIcon name={settings?.dispatch === "running" ? "pause" : "play"} />
			</ToolbarButton>
		</>
	);
};

export const BoardSettingsDialog = ({
	api,
	projectId,
	close,
	board,
}: {
	api: IWorkspaceApi;
	projectId?: string;
	close: () => void;
	board: ReturnType<typeof useBoardSettings>;
}) => {
	const dialog = useRef<HTMLDialogElement>(null);
	const titleId = useId();
	const { settings, busy, error, notice, update, stop, dispatchLabel, toggleDispatch, retry, limitDraft, saveLimit } =
		board;
	const dismissal = useDialogDismissal(busy);
	useModalDialog(dialog);
	return (
		<dialog ref={dialog} className='ticket-dialog board-settings' aria-labelledby={titleId} {...dismissal}>
			<div className='ticket-dialog-heading'>
				<h2 id={titleId}>Board settings</h2>
				<button
					type='button'
					className='dialog-close-icon'
					aria-label='Close board settings'
					disabled={busy}
					onClick={close}
				>
					<span aria-hidden='true'>✕</span>
				</button>
			</div>
			{settings ? (
				<>
					<p>
						{settings.dispatch === "stopped"
							? "Ticket dispatch is stopped."
							: settings.dispatch === "paused"
								? "Ready tickets are paused. In-progress tickets can continue."
								: "Ready tickets start when agent and provider capacity opens."}
					</p>
					<div className='board-settings-actions'>
						<button type='button' disabled={busy} onClick={() => void toggleDispatch()}>
							{dispatchLabel}
						</button>
						<button type='button' className='board-stop' disabled={busy} onClick={() => void stop()}>
							Stop all agents
						</button>
					</div>
					<InProgressLimitSetting
						value={limitDraft ?? settings.maxInProgressTickets}
						disabled={busy && limitDraft === undefined}
						onChange={saveLimit}
					/>
					<p className='board-settings-help'>Stop interrupts ticket agents throughout Forge.</p>
					<label className='board-auto-sync'>
						<input
							type='checkbox'
							checked={settings.autoSyncMain}
							disabled={busy}
							onChange={(event) =>
								void update({ autoSyncMain: event.target.checked }, "Board settings saved.")
							}
						/>
						<span>Automatically sync main after ticket merges</span>
					</label>
					<p className='board-settings-help'>
						Applies across projects with a configured upstream whose default branch is main.
					</p>
				</>
			) : error ? (
				<button type='button' onClick={retry}>
					Retry
				</button>
			) : (
				<PanelSkeleton label='Loading board settings' />
			)}
			{projectId && <RequiredMergeCheck key={projectId} api={api} projectId={projectId} />}
			{notice && <p role='status'>{notice}</p>}
		</dialog>
	);
};

const InProgressLimitSetting = ({
	value,
	disabled,
	onChange,
}: {
	value: number;
	disabled: boolean;
	onChange: (limit: number) => void;
}) => {
	return (
		<>
			<label className='task-agent-concurrency'>
				<span>In progress tickets</span>
				<input
					type='range'
					min={0}
					max={boardConcurrencyStops.length - 1}
					step={1}
					aria-label='In progress tickets'
					aria-valuetext={String(value)}
					aria-describedby='board-in-progress-help'
					value={boardConcurrencyStops.indexOf(value)}
					disabled={disabled}
					onChange={(event) => onChange(boardConcurrencyStops[event.currentTarget.valueAsNumber] ?? value)}
				/>
				<span className='task-agent-concurrency-stops' aria-hidden='true'>
					{boardConcurrencyStops.map((stop, index) => (
						<span key={stop} style={{ left: `${(index / (boardConcurrencyStops.length - 1)) * 100}%` }}>
							{stop}
						</span>
					))}
				</span>
			</label>
			<small id='board-in-progress-help'>
				A ticket stays In progress while it awaits plan approval or retries a failed setup. Standalone chats are
				not limited by this setting.
			</small>
		</>
	);
};

function RequiredMergeCheck({ api, projectId }: { api: IWorkspaceApi; projectId: string }) {
	const [settings, setSettings] = useState<ProjectBoardSettings>();
	const [saving, setSaving] = useState(false);
	const [error, setError] = useErrorState();
	const endpoint = `projects/${projectId}/board/settings`;
	useEffect(() => {
		let current = true;
		void api.read(endpoint, projectBoardSettingsSchema).then(
			(value) => {
				if (current) setSettings(value);
			},
			(failure: unknown) => {
				if (current)
					setError(failure instanceof Error ? failure.message : "Cannot load the required merge check.");
			},
		);
		return () => {
			current = false;
		};
	}, [api, endpoint, setError]);
	const save = async (path: string) => {
		setSaving(true);
		setError("");
		try {
			setSettings(
				await api.read(endpoint, projectBoardSettingsSchema, "PATCH", { requiredWorkflowPath: path || null }),
			);
		} catch (failure) {
			setError(failure instanceof Error ? failure.message : "Cannot save the required merge check.");
		} finally {
			setSaving(false);
		}
	};
	const saved = settings?.requiredWorkflowPath;
	const missing = saved && !settings?.workflows.some(({ path }) => path === saved);
	return (
		<div>
			<label>
				Required merge check
				<Dropdown
					aria-label='Required merge check'
					disabled={!settings || saving}
					value={saved ?? ""}
					onChange={(path) => void save(path)}
				>
					<DropdownOption value=''>None</DropdownOption>
					{missing && (
						<DropdownOption value={saved} disabled>
							{saved.split("/").at(-1)} (unavailable)
						</DropdownOption>
					)}
					{settings?.workflows.map(({ path, name }) => (
						<DropdownOption key={path} value={path}>
							{name} ({path.split("/").at(-1)})
						</DropdownOption>
					))}
				</Dropdown>
			</label>
			<p className='board-settings-help'>
				GitHub evaluates branch and path filters against the <code>forge-ci/&lt;run ID&gt;</code> push. These
				filters determine whether the workflow starts.
			</p>
			{settings?.unavailableReason && <p role='status'>{settings.unavailableReason}</p>}
			{!settings && !error && <p role='status'>Loading merge check…</p>}
		</div>
	);
}

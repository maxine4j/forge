import { agentOptionsSchema, type AgentOptions } from "@forge/contracts/agents";
import { modelProvidersSchema, type ModelProvider } from "@forge/contracts/model-providers";
import {
	agentAvatarColours,
	agentAvatarSymbols,
	taskAgentSchema,
	taskAgentsSchema,
	type TaskAgent,
	type TaskAgentModel,
} from "@forge/contracts/task-agents";
import { useEffect, useRef, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption } from "../dropdown.tsx";
import { PanelSkeleton } from "../loading-skeleton.tsx";
import { useDialogDismissal, useModalDialog, useModalDraft, useModalNavigation } from "../navigation/controller.tsx";
import { SectionHeader } from "../section-header.tsx";
import { ToolbarButton } from "../toolbar-button.tsx";
import { AgentAvatar } from "./agent-avatar.tsx";
import { useSchedulerMetrics } from "./provider-metrics.tsx";

export function TaskAgents({ api }: { api: IWorkspaceApi }) {
	const [catalog, setCatalog] = useState<{ agents: TaskAgent[]; providers: ModelProvider[] }>();
	const navigation = useModalNavigation();
	const editing = navigation.modal?.owner === "task-agent" ? navigation.modal.selection : undefined;
	const creating = navigation.modal?.owner === "task-agent" && !editing;
	const [attempt, retry] = useState(0);
	const [error, setError] = useState("");
	const scheduler = useSchedulerMetrics(api);
	useEffect(() => {
		let active = true;
		void Promise.all([
			api.read("task-agents", taskAgentsSchema),
			api.read("model-providers", modelProvidersSchema),
		]).then(
			([agents, providers]) => {
				if (active) setCatalog({ agents: agents.filter((agent) => !agent.retired), providers });
			},
			() => {
				if (active) setError("Could not load agents and model providers.");
			},
		);
		return () => {
			active = false;
		};
	}, [api, attempt]);
	const saved = (agent: TaskAgent) => {
		setCatalog(
			(current) =>
				current && {
					...current,
					agents: current.agents.some((entry) => entry.id === agent.id)
						? current.agents.map((entry) => (entry.id === agent.id ? agent : entry))
						: [...current.agents, agent],
				},
		);
	};
	const heading = (
		<SectionHeader
			title='Agents'
			actions={
				<ToolbarButton
					className='primary'
					disabled={!catalog || creating}
					onClick={() => navigation.open("task-agent")}
				>
					Create agent
				</ToolbarButton>
			}
		/>
	);
	if (!catalog)
		return (
			<section className='forge-settings task-agent-catalog' aria-label='Agents'>
				{heading}
				{error ? (
					<div>
						<p role='alert'>{error}</p>
						<button
							onClick={() => {
								setError("");
								retry(attempt + 1);
							}}
						>
							Retry
						</button>
					</div>
				) : (
					<PanelSkeleton label='Loading agents' count={2} />
				)}
			</section>
		);
	return (
		<section className='forge-settings task-agent-catalog' aria-label='Agents'>
			{heading}
			{!catalog.agents.length && <p>No agents configured.</p>}
			{creating && (
				<AgentEditor api={api} providers={catalog.providers} close={navigation.dismiss} saved={saved} />
			)}
			{catalog.agents.map((agent) => (
				<article className='account-card model-provider-card' key={agent.id}>
					<div className='task-agent-summary'>
						<h3>
							<AgentAvatar colour={agent.avatarColour} symbol={agent.avatarSymbol} />
							{agent.name}
						</h3>
						<p>
							{scheduler.value
								? `${scheduler.value.agents.find((row) => row.agentId === agent.id)?.queued ?? 0} in queue${scheduler.failed ? " (Stale)" : ""}`
								: scheduler.failed
									? "Queue unavailable"
									: "Loading queue…"}
						</p>
						<ol aria-label={`${agent.name} model priority`}>
							{agent.models.map((model, index) => (
								<li key={index}>
									{catalog.providers.find(({ id }) => id === model.providerId)?.name
										?? "Unavailable provider"}
									{" · "}
									{model.model ?? "Codex default"}
									{model.reasoningEffort && ` · ${model.reasoningEffort}`}
								</li>
							))}
						</ol>
						<button
							type='button'
							className='task-agent-edit'
							aria-label={`Edit ${agent.name}`}
							onClick={() => navigation.open("task-agent", undefined, { selection: agent.id })}
						>
							Edit
						</button>
					</div>
					{editing === agent.id && (
						<AgentEditor
							api={api}
							providers={catalog.providers}
							agent={agent}
							saved={saved}
							close={navigation.dismiss}
							archived={() =>
								setCatalog(
									(current) =>
										current && {
											...current,
											agents: current.agents.filter(({ id }) => id !== agent.id),
										},
								)
							}
						/>
					)}
				</article>
			))}
		</section>
	);
}

function AgentEditor({
	api,
	providers,
	agent,
	saved,
	close,
	archived,
}: {
	api: IWorkspaceApi;
	providers: ModelProvider[];
	agent?: TaskAgent;
	saved: (agent: TaskAgent) => void;
	close: () => void;
	archived?: () => void;
}) {
	const [name, setName] = useState(agent?.name ?? "");
	const [nameDraft, setNameDraft] = useState<string>();
	const [avatarColour, setAvatarColour] = useState(agent?.avatarColour);
	const [avatarSymbol, setAvatarSymbol] = useState(agent?.avatarSymbol);
	const [maxConcurrentTickets, setMaxConcurrentTickets] = useState<number | null>(
		agent ? agent.maxConcurrentTickets : 1,
	);
	const concurrencyStops: (number | null)[] = [
		...new Set([1, 2, 3, 4, 5, 10, ...(agent?.maxConcurrentTickets != null ? [agent.maxConcurrentTickets] : [])]),
	].sort((a, b) => a - b);
	concurrencyStops.push(null);
	const [rows, setRows] = useState(() =>
		(agent?.models ?? [{ providerId: "" }]).map((value, key) => ({ key, value })),
	);
	const nextKey = useRef(rows.length);
	const [error, setError] = useState("");
	const [busy, setBusy] = useState(false);
	const [confirmArchive, setConfirmArchive] = useState(false);
	const dragged = useRef<{ key: number; original: typeof rows; dropped: boolean } | undefined>(undefined);
	const [draggedKey, setDraggedKey] = useState<number>();
	const dialog = useRef<HTMLDialogElement>(null);
	const dismissal = useDialogDismissal(busy);
	const dirty =
		name !== (agent?.name ?? "")
		|| (nameDraft !== undefined && nameDraft !== name)
		|| avatarColour !== agent?.avatarColour
		|| avatarSymbol !== agent?.avatarSymbol
		|| maxConcurrentTickets !== (agent ? agent.maxConcurrentTickets : 1)
		|| JSON.stringify(rows.map(({ value }) => value)) !== JSON.stringify(agent?.models ?? [{ providerId: "" }]);
	const release = useModalDraft(dirty, busy, undefined, "task-agent");
	useModalDialog(dialog);
	const archive = async () => {
		if (!agent) return;
		setBusy(true);
		setError("");
		try {
			await api.read(`task-agents/${agent.id}`, { parse: () => undefined }, "DELETE");
			archived?.();
			release();
			close();
		} catch (error) {
			setError(error instanceof Error ? error.message : "Could not archive agent.");
		} finally {
			setBusy(false);
		}
	};
	const saveName = async () => {
		if (!agent || nameDraft === undefined || !nameDraft.trim()) return;
		setBusy(true);
		setError("");
		try {
			const result = await api.read(`task-agents/${agent.id}`, taskAgentSchema, "PATCH", {
				name: nameDraft,
				models: agent.models,
				maxConcurrentTickets: agent.maxConcurrentTickets,
			});
			setName(result.name);
			setNameDraft(undefined);
			saved(result);
		} catch (error) {
			setError(error instanceof Error ? error.message : "Could not save agent.");
		} finally {
			setBusy(false);
		}
	};
	const move = (index: number, direction: number) => {
		const target = index + direction;
		if (target < 0 || target >= rows.length) return;
		setRows((current) =>
			current.map((row, i) => (i === index ? current.at(target)! : i === target ? current.at(index)! : row)),
		);
	};
	const save = async () => {
		setBusy(true);
		setError("");
		try {
			saved(
				await api.read(
					agent ? `task-agents/${agent.id}` : "task-agents",
					taskAgentSchema,
					agent ? "PATCH" : "POST",
					{
						name,
						models: rows.map(({ value }) => value),
						maxConcurrentTickets,
						avatarColour,
						avatarSymbol,
					},
				),
			);
			release();
			close();
		} catch (error) {
			setError(error instanceof Error ? error.message : "Could not save agent.");
		} finally {
			setBusy(false);
		}
	};
	const form = (
		<form
			className='task-agent-editor task-agent-inline'
			onSubmit={(event) => {
				event.preventDefault();
				void save();
			}}
		>
			<div className='ticket-dialog-heading'>
				{agent ? (
					nameDraft === undefined ? (
						<h3 className='ticket-title'>
							<button
								type='button'
								aria-label={`Edit title: ${name}`}
								title='Edit title'
								onClick={() => setNameDraft(name)}
							>
								{name}
							</button>
						</h3>
					) : (
						<div className='ticket-title-editor'>
							<input
								autoFocus
								aria-label='Title'
								maxLength={120}
								value={nameDraft}
								onChange={(event) => setNameDraft(event.target.value)}
								onKeyDown={(event) => {
									if (event.key === "Escape") setNameDraft(undefined);
									if (event.key === "Enter") {
										event.preventDefault();
										void saveName();
									}
								}}
							/>
							<button
								type='button'
								aria-label='Save title'
								disabled={busy || !nameDraft.trim()}
								onClick={() => void saveName()}
							>
								✓
							</button>
							<button
								type='button'
								aria-label='Discard title changes'
								disabled={busy}
								onClick={() => setNameDraft(undefined)}
							>
								✕
							</button>
						</div>
					)
				) : (
					<h2>Create agent</h2>
				)}
				{agent && (
					<div className='ticket-details-actions'>
						<button
							type='button'
							className='task-agent-archive'
							disabled={busy || dirty}
							aria-label={`Archive ${agent.name}`}
							title='Archive agent'
							onClick={() => {
								setError("");
								setConfirmArchive(true);
							}}
						>
							<svg
								width='16'
								height='16'
								viewBox='0 0 24 24'
								fill='none'
								stroke='currentColor'
								strokeWidth='2'
								strokeLinecap='round'
								strokeLinejoin='round'
								aria-hidden='true'
							>
								<rect x='3' y='3' width='18' height='5' rx='1' />
								<path d='M5 8v11a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8m-9 4h4' />
							</svg>
						</button>
					</div>
				)}
			</div>
			<fieldset disabled={busy}>
				<div className='task-agent-details'>
					<fieldset className='agent-colour-picker'>
						<legend>Avatar colour</legend>
						{agentAvatarColours.map((colour) => (
							<label key={colour} title={colour}>
								<input
									className='visually-hidden'
									type='radio'
									name='avatar-colour'
									aria-label={colour}
									checked={avatarColour === colour}
									onChange={() => setAvatarColour(colour)}
								/>
								<AgentAvatar colour={colour} symbol={avatarSymbol} />
							</label>
						))}
					</fieldset>
					<fieldset className='agent-symbol-picker'>
						<legend>Avatar symbol</legend>
						{agentAvatarSymbols.map((symbol) => (
							<label key={symbol} title={symbol}>
								<input
									className='visually-hidden'
									type='radio'
									name='avatar-symbol'
									aria-label={symbol}
									checked={avatarSymbol === symbol}
									onChange={() => setAvatarSymbol(symbol)}
								/>
								<AgentAvatar colour={avatarColour ?? agentAvatarColours[0]} symbol={symbol} />
							</label>
						))}
					</fieldset>
					{!agent && (
						<label>
							Name
							<input
								autoFocus
								required
								maxLength={120}
								value={name}
								onChange={(event) => setName(event.target.value)}
							/>
						</label>
					)}
					<label className='task-agent-concurrency'>
						<span>Max concurrent tickets</span>
						<input
							type='range'
							min={0}
							max={concurrencyStops.length - 1}
							step={1}
							aria-label='Max concurrent tickets'
							aria-valuetext={String(maxConcurrentTickets ?? "Unlimited")}
							value={concurrencyStops.indexOf(maxConcurrentTickets)}
							onChange={(event) =>
								setMaxConcurrentTickets(concurrencyStops[Number(event.target.value)] ?? null)
							}
						/>
						<span className='task-agent-concurrency-stops' aria-hidden='true'>
							{concurrencyStops.map((stop, index) => (
								<span
									key={stop ?? "unlimited"}
									style={{ left: `${(index / (concurrencyStops.length - 1)) * 100}%` }}
								>
									{stop ?? "Unlimited"}
								</span>
							))}
						</span>
					</label>
				</div>
				<h4 className='task-agent-model-heading'>Model priority</h4>
				{rows.map(({ key, value }, index) => (
					<div
						key={key}
						className={`task-agent-model-row${draggedKey === key ? " is-dragging" : ""}`}
						role='group'
						aria-label={`Model ${index + 1}`}
						onDragOver={(event) => {
							if (!dragged.current) return;
							event.preventDefault();
							const draggedRow = dragged.current.key;
							if (draggedRow === key) return;
							setRows((current) => {
								const from = current.findIndex((row) => row.key === draggedRow);
								const target = current.findIndex((row) => row.key === key);
								if (from < 0 || target < 0 || from === target) return current;
								const next = [...current];
								const [row] = next.splice(from, 1);
								if (row) next.splice(target, 0, row);
								return next;
							});
						}}
						onDrop={(event) => {
							event.preventDefault();
							if (dragged.current) dragged.current.dropped = true;
						}}
					>
						<button
							type='button'
							draggable
							aria-label={`Drag model ${index + 1}`}
							title='Drag or use arrow keys to reorder'
							onKeyDown={(event) => {
								if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
								event.preventDefault();
								move(index, event.key === "ArrowUp" ? -1 : 1);
							}}
							onDragStart={(event) => {
								const row = event.currentTarget.parentElement;
								if (row) {
									const bounds = row.getBoundingClientRect();
									event.dataTransfer.setDragImage(
										row,
										event.clientX - bounds.left,
										event.clientY - bounds.top,
									);
								}
								dragged.current = { key, original: rows, dropped: false };
								setDraggedKey(key);
							}}
							onDragEnd={() => {
								if (dragged.current && !dragged.current.dropped) setRows(dragged.current.original);
								dragged.current = undefined;
								setDraggedKey(undefined);
							}}
						>
							⋮⋮
						</button>
						<label>
							Model provider
							<Dropdown
								aria-label='Model provider'
								value={value.providerId}
								trigger={!value.providerId ? "Select a provider" : undefined}
								onChange={(providerId) => {
									setRows((current) =>
										current.map((row) => (row.key === key ? { key, value: { providerId } } : row)),
									);
								}}
							>
								{value.providerId && !providers.some(({ id }) => id === value.providerId) && (
									<DropdownOption value={value.providerId} disabled>
										Unavailable provider
									</DropdownOption>
								)}
								{providers.map((entry) => (
									<DropdownOption key={entry.id} value={entry.id}>
										{entry.name}
									</DropdownOption>
								))}
							</Dropdown>
						</label>
						<ModelSelection
							key={value.providerId}
							api={api}
							provider={providers.find(({ id }) => id === value.providerId)}
							value={value}
							allowDefault={
								!!agent?.models.some((model) => model.providerId === value.providerId && !model.model)
							}
							change={(value) =>
								setRows((current) => current.map((row) => (row.key === key ? { key, value } : row)))
							}
						/>
						<button
							type='button'
							className='task-agent-model-remove'
							aria-label={`Remove model ${index + 1}`}
							disabled={rows.length === 1}
							onClick={() => setRows((current) => current.filter((row) => row.key !== key))}
						>
							Remove
						</button>
					</div>
				))}
				{error && <p role='alert'>{error}</p>}
				<div className='task-agent-actions'>
					<button
						type='button'
						onClick={() => {
							const key = nextKey.current++;
							setRows((current) => [...current, { key, value: { providerId: "" } }]);
						}}
					>
						Add model
					</button>
					<button type='button' onClick={close}>
						Cancel
					</button>
					<button
						className='primary'
						disabled={rows.some(
							({ value }) =>
								!value.providerId
								|| (!value.model?.trim()
									&& !agent?.models.some(
										(saved) => saved.providerId === value.providerId && !saved.model,
									)),
						)}
					>
						Save agent
					</button>
				</div>
			</fieldset>
		</form>
	);
	return (
		<dialog
			ref={dialog}
			className='ticket-dialog task-agent-dialog'
			aria-label={agent ? `Edit ${agent.name}` : "Create agent"}
			{...dismissal}
		>
			{confirmArchive ? (
				<>
					<h2>Archive {agent?.name}?</h2>
					{error && <p role='alert'>{error}</p>}
					<div className='ticket-dialog-actions'>
						<button
							type='button'
							disabled={busy}
							onClick={() => {
								setError("");
								setConfirmArchive(false);
							}}
						>
							Cancel
						</button>
						<button type='button' className='primary' disabled={busy} onClick={() => void archive()}>
							Archive agent
						</button>
					</div>
				</>
			) : (
				form
			)}
		</dialog>
	);
}

function ModelSelection({
	api,
	provider,
	value,
	allowDefault,
	change,
}: {
	api: IWorkspaceApi;
	provider?: ModelProvider;
	value: TaskAgentModel;
	allowDefault: boolean;
	change: (value: TaskAgentModel) => void;
}) {
	const { model, reasoningEffort: effort } = value;
	const [options, setOptions] = useState<AgentOptions>();
	const [optionsError, setOptionsError] = useState(false);
	const [attempt, retry] = useState(0);
	useEffect(() => {
		if (!provider) return;
		let active = true;
		void api.read(`model-providers/${provider.id}/model-options`, agentOptionsSchema).then(
			(value) => {
				if (active) setOptions(value);
			},
			() => {
				if (active) setOptionsError(true);
			},
		);
		return () => {
			active = false;
		};
	}, [api, provider, attempt]);
	const selected = options?.models.find((entry) => entry.id === model);
	const efforts = selected?.supportedReasoningEfforts ?? [];
	return (
		<>
			{!provider && value.providerId && <p className='task-agent-model-message'>{model ?? "Codex default"}</p>}
			{provider && (
				<label>
					Model
					<Dropdown
						aria-label='Model'
						value={model ?? ""}
						disabled={!options}
						onChange={(model) => {
							change({ providerId: value.providerId, model: model || undefined });
						}}
					>
						<DropdownOption value='' disabled={!allowDefault}>
							{optionsError
								? "Models unavailable"
								: !options
									? "Loading models…"
									: allowDefault
										? "Codex default"
										: "Select a model"}
						</DropdownOption>
						{model && !selected && <DropdownOption value={model}>{model}</DropdownOption>}
						{options?.models.map((entry) => (
							<DropdownOption key={entry.id} value={entry.id}>
								{entry.name}
								{entry.apiPricingUnavailable ? " (API pricing unavailable)" : ""}
							</DropdownOption>
						))}
					</Dropdown>
				</label>
			)}
			{optionsError && (
				<button
					type='button'
					className='task-agent-model-message'
					onClick={() => {
						setOptionsError(false);
						retry(attempt + 1);
					}}
				>
					Retry loading models
				</button>
			)}
			{efforts.length > 0 && (
				<label>
					Thinking level
					<Dropdown
						aria-label='Thinking level'
						value={effort ?? ""}
						onChange={(reasoningEffort) =>
							change({ ...value, reasoningEffort: reasoningEffort || undefined })
						}
					>
						<DropdownOption value=''>
							Model default
							{selected?.defaultReasoningEffort && ` (${selected.defaultReasoningEffort})`}
						</DropdownOption>
						{effort && !efforts.some((entry) => entry.reasoningEffort === effort) && (
							<DropdownOption value={effort} disabled>
								{effort}
							</DropdownOption>
						)}
						{efforts.map((entry) => (
							<DropdownOption key={entry.reasoningEffort} value={entry.reasoningEffort}>
								{entry.reasoningEffort}
							</DropdownOption>
						))}
					</Dropdown>
				</label>
			)}
		</>
	);
}

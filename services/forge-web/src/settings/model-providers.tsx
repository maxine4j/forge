import {
	comparisonModelsSchema,
	defaultMaxHandoffs,
	maxHandoffStops,
	modelProviderSchema,
	modelProvidersSchema,
	type ModelProvider,
} from "@forge/contracts/model-providers";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption, DropdownSurface } from "../dropdown.tsx";
import { PanelSkeleton } from "../loading-skeleton.tsx";
import {
	directModalParent,
	nextModal,
	useDialogDismissal,
	useModalDialog,
	useModalDraft,
	useModalNavigation,
} from "../navigation/controller.tsx";
import { settingsPath } from "../navigation/routes.ts";
import { SectionHeader } from "../section-header.tsx";
import { ProviderMetrics, useProviderMetrics } from "../tasks/provider-metrics.tsx";
import { useToast } from "../toasts/toasts.tsx";

export function ModelProviders({
	api,
	account,
	changed,
	connectOpenAI,
}: {
	api: IWorkspaceApi;
	account: ReactNode;
	changed: () => void;
	connectOpenAI: () => void;
}) {
	const [providers, setProviders] = useState<ModelProvider[]>([]);
	const metrics = useProviderMetrics(api);
	const [revision, setRevision] = useState(0);
	const [loaded, setLoaded] = useState(false);
	const [loadError, setLoadError] = useState(false);
	const [query] = useSearchParams();
	const location = useLocation();
	const navigate = useNavigate();
	const initializing = useRef(false);
	const navigation = useModalNavigation();
	const { notify } = useToast();
	useEffect(() => {
		if (!query.has("provider") || query.has("ticket")) return;
		const base = directModalParent(location);
		if (!base || initializing.current) return;
		initializing.current = true;
		void (async () => {
			await navigate(base.pathname + base.search, { replace: true, state: null });
			await navigate(location.pathname + location.search, {
				state: nextModal(base, query.has("remove") ? "remove-provider" : "model-provider"),
			});
			initializing.current = false;
		})();
	}, [location, navigate, query]);
	useEffect(() => {
		let active = true;
		void api.read("model-providers", modelProvidersSchema).then(
			(values) => {
				if (active) {
					setProviders(values.filter((provider) => !provider.retired));
					setLoaded(true);
					setLoadError(false);
				}
			},
			() => {
				if (active) {
					setLoadError(true);
					notify("Could not load model providers.");
				}
			},
		);
		return () => {
			active = false;
		};
	}, [api, revision, notify]);
	const selected = query.get("provider");
	const current = providers.find((p) => p.id === selected);
	return (
		<section className='forge-settings task-agent-catalog' aria-labelledby='model-providers-heading'>
			<SectionHeader
				id='model-providers-heading'
				title='Model providers'
				actions={
					<button
						type='button'
						className='primary'
						disabled={!loaded}
						onClick={() => navigation.open("model-provider", `${settingsPath}?provider=new`)}
					>
						Add provider
					</button>
				}
			/>
			{loaded && !providers.length && <p>No model providers. Add one to configure agents.</p>}
			{!loaded && !loadError && <PanelSkeleton label='Loading model providers' count={3} layout='grid' />}
			{loadError && (
				<button type='button' onClick={() => setRevision((v) => v + 1)}>
					Retry loading providers
				</button>
			)}
			<ProviderMetrics
				providers={providers}
				metrics={metrics}
				edit={(provider) => navigation.open("model-provider", `${settingsPath}?provider=${provider.id}`)}
			/>
			{selected && (selected === "new" || current) && (
				<ProviderEditor
					key={`${selected}:${query.has("remove")}`}
					api={api}
					provider={current}
					hasOpenAI={providers.some((p) => p.kind === "openai")}
					account={account}
					connectOpenAI={connectOpenAI}
					remove={query.has("remove")}
					saved={(value) => {
						setProviders((current) =>
							value.retired
								? current.filter((p) => p.id !== value.id)
								: current.some((p) => p.id === value.id)
									? current.map((p) => (p.id === value.id ? value : p))
									: [...current, value],
						);
						setRevision((v) => v + 1);
						changed();
					}}
				/>
			)}
		</section>
	);
}

function ProviderEditor({
	api,
	provider,
	hasOpenAI,
	account,
	connectOpenAI,
	remove,
	saved,
}: {
	api: IWorkspaceApi;
	provider?: ModelProvider;
	hasOpenAI: boolean;
	account: ReactNode;
	connectOpenAI: () => void;
	remove: boolean;
	saved: (provider: ModelProvider) => void;
}) {
	const [name, setName] = useState(provider?.name ?? "");
	const [kind, setKind] = useState(provider?.kind ?? (hasOpenAI ? "ollama" : "openai"));
	const [endpoint, setEndpoint] = useState(provider?.endpoint ?? "");
	const [comparisonModel, setComparisonModel] = useState(provider?.comparisonModel ?? "");
	const [comparisonCatalog, setComparisonCatalog] = useState<{ models: string[]; defaultModel: string }>();
	const [comparisonError, setComparisonError] = useState(false);
	const [comparisonRevision, setComparisonRevision] = useState(0);
	const [maxConcurrentAgents, setMaxConcurrentAgents] = useState(String(provider?.maxConcurrentAgents ?? 1));
	const concurrencyStops = [
		...new Set([1, 2, 3, 4, 5, 10, ...(provider ? [provider.maxConcurrentAgents] : [])]),
	].sort((a, b) => a - b);
	const [maxHandoffs, setMaxHandoffs] = useState<number | null>(provider ? provider.maxHandoffs : defaultMaxHandoffs);
	const handoffStops: (number | null)[] = [...maxHandoffStops, null];
	const [threshold, setThreshold] = useState(provider?.compactionThresholdTokens?.toString() ?? "");
	const [busy, setBusy] = useState(false);
	const [persisted, setPersisted] = useState(provider);
	const [dirty, setDirty] = useState(false);
	const [confirmRelease, setConfirmRelease] = useState(false);
	const dialog = useRef<HTMLDialogElement>(null);
	const navigation = useModalNavigation();
	const dismissal = useDialogDismissal(busy);
	const release = useModalDraft(dirty, busy);
	const { notify } = useToast();
	useModalDialog(dialog);
	useEffect(() => {
		if (kind !== "ollama" || remove) return;
		let active = true;
		void api.read("model-providers/comparison-models", comparisonModelsSchema).then(
			(models) => {
				if (active) {
					setComparisonCatalog(models);
					setComparisonError(false);
				}
			},
			() => {
				if (active) setComparisonError(true);
			},
		);
		return () => {
			active = false;
		};
	}, [api, kind, remove, comparisonRevision]);
	const save = async () => {
		setBusy(true);
		try {
			if (remove && provider) {
				await api.read(`model-providers/${provider.id}`, { parse: () => undefined }, "DELETE");
				saved({ ...provider, retired: true });
				release();
				await navigation.completeConfirmation();
				return;
			}
			const compactionThresholdTokens = threshold ? Number(threshold) : persisted ? null : undefined;
			const input =
				kind === "ollama"
					? {
							name,
							kind,
							maxConcurrentAgents: Number(maxConcurrentAgents),
							maxHandoffs,
							compactionThresholdTokens,
							endpoint,
							comparisonModel: comparisonModel.trim() || (persisted ? null : undefined),
						}
					: {
							name,
							kind,
							maxConcurrentAgents: Number(maxConcurrentAgents),
							maxHandoffs,
							compactionThresholdTokens,
						};
			const value = await api.read(
				persisted ? `model-providers/${persisted.id}` : "model-providers",
				modelProviderSchema,
				persisted ? "PATCH" : "POST",
				input,
			);
			setPersisted(value);
			setDirty(false);
			saved(value);
			release();
			if (kind === "ollama" || persisted) navigation.dismiss();
			else {
				navigation.replace("model-provider", `${settingsPath}?provider=${value.id}`);
				connectOpenAI();
				notify("Provider saved. Connect your OpenAI account below, or reuse the verified account.", "success");
			}
		} catch (error) {
			notify(error instanceof Error ? error.message : "Could not save provider.");
		} finally {
			setBusy(false);
		}
	};
	return (
		<dialog
			ref={dialog}
			className='ticket-dialog model-provider-dialog'
			aria-label={remove ? "Remove provider" : "Model provider"}
			{...dismissal}
		>
			<div className='ticket-dialog-heading'>
				<h2>{remove ? `Remove ${name}?` : persisted ? "Edit provider" : "Add provider"}</h2>
				{!remove && (
					<div className='ticket-details-actions'>
						{persisted && (
							<DropdownSurface
								label='Provider actions'
								trigger='⋯'
								showChevron={false}
								className='ticket-actions-trigger'
							>
								{(closeActions) => (
									<>
										<button
											type='button'
											className='dropdown-option'
											disabled={busy}
											onClick={() => {
												closeActions(true);
												setConfirmRelease(true);
											}}
										>
											Release concurrency locks
										</button>
										<button
											type='button'
											className='dropdown-option'
											disabled={busy || dirty}
											onClick={() => {
												closeActions();
												navigation.replace(
													"remove-provider",
													`${settingsPath}?provider=${persisted.id}&remove=true`,
												);
											}}
										>
											Archive provider
										</button>
									</>
								)}
							</DropdownSurface>
						)}
					</div>
				)}
			</div>
			{remove ? (
				<p>The provider will be retired. Existing executions and credentials are preserved.</p>
			) : (
				<form
					id='model-provider-form'
					onSubmit={(event) => {
						event.preventDefault();
						void save();
					}}
					onChange={() => setDirty(true)}
				>
					<fieldset disabled={busy}>
						<label>
							Name
							<input
								autoFocus
								required
								maxLength={120}
								value={name}
								onChange={(e) => setName(e.target.value)}
							/>
						</label>
						<label>
							Type
							<Dropdown
								aria-label='Provider type'
								value={kind}
								disabled={!!persisted}
								onChange={(v) => {
									setKind(v as typeof kind);
									setDirty(true);
								}}
							>
								<DropdownOption value='openai' disabled={hasOpenAI && provider?.kind !== "openai"}>
									OpenAI account
								</DropdownOption>
								<DropdownOption value='ollama'>Ollama</DropdownOption>
							</Dropdown>
						</label>
						<label className='task-agent-concurrency model-provider-concurrency'>
							<span>Max concurrent agents</span>
							<input
								type='range'
								min={0}
								max={concurrencyStops.length - 1}
								step={1}
								aria-label='Max concurrent agents'
								aria-valuetext={maxConcurrentAgents}
								value={concurrencyStops.indexOf(Number(maxConcurrentAgents))}
								aria-describedby='provider-concurrency-help'
								onChange={(e) =>
									setMaxConcurrentAgents(String(concurrencyStops[Number(e.target.value)]))
								}
							/>
							<span className='task-agent-concurrency-stops' aria-hidden='true'>
								{concurrencyStops.map((stop, index) => (
									<span
										key={stop}
										style={{ left: `${(index / (concurrencyStops.length - 1)) * 100}%` }}
									>
										{stop}
									</span>
								))}
							</span>
						</label>
						<small id='provider-concurrency-help'>
							Shared across all Tasks board agents using this provider.
						</small>
						<label className='task-agent-concurrency model-provider-concurrency'>
							<span>Max handoffs</span>
							<input
								type='range'
								min={0}
								max={handoffStops.length - 1}
								step={1}
								aria-label='Max handoffs'
								aria-valuetext={maxHandoffs === null ? "Unlimited" : String(maxHandoffs)}
								value={handoffStops.indexOf(maxHandoffs)}
								aria-describedby='provider-handoffs-help'
								onChange={(e) => setMaxHandoffs(handoffStops[Number(e.target.value)] ?? null)}
							/>
							<span className='task-agent-concurrency-stops' aria-hidden='true'>
								{handoffStops.map((stop, index) => (
									<span key={index} style={{ left: `${(index / (handoffStops.length - 1)) * 100}%` }}>
										{stop === null ? "Unlimited" : stop}
									</span>
								))}
							</span>
						</label>
						<small id='provider-handoffs-help'>
							Consecutive Implementer handoff reports before a Task stops and flags for attention.
						</small>
						<label>
							Automatic compaction threshold (tokens)
							<input
								type='number'
								min={1}
								step={1}
								max={Number.MAX_SAFE_INTEGER}
								value={threshold}
								onChange={(e) => setThreshold(e.target.value)}
								aria-describedby='provider-compaction-help'
							/>
						</label>
						<small id='provider-compaction-help'>
							Blank uses Codex defaults. For Ollama, leave headroom below the deployed context size for
							instructions, tool output, and generation.
						</small>
						{kind === "ollama" && (
							<>
								<label>
									Responses API base URL
									<input
										required
										placeholder='http://ollama:11434/v1'
										value={endpoint}
										onChange={(e) => setEndpoint(e.target.value)}
									/>
								</label>
								<label>
									Comparison model (optional)
									<Dropdown
										aria-label='Comparison model (optional)'
										value={comparisonModel}
										disabled={!comparisonCatalog || busy}
										onChange={(value) => {
											setComparisonModel(value);
											setDirty(true);
										}}
									>
										<DropdownOption value=''>
											Default ({comparisonCatalog?.defaultModel})
										</DropdownOption>
										{comparisonModel && !comparisonCatalog?.models.includes(comparisonModel) && (
											<DropdownOption value={comparisonModel} disabled>
												{comparisonModel} (unavailable)
											</DropdownOption>
										)}
										{comparisonCatalog?.models.map((model) => (
											<DropdownOption key={model} value={model}>
												{model}
											</DropdownOption>
										))}
									</Dropdown>
								</label>
								{comparisonError && (
									<p>
										Comparison models unavailable.{" "}
										<button
											type='button'
											onClick={() => {
												setComparisonError(false);
												setComparisonRevision((value) => value + 1);
											}}
										>
											Retry
										</button>
									</p>
								)}
							</>
						)}
						{kind === "openai" && persisted && <div className='model-provider-account'>{account}</div>}
					</fieldset>
				</form>
			)}
			<div className='ticket-dialog-actions model-provider-actions'>
				<button type='button' disabled={busy} onClick={() => navigation.dismiss()}>
					Cancel
				</button>
				{remove && (
					<button type='button' disabled={busy} onClick={() => void save()}>
						Remove provider
					</button>
				)}
				{!remove && (
					<button
						className='primary'
						type='submit'
						form='model-provider-form'
						disabled={
							busy
							|| (kind === "ollama"
								&& (!comparisonCatalog
									|| (!!comparisonModel && !comparisonCatalog.models.includes(comparisonModel))))
						}
					>
						{busy ? "Saving…" : kind === "openai" && !persisted ? "Continue" : "Save provider"}
					</button>
				)}
			</div>
			{confirmRelease && persisted && (
				<ReleaseLocksDialog api={api} provider={persisted} close={() => setConfirmRelease(false)} />
			)}
		</dialog>
	);
}

function ReleaseLocksDialog({
	api,
	provider,
	close,
}: {
	api: IWorkspaceApi;
	provider: ModelProvider;
	close: () => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const pending = useRef(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState(false);
	const { notify } = useToast();
	useModalDialog(dialog);
	const submit = async () => {
		if (pending.current) return;
		pending.current = true;
		setBusy(true);
		setError(false);
		try {
			await api.read(
				`model-providers/${provider.id}/release-concurrency-locks`,
				{ parse: () => undefined },
				"POST",
			);
			close();
			notify("Concurrency locks released.", "success");
		} catch {
			setError(true);
		} finally {
			pending.current = false;
			setBusy(false);
		}
	};
	return (
		<dialog
			ref={dialog}
			className='ticket-dialog'
			aria-labelledby='release-locks-title'
			onCancel={(event) => {
				event.preventDefault();
				event.stopPropagation();
				if (!pending.current) close();
			}}
		>
			<h2 id='release-locks-title'>Release concurrency locks for {provider.name}?</h2>
			<p>
				Use this only to recover from stuck concurrency locks. Work that is still running will continue. Forge
				may start additional work and overload this provider.
			</p>
			{error && <p role='alert'>Could not release concurrency locks. Please try again.</p>}
			<div className='ticket-dialog-actions'>
				<button type='button' autoFocus disabled={busy} onClick={close}>
					Cancel
				</button>
				<button type='button' className='primary' disabled={busy} onClick={() => void submit()}>
					{busy ? "Releasing…" : "Release concurrency locks"}
				</button>
			</div>
		</dialog>
	);
}

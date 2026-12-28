import {
	agentFilesSchema,
	agentOptionsSchema,
	resolveAgentSettings,
	type AgentContextWindow,
	type AgentOptions,
	type AgentSettings,
} from "@forge/contracts/agents";
import { modelProvidersSchema, type ModelProvider } from "@forge/contracts/model-providers";
import { useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown } from "../dropdown.tsx";
import { SkeletonBar } from "../loading-skeleton.tsx";
import { useErrorState, useToastAnchor, useToast } from "../toasts/toasts.tsx";
import { AgentOptionsRevision, ExecutionSettings } from "./execution-settings.tsx";

export type ChatExecutionSelection = { providerId?: string; settings: AgentSettings };
export type ProjectComposerSettings = {
	projectName: string;
	selection: ChatExecutionSelection;
	change: (value: ChatExecutionSelection) => void;
	boundProvider?: { id?: string; name: string };
	notice?: ReactNode;
};

const number = new Intl.NumberFormat("en-AU");

export const ContextWindow = ({
	used,
	max,
	compactionThresholdTokens,
}: AgentContextWindow & { compactionThresholdTokens?: number }) => {
	const tooltipId = useId();
	const limit = Math.min(max, compactionThresholdTokens ?? max);
	const percent = 100 * (used / limit);
	return (
		<div className='agent-context'>
			<button
				type='button'
				aria-label='Context window'
				aria-describedby={tooltipId}
				onClick={(event) => event.currentTarget.focus()}
			>
				<svg width='20' height='20' viewBox='0 0 20 20' aria-hidden='true' fill='none' strokeWidth='2'>
					<circle cx='10' cy='10' r='7' className='agent-context-track' />
					<circle
						cx='10'
						cy='10'
						r='7'
						pathLength='100'
						stroke='currentColor'
						strokeDasharray={`${Math.min(percent, 100)} 100`}
						transform='rotate(-90 10 10)'
					/>
				</svg>
			</button>
			<div id={tooltipId} role='tooltip' className='agent-context-tooltip'>
				<strong>{number.format(Math.round(percent))}% used</strong>
				<div>
					{number.format(used)} of {number.format(limit)} tokens
				</div>
				{compactionThresholdTokens !== undefined && (
					<div>Configured compaction threshold · {number.format(compactionThresholdTokens)} tokens</div>
				)}
			</div>
		</div>
	);
};

export const ComposerSkeleton = () => (
	<div className='agent-composer composer-skeleton' aria-hidden='true'>
		<div className='agent-draft'>
			<SkeletonBar width='min(65%, 14rem)' />
		</div>
		<div className='agent-composer-footer'>
			<div className='skeleton-bar composer-skeleton-send' />
		</div>
	</div>
);

export const AgentComposer = ({
	id,
	api,
	draft,
	change,
	send,
	interrupt,
	disabled,
	sendable,
	attachmentReady = false,
	contextWindow,
	compactionThresholdTokens,
	completions = true,
	project,
}: {
	id: string;
	api: IWorkspaceApi;
	draft: string;
	change: (value: string) => void;
	send: (settings: AgentSettings, providerId?: string) => void;
	interrupt?: { action: () => void; disabled: boolean };
	disabled: boolean;
	sendable: boolean;
	/** A reviewed screenshot attachment lets the composer send with no message text. */
	attachmentReady?: boolean;
	contextWindow?: AgentContextWindow;
	compactionThresholdTokens?: number;
	completions?: boolean;
	project?: ProjectComposerSettings;
}) => {
	const inputId = useId();
	const listId = useId();
	const settingsNoticeId = useId();
	const textarea = useRef<HTMLTextAreaElement>(null);
	const pendingCaret = useRef<number | undefined>(undefined);
	useLayoutEffect(() => {
		if (pendingCaret.current === undefined) return;
		textarea.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
		pendingCaret.current = undefined;
	}, [draft]);
	const [catalog, setCatalog] = useState<{ key: string; options: AgentOptions }>();
	const [unavailable, setUnavailable] = useState<string>();
	const [providers, setProviders] = useState<ModelProvider[]>([]);
	const optionsRevision = useContext(AgentOptionsRevision);
	const [error, setError] = useErrorState();
	const [attempt, setAttempt] = useState(0);
	const [cursor, setCursor] = useState(0);
	const [dismissed, setDismissed] = useState(false);
	const [selected, setSelected] = useState(0);
	const [fileResult, setFileResult] = useState<{ query: string; files: string[]; error: string }>();
	const { notify } = useToast();
	const local = project !== undefined && !project.boundProvider;
	const providerId =
		project?.boundProvider?.id
		?? (local ? (providers.find(({ id }) => id === project.selection.providerId) ?? providers[0])?.id : undefined);
	const requiresModel = local && providers.some(({ id, kind }) => id === providerId && kind === "ollama");
	const optionsPath = local
		? providerId && `model-providers/${providerId}/model-options`
		: (completions || project) && `agents/${id}/options`;
	const optionsKey = `${optionsPath}/${optionsRevision}/${attempt}`;
	const requested = project?.selection.settings ?? {};
	const options: AgentOptions | undefined =
		catalog?.key === optionsKey
			? catalog.options
			: unavailable === optionsKey && requiresModel && requested.model
				? {
						models: [{ id: requested.model, name: requested.model, isDefault: true }],
						skills: [],
						supportsAutoReview: false,
					}
				: undefined;
	const model = options?.models.some(({ id }) => id === requested.model) ? requested.model : undefined;
	const modelOptions = options && resolveAgentSettings(options, { model }).model;
	const settings: AgentSettings = {
		model,
		reasoningEffort: modelOptions?.supportedReasoningEfforts?.some(
			({ reasoningEffort }) => reasoningEffort === requested.reasoningEffort,
		)
			? requested.reasoningEffort
			: undefined,
		permissions:
			options?.supportsAutoReview === false && requested.permissions === "approve-for-me"
				? "ask"
				: requested.permissions,
	};
	useEffect(() => {
		if (!local) return;
		const controller = new AbortController();
		void api.read("model-providers", modelProvidersSchema, "GET", undefined, controller.signal).then(
			(values) => {
				if (controller.signal.aborted) return;
				setProviders(values.filter(({ retired }) => !retired));
				setError(values.some(({ retired }) => !retired) ? "" : "No active model providers.");
			},
			() => {
				if (!controller.signal.aborted) setError("Model providers unavailable.");
			},
		);
		return () => controller.abort();
	}, [api, local, attempt, optionsRevision, setError]);
	useEffect(() => {
		if (!optionsPath) return;
		const controller = new AbortController();
		void api
			.read(optionsPath, agentOptionsSchema, "GET", undefined, controller.signal)
			.then((value) => {
				if (!controller.signal.aborted) {
					setCatalog({ key: optionsKey, options: value });
					setUnavailable(undefined);
					setError("");
				}
			})
			.catch(() => {
				if (!controller.signal.aborted) {
					setUnavailable(optionsKey);
					setError("Models and skills unavailable.");
				}
			});
		return () => {
			controller.abort();
		};
	}, [api, optionsKey, optionsPath, setError]);
	const match = /(?:^|\s)([$@])([^\s$@]*)$/.exec(draft.slice(0, cursor));
	const trigger = !dismissed && completions ? match?.[1] : undefined;
	const query = match?.[2] ?? "";
	useEffect(() => {
		if (trigger !== "@") return;
		let current = true;
		const timeout = setTimeout(() => {
			void api
				.read(`agents/${id}/files?query=${encodeURIComponent(query)}`, agentFilesSchema)
				.then((value) => {
					if (current) {
						setFileResult({ query, files: value, error: "" });
					}
				})
				.catch(() => {
					if (current) {
						setFileResult({ query, files: [], error: "Could not search files. Type again to retry." });
						notify("Could not search files. Type again to retry.");
					}
				});
		}, 120);
		return () => {
			current = false;
			clearTimeout(timeout);
		};
	}, [api, id, trigger, query, notify]);
	const files = fileResult?.query === query ? fileResult.files : [];

	const searching = trigger === "@" && fileResult?.query !== query;
	const choices =
		trigger === "$"
			? (options?.skills ?? []).filter((skill) =>
					`${skill.name} ${skill.description}`.toLowerCase().includes(query.toLowerCase()),
				)
			: files.map((name) => ({ name, description: "" }));
	const visible = Boolean(trigger);
	const form = useRef<HTMLFormElement>(null);
	useToastAnchor(form);
	useLayoutEffect(() => {
		if (!visible) return;
		const measure = () => {
			const top = form.current?.getBoundingClientRect().top ?? 0;
			form.current?.style.setProperty(
				"--completion-height",
				`${Math.max(0, top - (window.visualViewport?.offsetTop ?? 0) - 8)}px`,
			);
		};
		measure();
		window.visualViewport?.addEventListener("resize", measure);
		window.addEventListener("resize", measure);
		return () => {
			window.visualViewport?.removeEventListener("resize", measure);
			window.removeEventListener("resize", measure);
		};
	}, [visible, draft]);
	const update = (value: string, position: number) => {
		change(value);
		setCursor(position);
		setSelected(0);
		setDismissed(false);
	};
	const complete = (index: number) => {
		const choice = choices.at(index);
		if (!choice || !match) return;
		const start = cursor - query.length - 1;
		const insertion = `${trigger}${choice.name} `;
		const value = draft.slice(0, start) + insertion + draft.slice(cursor);
		if (value.length > 8000) return;
		pendingCaret.current = start + insertion.length;
		textarea.current?.focus();
		update(value, start + insertion.length);
		setDismissed(true);
	};
	const hasMessage = Boolean(draft.trim());
	const stop = hasMessage && !project ? undefined : interrupt;
	const actionLabel = stop ? "Interrupt" : "Send message";
	const canSend =
		sendable && (!project || (local ? !!providerId && (requiresModel ? !!model : !!options) : !!options));
	const submit = () => {
		if (canSend && !disabled && (hasMessage || attachmentReady)) send(settings, providerId);
	};
	return (
		<form
			ref={form}
			className='agent-composer'
			onSubmit={(event) => {
				event.preventDefault();
				submit();
			}}
		>
			<label className='visually-hidden' htmlFor={inputId}>
				Message
			</label>
			{visible && (
				<div className='agent-completions'>
					<div className='agent-completions-heading'>
						{trigger === "$" ? "Skills" : "Files"}
						<small>↑ ↓ to navigate · Tab to insert</small>
					</div>
					<div id={listId} role='listbox' aria-label={trigger === "$" ? "Skills" : "Files"}>
						{choices.slice(0, 100).map((choice, index) => (
							<div
								key={choice.name}
								id={`${listId}-${index}`}
								role='option'
								aria-selected={index === selected}
								onMouseDown={(event) => event.preventDefault()}
								onClick={() => complete(index)}
							>
								<span>
									{trigger === "$" ? "$" : ""}
									{choice.name}
								</span>
								{choice.description && <small>{choice.description}</small>}
							</div>
						))}
					</div>
					{!choices.length && !(fileResult?.query === query && fileResult.error) && !error && (
						<p role='status'>
							{searching
								? "Searching files…"
								: trigger === "$" && !options
									? "Loading skills…"
									: "No matches"}
						</p>
					)}
				</div>
			)}
			<div className='agent-draft' data-draft={draft}>
				<textarea
					ref={textarea}
					id={inputId}
					rows={1}
					maxLength={8000}
					placeholder={
						project
							? `What should we build in ${project.projectName}?`
							: "Ask anything, @ for files, $ for skills"
					}
					value={draft}
					disabled={disabled}
					aria-controls={visible ? listId : undefined}
					aria-autocomplete='list'
					aria-activedescendant={visible && choices.length ? `${listId}-${selected}` : undefined}
					onChange={(event) => update(event.target.value, event.target.selectionStart)}
					onSelect={(event) => setCursor(event.currentTarget.selectionStart)}
					onKeyDown={(event) => {
						if (event.nativeEvent.isComposing || event.keyCode === 229) return;
						if (event.key === "Escape") {
							setDismissed(true);
							return;
						}
						if (visible && choices.length && ["ArrowDown", "ArrowUp", "Tab"].includes(event.key)) {
							event.preventDefault();
							if (event.key === "Tab") complete(selected);
							else
								setSelected(
									(value) =>
										(value + (event.key === "ArrowDown" ? 1 : -1) + Math.min(choices.length, 100))
										% Math.min(choices.length, 100),
								);
							return;
						}
						if (event.key !== "Enter") return;
						if (event.metaKey || event.ctrlKey) {
							event.preventDefault();
							const input = event.currentTarget;
							const position = input.selectionStart;
							const value = draft.slice(0, position) + "\n" + draft.slice(input.selectionEnd);
							if (value.length > 8000) return;
							pendingCaret.current = position + 1;
							update(value, position + 1);
							return;
						}
						if (!event.shiftKey) {
							event.preventDefault();
							submit();
						}
					}}
				/>
			</div>
			<div className='agent-composer-footer'>
				{project ? (
					<ExecutionSettings
						providerName={
							project.boundProvider?.name
							?? providers.find(({ id }) => id === providerId)?.name
							?? "Provider"
						}
						options={options}
						value={options ? settings : requested}
						allowDefault={!requiresModel}
						disabled={disabled}
						change={(value) => project.change({ providerId, settings: value })}
						notice={
							project.notice && (
								<div id={settingsNoticeId} className='chat-execution-notice'>
									{project.notice}
								</div>
							)
						}
						provider={
							<Dropdown
								aria-label='Provider'
								value={providerId ?? ""}
								disabled={disabled || !local || providers.length === 0}
								onChange={(id) => {
									setCatalog(undefined);
									project.change({ providerId: id, settings: {} });
								}}
								options={
									project.boundProvider
										? [
												{
													value: providerId ?? "",
													label: project.boundProvider.name,
													matchingLabel: project.boundProvider.name,
												},
											]
										: providers.length
											? providers.map(({ id, name }) => ({
													value: id,
													label: name,
													matchingLabel: name,
												}))
											: [
													{
														value: "",
														label: "Select provider",
														matchingLabel: "Select provider",
													},
												]
								}
							/>
						}
					/>
				) : (
					<div />
				)}
				<div className='agent-composer-actions'>
					{attachmentReady && (
						<span className='agent-attachment-status' role='status'>
							Screenshot feedback attached
						</span>
					)}
					{contextWindow && (
						<ContextWindow {...contextWindow} compactionThresholdTokens={compactionThresholdTokens} />
					)}
					<button
						type={stop ? "button" : "submit"}
						className='agent-send'
						aria-label={actionLabel}
						title={actionLabel}
						onClick={stop?.action}
						disabled={disabled || (stop ? stop.disabled : !canSend || (!hasMessage && !attachmentReady))}
					>
						<svg
							viewBox='0 0 24 24'
							width='18'
							height='18'
							fill='none'
							stroke='currentColor'
							strokeWidth='2'
							aria-hidden='true'
						>
							{stop ? (
								<rect x='6' y='6' width='12' height='12' rx='2' fill='currentColor' stroke='none' />
							) : (
								<path d='M12 19V5m-6 6 6-6 6 6' />
							)}
						</svg>
					</button>
				</div>
			</div>
			{error && (
				<div className='agent-composer-error' role='status'>
					<button type='button' onClick={() => setAttempt((value) => value + 1)}>
						Retry
					</button>
				</div>
			)}
		</form>
	);
};

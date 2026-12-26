import { modelProvidersSchema } from "@forge/contracts/model-providers";
import { taskAgentsSchema, type TaskAgent } from "@forge/contracts/task-agents";
import {
	resolveTicketWorkflowPreset,
	type TicketExecutionSettings,
	type TicketWorkflow,
} from "@forge/contracts/tickets";
import { useEffect, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption } from "../dropdown.tsx";
import { PanelSkeleton } from "../loading-skeleton.tsx";
import { useErrorState } from "../toasts/toasts.tsx";

export function TicketAgentSettings({
	api,
	settings,
	job,
	change,
	implementerChange,
	disabled,
	statusLocked = false,
}: {
	api: IWorkspaceApi;
	settings: TicketExecutionSettings;
	job?: TicketWorkflow;
	change: (value: TicketExecutionSettings) => void;
	implementerChange?: (value: TicketExecutionSettings) => void;
	disabled: boolean;
	statusLocked?: boolean;
}) {
	const [catalog, setCatalog] = useState<{ agents: TaskAgent[]; providers: Set<string> }>();
	const [error, setError] = useErrorState();
	useEffect(() => {
		let active = true;
		void Promise.all([
			api.read("task-agents", taskAgentsSchema),
			api.read("model-providers", modelProvidersSchema),
		]).then(
			([agents, providers]) => {
				if (active) setCatalog({ agents, providers: new Set(providers.map((provider) => provider.id)) });
			},
			() => {
				if (active) setError("Could not load agents.");
			},
		);
		return () => {
			active = false;
		};
	}, [api, setError]);
	const choices =
		catalog?.agents.filter(
			(agent) => !agent.retired && agent.models.some(({ providerId }) => catalog.providers.has(providerId)),
		) ?? [];
	const settingsDisabled = disabled || statusLocked;
	return (
		<fieldset className='ticket-detail-section ticket-agent-settings'>
			<legend>Agent Settings</legend>
			<label>
				Workflow
				<Dropdown
					aria-label='Workflow'
					value={resolveTicketWorkflowPreset(settings)}
					disabled={settingsDisabled}
					onChange={(value) =>
						change({
							workflowPreset: value as NonNullable<TicketExecutionSettings["workflowPreset"]>,
						})
					}
				>
					<DropdownOption value='planner-subtasks'>Planner + subtasks</DropdownOption>
					<DropdownOption value='planner-implementer'>Planner + implementer</DropdownOption>
					<DropdownOption value='one-shot'>One shot, no planner</DropdownOption>
				</Dropdown>
			</label>
			{resolveTicketWorkflowPreset(settings) !== "one-shot" && (
				<div className='ticket-execution-flag'>
					<label>
						<input
							type='checkbox'
							checked={settings.autoApprovePlan === true}
							disabled={settingsDisabled}
							onChange={(event) => change({ autoApprovePlan: event.target.checked })}
						/>
						Auto-approve plan
					</label>
				</div>
			)}
			<div className='ticket-execution-flag'>
				<label>
					<input
						type='checkbox'
						checked={settings.reviewEnabled === true}
						disabled={settingsDisabled}
						onChange={(event) => change({ reviewEnabled: event.target.checked })}
					/>
					Enable review agent
				</label>
			</div>
			{!catalog && !error ? (
				<PanelSkeleton label='Loading ticket agents' layout='rows' />
			) : (
				<div className='ticket-agent-roles'>
					{(
						[
							["Planner", "plannerAgentId", job?.planningProvider, job?.plannerId],
							["Implementer", "implementerAgentId", job?.implementationProvider, job?.implementerId],
							["Reviewer", "reviewerAgentId", undefined, job?.reviewerId],
						] as const
					)
						.filter(([label]) => {
							if (label === "Reviewer") return settings.reviewEnabled;
							if (label === "Planner")
								return resolveTicketWorkflowPreset(settings) !== "one-shot" && !job?.plan;
							return true;
						})
						.map(([label, key, pin, thread]) => {
							const value = settings[key] ?? "";
							const saved = catalog?.agents.find((agent) => agent.id === value);
							const unavailable = Boolean(value) && !choices.some((agent) => agent.id === value);
							// The In-progress status locks every row, except the Implementer handoff.
							const swappable = key === "implementerAgentId" && !!implementerChange;
							const locked =
								disabled || (!swappable && statusLocked) || (!swappable && (!!pin || !!thread));
							return (
								<label key={key}>
									{label}
									<Dropdown
										aria-label={label}
										value={value}
										trigger={!value ? (pin?.providerName ?? "Select an agent") : undefined}
										disabled={locked || !catalog}
										onChange={(selected) =>
											(swappable ? implementerChange : change)({
												[key]: selected || undefined,
											})
										}
									>
										{unavailable && (
											<DropdownOption value={value} disabled>
												{saved?.name ?? pin?.providerName ?? "Unavailable agent"}
												{saved?.retired ? " (retired)" : ""}
											</DropdownOption>
										)}
										{value && <DropdownOption value=''>Clear assignment</DropdownOption>}
										{choices.map((agent) => (
											<DropdownOption key={agent.id} value={agent.id}>
												{agent.name}
											</DropdownOption>
										))}
									</Dropdown>
								</label>
							);
						})}
				</div>
			)}
			<label>
				Permissions
				<Dropdown
					aria-label='Permissions'
					value={settings.permissions ?? "ask"}
					disabled={settingsDisabled}
					onChange={(value) => change({ permissions: value as TicketExecutionSettings["permissions"] })}
				>
					<DropdownOption value='ask'>Ask</DropdownOption>
					<DropdownOption value='approve-for-me'>Approve for me</DropdownOption>
					<DropdownOption value='full-access'>Full access</DropdownOption>
				</Dropdown>
			</label>
			<label>
				Agent input
				<Dropdown
					aria-label='Agent input'
					value={settings.acceptRecommendations ? "recommendations" : "ask"}
					disabled={settingsDisabled}
					onChange={(value) => change({ acceptRecommendations: value === "recommendations" })}
				>
					<DropdownOption value='ask'>Ask me</DropdownOption>
					<DropdownOption value='recommendations'>Accept recommendations</DropdownOption>
				</Dropdown>
			</label>
		</fieldset>
	);
}

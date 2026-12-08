import { modelProvidersSchema } from "@forge/contracts/model-providers";
import { taskAgentsSchema, type TaskAgent } from "@forge/contracts/task-agents";
import {
	resolveTicketWorkflowPreset,
	type TicketExecutionSettings,
	type TicketWorkflow,
} from "@forge/contracts/tickets";
import { useEffect, useState } from "react";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { useErrorState } from "../toasts/toasts.tsx";

export function TicketAgentSettings({
	api,
	settings,
	job,
	change,
	implementerChange,
	disabled,
	statusLocked,
}: {
	api: IWorkspaceApi;
	settings: TicketExecutionSettings;
	job?: TicketWorkflow;
	change: (value: TicketExecutionSettings) => void;
	implementerChange?: (value: TicketExecutionSettings) => void;
	disabled: boolean;
	statusLocked: boolean;
}) {
	const [catalog, setCatalog] = useState<{ agents: TaskAgent[]; providers: Set<string> }>();
	const [, setError] = useErrorState();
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
	return (
		<>
			<div className='ticket-agent-roles'>
				{(
					[
						["Implementer", "implementerAgentId", job?.implementationProvider, job?.implementerId],
						["Planner", "plannerAgentId", job?.planningProvider, job?.plannerId],
					] as const
				)
					.filter(
						([label]) =>
							label !== "Planner" || (resolveTicketWorkflowPreset(settings) !== "one-shot" && !job?.plan),
					)
					.map(([label, key, pin, thread]) => {
						const value = settings[key] ?? "";
						const saved = catalog?.agents.find((agent) => agent.id === value);
						// The In-progress status locks every row, except the Implementer handoff.
						const swappable = key === "implementerAgentId" && !!implementerChange;
						const locked = disabled || (!swappable && statusLocked) || (!swappable && (!!pin || !!thread));
						return (
							<label key={key}>
								{label}
								<select
									value={value}
									disabled={locked || !catalog}
									onChange={(event) =>
										(swappable ? implementerChange : change)({
											[key]: event.target.value || undefined,
										})
									}
								>
									<option value=''>{pin?.providerName ?? "Select an agent"}</option>
									{value && !choices.some((agent) => agent.id === value) && (
										<option value={value} disabled>
											{saved?.name ?? pin?.providerName ?? "Unavailable agent"}
											{saved?.retired ? " (retired)" : ""}
										</option>
									)}
									{choices.map((agent) => (
										<option key={agent.id} value={agent.id}>
											{agent.name}
										</option>
									))}
								</select>
							</label>
						);
					})}
			</div>
			<label>
				Permissions
				<select
					value={settings.permissions ?? "ask"}
					disabled={disabled || statusLocked}
					onChange={(event) =>
						change({ permissions: event.target.value as TicketExecutionSettings["permissions"] })
					}
				>
					<option value='ask'>Ask</option>
					<option value='approve-for-me'>Approve for me</option>
					<option value='full-access'>Full access</option>
				</select>
			</label>
		</>
	);
}

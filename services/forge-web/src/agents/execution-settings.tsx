import { resolveAgentSettings, type AgentOptions, type AgentSettings } from "@forge/contracts/agents";
import type { ReactNode } from "react";
import { createContext } from "react";

import { Dropdown, DropdownSurface } from "../dropdown.tsx";

export const AgentOptionsRevision = createContext(0);

export const ExecutionSettings = ({
	provider,
	providerName,
	notice,
	options,
	allowDefault,
	value,
	change,
	disabled,
}: {
	provider: ReactNode;
	providerName: string;
	notice?: ReactNode;
	options?: AgentOptions;
	allowDefault: boolean;
	value: AgentSettings;
	change: (value: AgentSettings) => void;
	disabled: boolean;
}) => {
	const model = options && resolveAgentSettings(options, value).model;
	return (
		<div className='chat-execution agent-composer-settings'>
			<Dropdown
				aria-label='Approval mode'
				value={value.permissions ?? "ask"}
				disabled={disabled || !options}
				onChange={(permissions) =>
					change({ ...value, permissions: permissions as AgentSettings["permissions"] })
				}
				options={[
					{ value: "ask", label: "Ask", matchingLabel: "Ask" },
					...(options?.supportsAutoReview !== false
						? [{ value: "approve-for-me", label: "Approve for me", matchingLabel: "Approve for me" }]
						: []),
					{ value: "full-access", label: "Full access", matchingLabel: "Full access" },
				]}
			/>
			<DropdownSurface
				label='Model settings'
				className='chat-model-trigger'
				trigger={`${providerName} · ${model?.name ?? "Default"} · ${value.reasoningEffort ?? "Default"}`}
			>
				{() => (
					<div className='chat-model-settings'>
						<label>Provider{provider}</label>
						<label>
							Model
							<Dropdown
								aria-label='Model'
								value={value.model ?? ""}
								disabled={disabled || !options}
								onChange={(model) =>
									change({ ...value, model: model || undefined, reasoningEffort: undefined })
								}
								options={[
									...(allowDefault
										? [{ value: "", label: "Default", matchingLabel: "Default" }]
										: []),
									...(options?.models.map(({ id, name }) => ({
										value: id,
										label: name,
										matchingLabel: name,
									})) ?? []),
								]}
							/>
						</label>
						<label>
							Thinking level
							<Dropdown
								aria-label='Thinking level'
								value={value.reasoningEffort ?? ""}
								disabled={disabled || !model?.supportedReasoningEfforts?.length}
								onChange={(reasoningEffort) =>
									change({ ...value, reasoningEffort: reasoningEffort || undefined })
								}
								options={[
									{ value: "", label: "Default", matchingLabel: "Default" },
									...(model?.supportedReasoningEfforts?.map(({ reasoningEffort }) => ({
										value: reasoningEffort,
										label: reasoningEffort,
										matchingLabel: reasoningEffort,
									})) ?? []),
								]}
							/>
						</label>
					</div>
				)}
			</DropdownSurface>
			{notice}
		</div>
	);
};

import { resolveAgentSettings, type AgentOptions, type AgentSettings } from "@forge/contracts/agents";
import type { ReactNode } from "react";
import { createContext } from "react";

export const AgentOptionsRevision = createContext(0);

export const ExecutionSettings = ({
	provider,
	notice,
	options,
	value,
	change,
	disabled,
}: {
	provider: ReactNode;
	notice?: ReactNode;
	options?: AgentOptions;
	value: AgentSettings;
	change: (value: AgentSettings) => void;
	disabled: boolean;
}) => {
	const model = options && resolveAgentSettings(options, value).model;
	return (
		<div className='chat-execution'>
			<label>
				Provider
				{provider}
			</label>
			<label>
				Model
				<select
					value={value.model ?? ""}
					disabled={disabled || !options}
					onChange={(event) =>
						change({ ...value, model: event.target.value || undefined, reasoningEffort: undefined })
					}
				>
					<option value=''>Default</option>
					{options?.models.map(({ id, name }) => (
						<option key={id} value={id}>
							{name}
						</option>
					))}
				</select>
			</label>
			<label>
				Thinking level
				<select
					value={value.reasoningEffort ?? ""}
					disabled={disabled || !model?.supportedReasoningEfforts?.length}
					onChange={(event) => change({ ...value, reasoningEffort: event.target.value || undefined })}
				>
					<option value=''>Default</option>
					{model?.supportedReasoningEfforts?.map(({ reasoningEffort }) => (
						<option key={reasoningEffort} value={reasoningEffort}>
							{reasoningEffort}
						</option>
					))}
				</select>
			</label>
			<label>
				Approval mode
				<select
					value={value.permissions ?? "ask"}
					disabled={disabled || !options}
					onChange={(event) =>
						change({ ...value, permissions: event.target.value as AgentSettings["permissions"] })
					}
				>
					<option value='ask'>Ask</option>
					{options?.supportsAutoReview !== false && <option value='approve-for-me'>Approve for me</option>}
					<option value='full-access'>Full access</option>
				</select>
			</label>
			{notice}
		</div>
	);
};

import type { UpstreamRecoveryStatus } from "@forge/contracts";
import { modelProvidersSchema } from "@forge/contracts/model-providers";
import { taskAgentsSchema, type TaskAgent } from "@forge/contracts/task-agents";
import { useEffect, useId, useRef, useState } from "react";

import { Conversation } from "../agents/agent-chat.tsx";
import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { Dropdown, DropdownOption } from "../dropdown.tsx";

export const recoveryActive = (state?: UpstreamRecoveryStatus | null) =>
	state !== null && state !== undefined && ["starting", "running", "publishing"].includes(state.phase);

export const recoveryOutcome = (state: UpstreamRecoveryStatus) => {
	switch (state.phase) {
		case "synced":
			return `${state.branch} synced with upstream.`;
		case "failed":
			return "Conflict recovery failed. Run Sync again to retry.";
		case "stale":
			return "The sync target changed. Run Sync again.";
		case "partial":
			return "The local branch advanced, but the push to upstream failed.";
		case "interrupted":
			return "Conflict recovery was interrupted. Run Sync again to retry.";
		case "publication-uncertain":
			return "Forge restarted during publication. Check the local and upstream branches before syncing again.";
		default:
			return undefined;
	}
};

export function UpstreamRecoveryDialog({
	api,
	state,
	starting,
	close,
	start,
}: {
	api: IWorkspaceApi;
	state: UpstreamRecoveryStatus;
	starting: boolean;
	close: () => void;
	start: (agentId: string) => void;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const title = useId();
	const [agentId, setAgentId] = useState("");
	const [catalog, setCatalog] = useState<TaskAgent[] | "unavailable">();
	const offered = state.phase === "offered";
	useEffect(() => {
		dialog.current?.showModal();
	}, []);
	useEffect(() => {
		if (!offered) return;
		let cancelled = false;
		void Promise.all([
			api.read("task-agents", taskAgentsSchema),
			api.read("model-providers", modelProvidersSchema),
		]).then(
			([agents, providers]) => {
				const available = new Set(
					providers.filter((provider) => !provider.retired).map((provider) => provider.id),
				);
				if (!cancelled)
					setCatalog(
						agents.filter(
							(agent) => !agent.retired && agent.models.some((model) => available.has(model.providerId)),
						),
					);
			},
			() => {
				if (!cancelled) setCatalog("unavailable");
			},
		);
		return () => {
			cancelled = true;
		};
	}, [api, offered]);
	const choices = Array.isArray(catalog) ? catalog : [];
	const placeholder =
		catalog === "unavailable"
			? "Agents unavailable"
			: !catalog
				? "Loading agents…"
				: choices.length
					? "Select an agent"
					: "No available agents";
	return (
		<dialog ref={dialog} className='ticket-dialog upstream-recovery-dialog' aria-labelledby={title} onClose={close}>
			<h3 id={title}>Resolve upstream conflicts</h3>
			{offered ? (
				<>
					<p>
						Forge couldn’t merge the local and upstream changes automatically. Choose an agent to resolve
						the conflicts and finish syncing.
					</p>
					<Dropdown
						aria-label='Agent'
						value={agentId}
						onChange={setAgentId}
						disabled={starting || !choices.length}
					>
						<DropdownOption value='' disabled>
							{placeholder}
						</DropdownOption>
						{choices.map((agent) => (
							<DropdownOption key={agent.id} value={agent.id}>
								{agent.name}
							</DropdownOption>
						))}
					</Dropdown>
				</>
			) : (
				<>
					{state.threadId && (
						<Conversation
							id={state.threadId}
							key={state.threadId}
							api={api}
							selected
							changed={() => {}}
							readOnly
							transcriptOnly
						/>
					)}
					<p role='status'>
						{recoveryOutcome(state)
							?? (state.phase === "publishing" ? "Publishing rebased commits…" : "Resolving conflicts…")}
					</p>
				</>
			)}
			<div className='ticket-dialog-actions'>
				<button type='button' autoFocus onClick={() => dialog.current?.close()}>
					{offered && !starting ? "Cancel" : "Close"}
				</button>
				{offered && (
					<button
						type='button'
						className='primary'
						disabled={starting || !choices.some(({ id }) => id === agentId)}
						onClick={() => start(agentId)}
					>
						Resolve Conflicts and Sync
					</button>
				)}
			</div>
		</dialog>
	);
}

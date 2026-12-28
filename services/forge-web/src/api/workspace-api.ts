import { projectChatCapacitySchema, projectChatRecoverySchema } from "@forge/contracts/agents";

export class ProjectChatCapacityError extends Error {
	constructor(readonly conflict: ReturnType<typeof projectChatCapacitySchema.parse>) {
		super("This provider is at capacity. Try again when a slot opens.");
	}
}

export class ProjectChatRecoveryError extends Error {
	constructor(readonly chatId: string) {
		super("Could not confirm the message status. Check the saved chat before sending again.");
	}
}

export interface IWorkspaceApi {
	read<T>(
		path: string,
		schema: { parse(value: unknown): T },
		method?: string,
		body?: unknown,
		signal?: AbortSignal,
	): Promise<T>;
}

export class WorkspaceApiError extends Error {
	constructor(
		message: string,
		readonly code: string | undefined,
	) {
		super(message);
	}
}

export class WorkspaceApi implements IWorkspaceApi {
	constructor(private readonly request: typeof fetch) {}
	async read<T>(
		path: string,
		schema: { parse(value: unknown): T },
		method = "GET",
		body?: unknown,
		signal?: AbortSignal,
	): Promise<T> {
		const response = await this.request(`/api/${path}`, {
			method,
			credentials: "same-origin",
			signal,
			headers: {
				accept: "application/json",
				...(body === undefined ? {} : { "content-type": "application/json" }),
			},
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		}).catch(() => {
			throw new Error("Cannot reach Forge. Check your connection and retry.");
		});
		const value: unknown = await response.json().catch(() => undefined);
		if (!response.ok) {
			if (response.status === 409) {
				const capacity = projectChatCapacitySchema.safeParse(value);
				if (capacity.success) throw new ProjectChatCapacityError(capacity.data);
			}
			if (response.status === 503) {
				const recovery = projectChatRecoverySchema.safeParse(value);
				if (recovery.success) throw new ProjectChatRecoveryError(recovery.data.chatId);
			}
			const error = typeof value === "object" && value !== null && "error" in value ? value.error : undefined;
			if (
				error === "worktree-recovery"
				&& typeof value === "object"
				&& value !== null
				&& "message" in value
				&& typeof value.message === "string"
			) {
				throw new WorkspaceApiError(value.message, error);
			}
			if (
				response.status === 409
				&& error === "upstream-sync-conflict"
				&& value
				&& typeof value === "object"
				&& "recoveryId" in value
			) {
				const recoveryId = upstreamRecoveryStartSchema.shape.recoveryId.safeParse(value.recoveryId);
				if (recoveryId.success) throw new UpstreamConflictError(recoveryId.data);
			}
			const messages: Record<string, string> = {
				"provider-required": "Select an available agent in ticket settings before continuing.",
				"provider-retired": "This model provider was removed. Select an active provider and retry.",
				"provider-not-found": "Model provider no longer exists. Select an active provider.",
				"provider-conflict": "A provider with this name or an OpenAI provider already exists.",
				"invalid-task-agent": "Check the agent name, provider, model, and thinking level.",
				"task-agent-conflict": "An active agent already has this name, or the agent was retired.",
				"task-agent-not-found": "This agent could not be found.",
				"task-agent-retired": "This agent has been retired.",
				"invalid-provider": "Check the provider name, URL ending in /v1, or comparison model.",
				"pipeline-invalid": "Branch, workflow or event is invalid. Refresh the pipeline selection.",
				"pipeline-busy": "Another pipeline is running. Wait for it to finish before retrying.",
				"pipeline-not-found": "Pipeline run no longer exists. Refresh recent runs.",
				"pipeline-unavailable": "Pipelines are unavailable. Retry after Forge restarts.",
				"docker-busy": "Docker cleanup is already running. Refresh to follow its progress.",
				"docker-reset-in-progress":
					"A Docker storage reset is already in progress. Refresh to follow its progress.",
				"docker-reset-pipeline-busy":
					"A pipeline is running. Wait for it to finish before resetting Docker storage.",
				"disk-usage-busy": "Disk cleanup is already running.",
				"disk-usage-unavailable": "Forge could not access disk usage or cleanup state.",
				"docker-unavailable": "Docker is unavailable. Refresh and retry.",
				"unsupported-settings":
					"The selected model or thinking level is unavailable, or the provider does not support the permission mode. Use Default for the model or thinking level, or choose an available permission mode. Your draft is preserved.",
				"agent-capacity":
					"Agent submission was stopped. Retry when the stop operation finishes. Your draft is preserved.",
				"agent-not-found": "Chat no longer exists. Refresh the chat list.",
				"agent-conflict": "Chat changed. Refresh its status before trying again. Your draft is preserved.",
				"agent-unavailable":
					"Chat unavailable. Check the connection and account. Your draft is preserved; load history before sending again.",
				"mock-read-only": "This preview is read-only. Changes require a running Forge backend.",
				"access-denied": "Sign in through PaaS as the configured owner.",
				"ticket-not-found": "Ticket no longer exists. Refresh the board.",
				"ticket-conflict":
					"This transition is not available. Wait for the current work or plan before retrying.",
				"ticket-unavailable": "Tickets are unavailable. Retry or check the server logs.",
				"ticket-workspace-invalid":
					"Open the ticket workspace and verify that its assigned branch is checked out.",
				"ticket-worktree-dirty": "Commit a checkpoint or resolve local changes before merging.",
				"ticket-git-in-progress":
					"Finish or abort the Git operation and resolve any index conflicts before retrying.",
				"ticket-ref-changed": "The ticket branch or main changed. Review the current commits before retrying.",
				"ticket-branch-diverged":
					"The ticket branch has diverged from main. Update it to allow a fast-forward, then retry.",
				"ticket-no-commits":
					"The ticket branch needs commits beyond its workspace base before it can be merged.",
				"epic-not-found": "Epic no longer exists. Refresh the backlog.",
				"epic-unavailable": "Epics are unavailable. Refresh and retry. Your edits are preserved.",
				"invalid-request": "Check the supplied values.",
				"settings-unavailable": "Forge settings are unavailable. Check the connection and retry.",
				"workspace-not-found": "Repository files no longer exist. Reopen the repository.",
				"workspace-conflict":
					"The branch changed. Your drafts are preserved. Copy them before discarding drafts to reload the branch.",
				"workspace-unavailable": "Repository files unavailable. Retry opening files.",
				"upstream-sync-unconfigured": "Upstream sync is unavailable for this repository.",
				"upstream-sync-unavailable":
					"Could not sync with upstream. Check that the target branches exist and the remote is readable, then try again.",
				"upstream-sync-busy": "Upstream sync is already running. Try again when it finishes.",
				"upstream-sync-conflict": "Forge and upstream cannot be merged automatically.",
				"upstream-recovery-missing": "Run Sync again to get a new conflict recovery offer.",
				"upstream-recovery-stale": "The recovery offer expired. Run Sync again.",
				"upstream-recovery-busy": "Sync is already running. Try again when it finishes.",
				"upstream-recovery-agent-unavailable": "The selected agent is unavailable. Choose another agent.",
				"upstream-sync-changed": "The local branch changed during sync. Review the branch and try again.",
				"upstream-sync-push-failed":
					"Could not push to upstream. Check the repository access and authentication.",
				"upstream-sync-push-failed-local-updated":
					"The local branch was updated, but the push to upstream failed. Check the repository access and authentication.",
				"file-conflict": "Your draft is preserved. Compare the server version before retrying.",
				"file-not-found": "Refresh the file tree.",
				"file-unsupported": "The file is binary, too large, or uses an unsupported path.",
				"revision-conflict": "Source refs changed. Refresh review before retrying.",
				"no-changes": "Commit your changes before creating a PR.",
				"pull-request-closed": "Reopen the PR before reviewing.",
				"pull-request-unavailable":
					"The source files are unavailable. Metadata and discussion remain available.",
				"pull-request-not-found": "Refresh the PR list.",
				"terminal-unavailable": "Shell unavailable. Check the supported Linux runtime and server logs.",
				"terminal-not-found": "Refresh shell status before retrying.",
				"terminal-conflict": "A live shell already exists. Refresh status and reconnect.",
				"terminal-capacity": "Close unused shells and retry.",
			};
			if (
				(error === "pipeline-invalid" || error === "github-actions-unavailable")
				&& typeof value === "object"
				&& value !== null
				&& "message" in value
				&& typeof value.message === "string"
			)
				throw new Error(value.message);
			const code = typeof error === "string" ? error : undefined;
			const message = code !== undefined && Object.hasOwn(messages, code) ? messages[code] : undefined;
			throw new WorkspaceApiError(message ?? "Request failed. Refresh and try again.", code);
		}
		try {
			return schema.parse(value);
		} catch {
			throw new Error("Unexpected server response. Refresh and try again.");
		}
	}
}
import { upstreamRecoveryStartSchema } from "@forge/contracts";

export class UpstreamConflictError extends Error {
	constructor(readonly recoveryId: string) {
		super("Forge and upstream cannot be merged automatically.");
	}
}

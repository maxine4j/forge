import type { Actor } from "../auth/types.ts";
import type { TicketWorkflowService } from "../tickets/ticket-workflow-service.ts";
import type { RemoteTestCompletion } from "./service.ts";
import type { RemoteTestStore } from "./store.ts";

/** Callback for RemoteTestService after a terminal result has been saved. */
export function remoteTestCompletionHandler(
	actor: Actor,
	store: Pick<RemoteTestStore, "decideCompletion">,
	workflow: Pick<TicketWorkflowService, "steerRemoteTestCompletion">,
): (completion: RemoteTestCompletion) => Promise<void> {
	return async (completion) => {
		const { jobId, threadId, status, exitCode } = completion;
		if (!(await store.decideCompletion(threadId, jobId))) return;
		const code = exitCode === null ? "Exit code unavailable." : `Exit code ${exitCode}.`;
		await workflow.steerRemoteTestCompletion(
			actor,
			completion,
			`Remote test ${jobId} finished with status ${status}. ${code} Use forge_remote_tests.get_logs.`,
		);
	};
}

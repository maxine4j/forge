import { gitShaSchema, type TicketDiff } from "@forge/contracts";
import type { Ticket } from "@forge/contracts/tickets";

import type { Actor } from "../auth/types.ts";
import type { IGitDiffClient } from "../repositories/git-diff-client.ts";
import type { IGitTransport } from "../repositories/git-transport.ts";
import type { ITicketWorkspaceDiffClient } from "../workspaces/workspace-diff-client.ts";
import type { WorkspaceService } from "../workspaces/workspace-service.ts";
import type { ITicketWorkflowStore } from "./ticket-workflow-store.ts";

export class TicketDiffService {
	constructor(
		private readonly workflows: Pick<ITicketWorkflowStore, "get">,
		private readonly workspaces: Pick<WorkspaceService, "withTicketDiff">,
		private readonly git: IGitTransport,
		private readonly diffs: IGitDiffClient,
		private readonly local: ITicketWorkspaceDiffClient,
	) {}
	async read(actor: Actor, ticket: Ticket): Promise<TicketDiff> {
		const workflow = await this.workflows.get(ticket.id);
		if (!workflow?.workspaceId || workflow.state === "resetting")
			return { status: "unavailable", reason: "no-branch" };
		try {
			return await this.workspaces.withTicketDiff(
				actor,
				workflow.workspaceId,
				workflow.executionRepositoryId ?? ticket.projectId,
				async (record, repository, checkout) => {
					let head: string;
					let baseSha: string;
					if (workflow.mergedSha) {
						head = gitShaSchema.parse(workflow.mergedSha);
						baseSha = gitShaSchema.parse(
							(
								await this.git.run([
									"--no-optional-locks",
									"-C",
									repository,
									"rev-parse",
									"--verify",
									`${head}^`,
								])
							).trim(),
						);
					} else {
						const ref = `refs/heads/${record.branch}`;
						const refs = await this.git.run([
							"--no-optional-locks",
							"-C",
							repository,
							"for-each-ref",
							"--format=%(refname) %(objectname)",
							ref,
						]);
						const tip = refs
							.split("\n")
							.find((line) => line.startsWith(`${ref} `))
							?.slice(ref.length + 1);
						if (!tip) return { status: "unavailable", reason: "no-branch" };
						head = gitShaSchema.parse(tip);
						baseSha = await this.local.mergeBase(repository, head);
					}
					const committed = await this.diffs.detailed(repository, [baseSha, head]);
					if (committed.status === "unavailable") return { status: "unavailable", reason: "git-unavailable" };
					const result: Extract<TicketDiff, { status: "ready" }> = {
						status: "ready",
						branch: workflow.mergedSha ? null : record.branch,
						baseSha,
						head,
						committed,
					};
					try {
						const path = await checkout();
						if (path) {
							result.staged = await this.diffs.detailed(path, ["--cached", head]);
							result.unstaged = await this.diffs.detailed(path, []);
							result.untracked = await this.local.detailedUntracked(path);
						}
					} catch {
						result.staged = result.unstaged = result.untracked = { status: "unavailable" };
					}
					return result;
				},
			);
		} catch {
			return { status: "unavailable", reason: "git-unavailable" };
		}
	}
}

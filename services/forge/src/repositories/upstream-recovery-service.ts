import { createLogger } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { UpstreamRecoveryStatus } from "@forge/contracts";
import { z } from "zod";

import type { AgentService } from "../agents/agent-service.ts";
import type { Actor } from "../auth/types.ts";
import type { ModelProviderSnapshot } from "../model-providers/types.ts";
import type { ITaskAgents } from "../task-agents/task-agent-service.ts";
import type { WorkspaceService } from "../workspaces/workspace-service.ts";
import type { UpstreamRecoveryTarget } from "./types.ts";
import type { IUpstreamRecoveryStore, UpstreamRecoveryRecord } from "./upstream-recovery-store.ts";
import type { UpstreamSyncClient } from "./upstream-sync-client.ts";

type StartResult = UpstreamRecoveryStatus | "missing" | "stale" | "busy" | "agent-unavailable";
type RecoveryAgents = Pick<
	AgentService,
	"createRecoveryThread" | "dispatchRecovery" | "recoveryTurn" | "finalAnswer" | "interruptRecovery"
>;
const active = (record?: UpstreamRecoveryRecord) =>
	record !== undefined && ["starting", "running", "publishing"].includes(record.phase);
const complete = z.strictObject({ status: z.literal("complete") });

function reportsCompletion(answer?: string): boolean {
	const line = answer?.trimEnd().split("\n").at(-1);
	if (!line) return false;
	try {
		return complete.safeParse(JSON.parse(line)).success;
	} catch {
		return false;
	}
}

export class UpstreamRecoveryService {
	private readonly log = createLogger(UpstreamRecoveryService.name);
	private readonly admissions = new Map<string, Promise<StartResult>>();
	private readonly workers = new Set<Promise<void>>();
	private readonly lifetime = new AbortController();

	constructor(
		private readonly store: IUpstreamRecoveryStore,
		private readonly git: Pick<UpstreamSyncClient, "matches" | "publish">,
		private readonly workspaces: Pick<WorkspaceService, "create" | "withRecoveryCheckout">,
		private readonly agents: RecoveryAgents,
		private readonly catalog: Pick<ITaskAgents, "resolve">,
		private readonly id: () => string,
		private readonly sleep: ISleep,
	) {}
	async status(projectId: string): Promise<UpstreamRecoveryStatus | null> {
		const record = await this.store.get(projectId);
		return record ? this.publicStatus(record) : null;
	}
	async beforeSync(projectId: string): Promise<boolean> {
		if (this.admissions.has(projectId)) return false;
		const record = await this.store.get(projectId);
		if (active(record) || this.admissions.has(projectId)) return false;
		if (record?.phase === "offered") await this.store.save({ ...record, phase: "stale" });
		return true;
	}
	async offer(projectId: string, target: UpstreamRecoveryTarget): Promise<string> {
		const id = this.id();
		await this.store.save({ ...target, projectId, id, phase: "offered" });
		return id;
	}
	async start(
		actor: Actor,
		projectId: string,
		recoveryId: string,
		agentId: string,
		syncing: () => boolean,
	): Promise<StartResult> {
		const pending = this.admissions.get(projectId);
		if (pending) {
			const result = await pending;
			if (typeof result !== "string" && result.id === recoveryId) return result;
			return this.start(actor, projectId, recoveryId, agentId, syncing);
		}
		const admission = this.claim(actor, projectId, recoveryId, agentId, syncing);
		this.admissions.set(projectId, admission);
		try {
			return await admission;
		} finally {
			this.admissions.delete(projectId);
		}
	}
	private async claim(
		actor: Actor,
		projectId: string,
		recoveryId: string,
		agentId: string,
		syncing: () => boolean,
	): Promise<StartResult> {
		const record = await this.store.get(projectId);
		if (!record || record.id !== recoveryId) return "missing";
		if (active(record)) return this.publicStatus(record);
		if (record.phase !== "offered") return "stale";
		if (syncing() || this.lifetime.signal.aborted) return "busy";
		const snapshot = await this.catalog.resolve(actor, agentId).catch(() => undefined);
		if (!snapshot) return "agent-unavailable";
		if (!(await this.git.matches(projectId, record))) {
			await this.store.save({ ...record, phase: "stale" });
			return "stale";
		}
		record.phase = "starting";
		record.agentId = agentId;
		if (!(await this.store.claim(record))) return (await this.status(projectId)) ?? "missing";
		const worker = this.run(actor, record, snapshot).catch((err: unknown) =>
			this.log.error({ err, projectId }, "Could not settle upstream recovery"),
		);
		this.workers.add(worker);
		void worker.then(() => this.workers.delete(worker));
		return this.publicStatus(record);
	}
	private async run(actor: Actor, record: UpstreamRecoveryRecord, snapshot: ModelProviderSnapshot): Promise<void> {
		const save = async (phase: UpstreamRecoveryStatus["phase"]) => {
			await this.store.save({ ...record, phase });
			record.phase = phase;
		};
		const { projectId, localHead, remoteHead } = record;
		try {
			const workspace = await this.workspaces.create(
				actor,
				projectId,
				{ name: "Resolve upstream conflicts" },
				async (id) => {
					record.workspaceId = id;
					await save("starting");
				},
				localHead,
			);
			if (this.lifetime.signal.aborted) return;
			const threadId = await this.agents.createRecoveryThread(actor, projectId, workspace.id, snapshot);
			record.threadId = threadId;
			await save("starting");
			if (this.lifetime.signal.aborted) return;
			record.turnId = await this.agents.dispatchRecovery(
				actor,
				threadId,
				[
					`Rebase all local-only commits from ${localHead} onto upstream commit ${remoteHead} in this checkout.`,
					"Resolve conflicts while preserving the intent of both sides. Leave the assigned branch checked out with a clean, committed worktree.",
					"Work only in this checkout. Forge owns publication. Do not change any other branch, fetch, push, or change repository configuration.",
					"Keep credentials, remote URLs, and absolute paths out of your report.",
					"If Git needs a committer identity, use command-scoped configuration for Forge <forge@localhost>.",
					'End your answer with exactly {"status":"complete"} on the final nonblank line, or {"status":"incomplete"} if you cannot finish.',
				].join("\n"),
				snapshot,
			);
			await save("running");
			while (!this.lifetime.signal.aborted) {
				const turn = await this.agents.recoveryTurn(actor, threadId);
				if (turn.status === "running") {
					await this.sleep(500, this.lifetime.signal);
					continue;
				}
				if (turn.status === "completed" && record.turnId && turn.turnId === record.turnId) {
					const answer = await this.agents.finalAnswer(actor, threadId, record.turnId);
					if (reportsCompletion(answer) && !this.lifetime.signal.aborted) {
						await this.workspaces.withRecoveryCheckout(actor, workspace.id, async (path, assertIdle) => {
							const result = await this.git.publish(projectId, record, path, assertIdle, async () => {
								if (this.lifetime.signal.aborted) throw new Error("Recovery stopped");
								await save("publishing");
							});
							await save(
								result.outcome === "synced"
									? "synced"
									: result.outcome === "changed"
										? "stale"
										: result.outcome === "push-failed" && result.localUpdated
											? "partial"
											: "failed",
							);
						});
						return;
					}
				}
				if (["waiting", "uncertain", "creating"].includes(turn.status))
					await this.agents.interruptRecovery(actor, threadId);
				await save(turn.status === "interrupted" ? "interrupted" : "failed");
				return;
			}
		} catch (err) {
			if (this.lifetime.signal.aborted) return;
			if (record.threadId && record.phase === "starting")
				await this.agents.interruptRecovery(actor, record.threadId).catch(() => {});
			this.log.warn({ err, projectId }, "Upstream recovery failed");
			await save(record.phase === "publishing" ? "publication-uncertain" : "failed");
		}
	}
	async recover(actor: Actor): Promise<void> {
		for (const record of await this.store.active()) {
			if (record.threadId)
				await this.agents
					.interruptRecovery(actor, record.threadId)
					.catch((err: unknown) =>
						this.log.warn(
							{ err, projectId: record.projectId },
							"Could not interrupt upstream recovery turn",
						),
					);
			await this.store.save({
				...record,
				phase: record.phase === "publishing" ? "publication-uncertain" : "interrupted",
			});
		}
	}
	async close(): Promise<void> {
		this.lifetime.abort();
		await Promise.allSettled(this.admissions.values());
		await Promise.allSettled(this.workers);
	}
	private publicStatus({ id, branch, phase, threadId }: UpstreamRecoveryRecord): UpstreamRecoveryStatus {
		return { id, branch, phase, ...(threadId && { threadId }) };
	}
}

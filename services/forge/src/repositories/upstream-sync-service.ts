import { projectIdSchema, type UpstreamSyncStatus } from "@forge/contracts";

import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import { InvalidProjectError, ProjectNotFoundError, ProjectUnavailableError } from "../projects/errors.ts";
import type { ProjectRecord } from "../projects/types.ts";
import type { IRepositoryClient } from "./repository-client.ts";
import type { UpstreamSyncResult } from "./types.ts";
import type { UpstreamRecoveryService } from "./upstream-recovery-service.ts";
import type { IUpstreamSyncClient } from "./upstream-sync-client.ts";

interface ISyncProjects {
	get(id: string): Promise<ProjectRecord | undefined>;
}

export interface IUpstreamSyncService {
	status(actor: Actor, id: string): Promise<UpstreamSyncStatus>;
	sync(
		actor: Actor,
		id: string,
		force?: boolean,
	): Promise<(UpstreamSyncResult & { recoveryId?: string }) | { outcome: "unconfigured" | "unavailable" | "busy" }>;
	recoveryStatus(actor: Actor, id: string): ReturnType<UpstreamRecoveryService["status"]>;
	startRecovery(
		actor: Actor,
		id: string,
		recoveryId: string,
		agentId: string,
	): ReturnType<UpstreamRecoveryService["start"]>;
}

export class UpstreamSyncService implements IUpstreamSyncService {
	private readonly reads = new Map<string, Promise<UpstreamSyncStatus>>();
	private syncing?: string;
	private idle: Promise<void> = Promise.resolve();
	private releaseIdle?: () => void;
	private automaticTail: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly client: IUpstreamSyncClient,
		private readonly projects: ISyncProjects,
		private readonly access: IAccessService,
		private readonly repositories: Pick<IRepositoryClient, "hasUpstream">,
		private readonly recovery?: Pick<UpstreamRecoveryService, "beforeSync" | "offer" | "status" | "start">,
	) {}
	async status(actor: Actor, id: string): Promise<UpstreamSyncStatus> {
		if (!(await this.eligible(actor, id))) return { state: "unconfigured" };
		const pending = this.reads.get(id);
		if (pending) return pending;
		const read = this.client
			.status(id)
			.then((counts): UpstreamSyncStatus => ({ state: "ready", ...counts }))
			.catch((): UpstreamSyncStatus => ({ state: "unavailable" }))
			.finally(() => this.reads.delete(id));
		this.reads.set(id, read);
		return read;
	}
	async sync(actor: Actor, id: string, force = false): ReturnType<IUpstreamSyncService["sync"]> {
		if (!(await this.eligible(actor, id))) return { outcome: "unconfigured" };
		if (this.syncing) return { outcome: "busy" };
		this.acquire(id);
		try {
			if (this.recovery && !(await this.recovery.beforeSync(id))) return { outcome: "busy" };
			const result = await this.client.sync(id, force);
			if (result.outcome === "conflict") {
				const recoveryId = result.target && this.recovery && (await this.recovery.offer(id, result.target));
				return { outcome: "conflict", ...(recoveryId && { recoveryId }) };
			}
			return result;
		} catch {
			return { outcome: "unavailable" };
		} finally {
			this.release();
		}
	}
	/**
	 * Serialize post-merge requests and wait for an interactive sync to finish. `landedSha` is the merge commit
	 * Forge recorded on local `main`; the client publishes it only while that commit stays on local `main`.
	 */
	afterMerge(actor: Actor, id: string, landedSha: string): ReturnType<IUpstreamSyncService["sync"]> {
		const operation = this.automaticTail.then(async () => {
			try {
				if (!(await this.eligible(actor, id))) return { outcome: "unconfigured" as const };
				while (this.syncing) await this.idle;
				this.acquire(id);
				try {
					if (this.recovery && !(await this.recovery.beforeSync(id))) return { outcome: "busy" as const };
					const result = await this.client.sync(id, false, landedSha);
					if (result.outcome === "conflict") {
						const recoveryId =
							result.target && this.recovery && (await this.recovery.offer(id, result.target));
						return { outcome: "conflict" as const, ...(recoveryId && { recoveryId }) };
					}
					return result;
				} finally {
					this.release();
				}
			} catch {
				return { outcome: "unavailable" as const };
			}
		});
		this.automaticTail = operation.catch(() => {});
		return operation;
	}
	private acquire(id: string): void {
		this.syncing = id;
		this.idle = new Promise<void>((resolve) => {
			this.releaseIdle = resolve;
		});
	}
	private release(): void {
		this.syncing = undefined;
		this.releaseIdle?.();
		this.releaseIdle = undefined;
	}
	async recoveryStatus(actor: Actor, id: string): ReturnType<IUpstreamSyncService["recoveryStatus"]> {
		await this.requireProject(actor, id);
		return this.recovery?.status(id) ?? null;
	}
	async startRecovery(
		actor: Actor,
		id: string,
		recoveryId: string,
		agentId: string,
	): ReturnType<IUpstreamSyncService["startRecovery"]> {
		await this.requireProject(actor, id);
		return this.recovery?.start(actor, id, recoveryId, agentId, () => this.syncing === id) ?? "missing";
	}
	private async eligible(actor: Actor, id: string): Promise<boolean> {
		await this.requireProject(actor, id);
		return this.repositories.hasUpstream(id);
	}
	private async requireProject(actor: Actor, id: string): Promise<void> {
		this.access.assertOwner(actor);
		if (!projectIdSchema.safeParse(id).success) throw new InvalidProjectError();
		const project = await this.projects.get(id);
		if (!project) throw new ProjectNotFoundError();
		if (project.status !== "ready") throw new ProjectUnavailableError();
	}
}

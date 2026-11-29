import { createLogger } from "@forge/backend-infrastructure/logger";
import { workspaceSchema } from "@forge/contracts";
import {
	diskCleanupSchema,
	type DiskCleanupResult,
	type DiskEntry,
	type DiskUsage,
	type DockerDiskRow,
} from "@forge/contracts/settings";

import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import type { WorkspaceRecord } from "../workspaces/types.ts";
import type { IDiskCatalog } from "./disk-catalog.ts";
import type { IDiskFiles } from "./disk-files.ts";

export class DiskUsageError extends Error {
	constructor(
		readonly code: "invalid-request" | "disk-usage-busy" | "disk-usage-unavailable",
		options?: ErrorOptions,
	) {
		super(code, options);
	}
}
interface IWorkspaceStorage {
	list(): Promise<WorkspaceRecord[]>;
	get(id: string): Promise<WorkspaceRecord | undefined>;
	exclusive<T>(work: () => Promise<T>): Promise<T>;
	purge(record: WorkspaceRecord): Promise<void>;
}
interface IPipelineStorage {
	storageBusy(): boolean;
	withStorageMaintenance<T>(work: () => Promise<T>): Promise<T>;
}
interface ITerminalStorage {
	liveWorkspaceIds(): ReadonlySet<string>;
	withStorageMaintenance<T>(work: (live: ReadonlySet<string>) => Promise<T>): Promise<T>;
}
export interface IDiskUsageService {
	read(actor: Actor): Promise<DiskUsage>;
	cleanup(actor: Actor, input: unknown): Promise<DiskCleanupResult>;
}
type ResourceEntry = Omit<DiskEntry, "bytes" | "kind"> & { kind: "artifact" | "worktree" };
const orphanClaimSchema = workspaceSchema.pick({ id: true, projectId: true, branch: true });

export class DiskUsageService implements IDiskUsageService {
	private scan: Promise<DiskUsage> | undefined;
	private cleaning = false;
	private readonly log = createLogger(DiskUsageService.name);
	constructor(
		private readonly access: IAccessService,
		private readonly files: IDiskFiles,
		private readonly catalog: IDiskCatalog,
		private readonly workspaces: IWorkspaceStorage,
		private readonly pipelines: IPipelineStorage,
		private readonly terminals: ITerminalStorage,
		private readonly readDocker: () => Promise<DockerDiskRow[]>,
		private readonly agentsBusy: () => boolean,
		private readonly readDockerMounts: () => Promise<string[]>,
	) {}
	async read(actor: Actor): Promise<DiskUsage> {
		this.access.assertOwner(actor);
		this.scan ??= this.inventory()
			.catch((cause: unknown) => {
				throw new DiskUsageError("disk-usage-unavailable", { cause });
			})
			.finally(() => {
				this.scan = undefined;
			});
		return this.scan;
	}
	async cleanup(actor: Actor, input: unknown): Promise<DiskCleanupResult> {
		this.access.assertOwner(actor);
		const parsed = diskCleanupSchema.safeParse(input);
		if (!parsed.success) throw new DiskUsageError("invalid-request");
		const request = parsed.data;
		if (request.mode === "item" && request.target.kind === "cache" && !this.files.hasCache(request.target.id))
			throw new DiskUsageError("invalid-request");
		if (this.cleaning) throw new DiskUsageError("disk-usage-busy");
		this.cleaning = true;
		try {
			const result: DiskCleanupResult = { removed: 0, skipped: 0, failures: [] };
			if (request.mode === "item" && request.target.kind === "cache") {
				const { id } = request.target;
				await this.attempt(result, id, () =>
					this.terminals.withStorageMaintenance(async (live) => {
						if (live.size || this.agentsBusy() || this.pipelines.storageBusy()) return false;
						return this.pipelines.withStorageMaintenance(async () => {
							if (this.files.isBound("cache", id, await this.readDockerMounts())) return false;
							return this.files.remove("cache", id);
						});
					}),
				);
				return result;
			}
			const records = new Map((await this.workspaces.list()).map((record) => [record.id, record]));
			const entries = await this.resources(
				records,
				this.terminals.liveWorkspaceIds(),
				await this.readDockerMounts(),
			);
			const targets = entries.filter((entry) =>
				request.mode === "item"
					? entry.id === request.target.id && entry.kind === request.target.kind
					: entry.canDelete && (request.mode === "unused" || entry.status === "orphaned"),
			);
			if (request.mode === "item" && !targets.length) result.skipped++;
			for (const entry of targets) {
				await this.attempt(result, entry.label, async () => {
					if (entry.kind === "artifact") {
						if (this.pipelines.storageBusy()) return false;
						return this.pipelines.withStorageMaintenance(async () => {
							const current = await this.artifact(entry.id, await this.readDockerMounts());
							if (
								current.status === "in-use"
								|| (request.mode === "orphaned" && current.status !== "orphaned")
							)
								return false;
							return this.files.remove("artifact", entry.id);
						});
					}
					return this.terminals.withStorageMaintenance((live) =>
						this.workspaces.exclusive(async () => {
							const record = await this.workspaces.get(entry.id);
							const current = await this.worktree(
								entry.id,
								record,
								live,
								await this.catalog.pinnedWorkspaces(),
								await this.readDockerMounts(),
							);
							if (!current.canDelete || (request.mode === "orphaned" && current.status !== "orphaned"))
								return false;
							const owned = record ?? (await this.orphanRecord(entry.id));
							if (!owned) return false;
							await this.files.verifyWorktreeRemoval(entry.id);
							await this.workspaces.purge(owned);
							return true;
						}),
					);
				});
			}
			return result;
		} catch (cause) {
			throw new DiskUsageError("disk-usage-unavailable", { cause });
		} finally {
			this.cleaning = false;
		}
	}
	private async attempt(result: DiskCleanupResult, label: string, work: () => Promise<boolean>): Promise<void> {
		try {
			if (await work()) result.removed++;
			else result.skipped++;
		} catch (err) {
			this.log.warn({ err, label }, "Disk cleanup item failed");
			result.failures.push(label);
		}
	}
	private async inventory(): Promise<DiskUsage> {
		const [records, filesystem, docker, fixed, mounts] = await Promise.all([
			this.workspaces.list(),
			this.files.filesystem(),
			this.readDocker().catch(() => null),
			this.files.fixed(),
			this.readDockerMounts().catch(() => null),
		]);
		const live = this.terminals.liveWorkspaceIds();
		const resources = await this.resources(
			new Map(records.map((record) => [record.id, record])),
			live,
			mounts ?? [],
		);
		const entries: DiskEntry[] = [];
		for (const entry of resources) {
			entries.push({
				...entry,
				canDelete: entry.canDelete && mounts !== null,
				bytes: await this.files.size(entry.kind, entry.id),
			});
		}
		const sharedBusy = live.size || this.agentsBusy() || this.pipelines.storageBusy();
		return {
			filesystem,
			docker,
			pipelineBusy: this.pipelines.storageBusy(),
			mountCheckAvailable: mounts !== null,
			entries: entries.concat(
				fixed.map((entry) => {
					if (entry.kind !== "cache") return entry;
					if (sharedBusy || this.files.isBound("cache", entry.id, mounts ?? []))
						return { ...entry, status: "in-use", canDelete: false };
					return { ...entry, canDelete: entry.canDelete && mounts !== null };
				}),
			),
		};
	}
	private async resources(
		records: ReadonlyMap<string, WorkspaceRecord>,
		live: ReadonlySet<string>,
		mounts: readonly string[],
	): Promise<ResourceEntry[]> {
		const [pinned, worktrees, artifacts] = await Promise.all([
			this.catalog.pinnedWorkspaces(),
			this.files.entries("worktree"),
			this.files.entries("artifact"),
		]);
		const entries: ResourceEntry[] = [];
		for (const id of worktrees) entries.push(await this.worktree(id, records.get(id), live, pinned, mounts));
		for (const id of artifacts) entries.push(await this.artifact(id, mounts));
		return entries;
	}
	private async worktree(
		id: string,
		record: WorkspaceRecord | undefined,
		live: ReadonlySet<string>,
		pinned: ReadonlySet<string>,
		mounts: readonly string[],
	): Promise<ResourceEntry> {
		const recorded = record?.status ?? "orphaned";
		const inUse =
			live.has(id) || pinned.has(id) || recorded === "creating" || this.files.isBound("worktree", id, mounts);
		const status = inUse ? "in-use" : recorded;
		const canDelete =
			!inUse && status !== "ready" && (record !== undefined || (await this.orphanRecord(id)) !== undefined);
		return { kind: "worktree", id, label: record?.name ?? id, status, canDelete };
	}
	private async artifact(id: string, mounts: readonly string[]): Promise<ResourceEntry> {
		const state = await this.catalog.pipelineState(id);
		const busy = state === "pending" || state === "running" || this.files.isBound("artifact", id, mounts);
		const status = busy
			? "in-use"
			: !state
				? "orphaned"
				: ["failed", "interrupted"].includes(state)
					? "failed"
					: "idle";
		return { kind: "artifact", id, label: id, status, canDelete: !busy && !this.pipelines.storageBusy() };
	}
	private async orphanRecord(id: string): Promise<WorkspaceRecord | undefined> {
		try {
			const content = await this.files.claim(id);
			const claim = content && orphanClaimSchema.safeParse(JSON.parse(content));
			if (!claim || !claim.success || claim.data.id !== id || claim.data.branch !== `forge/workspace/${id}`)
				return undefined;
			return { ...claim.data, name: id, createdAt: "1970-01-01T00:00:00.000Z", status: "archived" };
		} catch {
			return undefined;
		}
	}
}

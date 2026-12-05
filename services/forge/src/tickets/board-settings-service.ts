import {
	boardSettingsUpdateSchema,
	defaultBoardSettings,
	type BoardSettings,
	type BoardSettingsUpdate,
	type BoardStop,
	projectBoardSettingsSchema,
} from "@forge/contracts/tickets";

import type { IAgentStop } from "../agents/agent-service.ts";
import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import type { PipelineService } from "../pipelines/pipeline-service.ts";
import type { BoardSettingsStore, IBoardSettingsStore } from "./board-settings-store.ts";
import { TicketError } from "./errors.ts";

export interface IBoardSettingsService {
	get(actor: Actor): BoardSettings;
	update(actor: Actor, input: BoardSettingsUpdate): Promise<BoardSettings>;
	stop(actor: Actor): Promise<BoardStop>;
}

export class ProjectBoardSettingsService {
	constructor(
		private readonly store: Pick<BoardSettingsStore, "loadProject" | "saveProject">,
		private readonly pipelines: Pick<PipelineService, "requiredWorkflows">,
		private readonly access: IAccessService,
		private readonly serialize: <T>(operation: () => Promise<T>) => Promise<T>,
		private readonly wake: () => void,
	) {}
	async get(actor: Actor, projectId: string) {
		this.access.assertOwner(actor);
		return this.serialize(async () => {
			const discovery = await this.pipelines.requiredWorkflows(actor, projectId);
			const { requiredWorkflowPath } = await this.store.loadProject(projectId);
			return this.view(requiredWorkflowPath, discovery);
		});
	}
	async update(actor: Actor, projectId: string, path: string | null) {
		this.access.assertOwner(actor);
		return this.serialize(async () => {
			const discovery = await this.pipelines.requiredWorkflows(actor, projectId);
			if (path !== null && !discovery.workflows.some((workflow) => workflow.path === path))
				throw new TicketError("invalid-request");
			await this.store.saveProject(projectId, path);
			this.wake();
			return this.view(path, discovery);
		});
	}
	private view(path: string | null, discovery: Awaited<ReturnType<PipelineService["requiredWorkflows"]>>) {
		return projectBoardSettingsSchema.parse({
			...discovery,
			requiredWorkflowPath: path,
			unavailableReason:
				discovery.unavailableReason
				?? (path && !discovery.workflows.some((workflow) => workflow.path === path)
					? "The saved workflow no longer declares push on local main or is missing."
					: null),
		});
	}
}

export class BoardSettingsService implements IBoardSettingsService {
	private settings: BoardSettings = { ...defaultBoardSettings };
	private tail: Promise<unknown> = Promise.resolve();

	constructor(
		private readonly store: IBoardSettingsStore,
		private readonly agents: IAgentStop,
		private readonly access: IAccessService,
		private readonly wake: () => void,
	) {}
	async initialize(): Promise<void> {
		this.settings = await this.store.load();
	}
	dispatchMode(): BoardSettings["dispatch"] {
		return this.settings.dispatch;
	}
	maxInProgressLimit(): BoardSettings["maxInProgressTickets"] {
		return this.settings.maxInProgressTickets;
	}
	get(actor: Actor): BoardSettings {
		this.access.assertOwner(actor);
		return { ...this.settings };
	}
	async update(actor: Actor, input: BoardSettingsUpdate): Promise<BoardSettings> {
		this.access.assertOwner(actor);
		const parsed = boardSettingsUpdateSchema.safeParse(input);
		if (!parsed.success) throw new TicketError("invalid-request");
		return this.serialize(async () => {
			const settings = {
				dispatch: parsed.data.dispatch ?? this.settings.dispatch,
				maxInProgressTickets: parsed.data.maxInProgressTickets ?? this.settings.maxInProgressTickets,
				autoSyncMain: parsed.data.autoSyncMain ?? this.settings.autoSyncMain,
			};
			await this.apply(settings);
			return { ...settings };
		});
	}
	async stop(actor: Actor): Promise<BoardStop> {
		this.access.assertOwner(actor);
		return this.serialize(async () => {
			const settings = { ...this.settings, dispatch: "stopped" } as const;
			await this.apply(settings);
			return { settings, ...(await this.agents.stopAll(actor)) };
		});
	}
	private async apply(settings: BoardSettings): Promise<void> {
		const previous = this.settings;
		await this.store.save(settings);
		this.settings = settings;
		const resumed = previous.dispatch !== settings.dispatch && settings.dispatch !== "stopped";
		if (previous.maxInProgressTickets !== settings.maxInProgressTickets || resumed) this.wake();
	}
	private serialize<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.tail.then(operation);
		this.tail = result.catch(() => {});
		return result;
	}
}

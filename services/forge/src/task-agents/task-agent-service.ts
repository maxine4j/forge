import { resolveAgentSettings, type AgentSettings } from "@forge/contracts/agents";
import { inferenceProviderSchema } from "@forge/contracts/settings";
import {
	agentAvatarColours,
	taskAgentInputSchema,
	type TaskAgent,
	type TaskAgentModel,
} from "@forge/contracts/task-agents";

import { AgentError } from "../agents/errors.ts";
import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import { ModelProviderError } from "../model-providers/errors.ts";
import { inferenceConfiguration, type IModelProviderService } from "../model-providers/model-provider-service.ts";
import type { ModelProviderSnapshot } from "../model-providers/types.ts";
import type { ITaskAgentStore } from "./task-agent-store.ts";

export class TaskAgentError extends Error {
	constructor(
		readonly status: 400 | 404 | 409,
		code: string,
	) {
		super(code);
	}
}

export interface ITaskAgents {
	list(actor: Actor): Promise<TaskAgent[]>;
	/** Includes retired agents so existing assignments keep their display identity. */
	get(actor: Actor, id: string): Promise<TaskAgent | undefined>;
	save(actor: Actor, input: unknown, id?: string): Promise<TaskAgent>;
	retire(actor: Actor, id: string): Promise<void>;
	/**
	 * First active agent other than the current assignee, in `list` order, with a configured model on an
	 * active provider of kind `ollama`; capacity and worker health never change the selection.
	 */
	quotaReplacement(actor: Actor, currentAgentId?: string): Promise<TaskAgent | undefined>;
	/** Whether the given agent is still a valid owner-directed quota replacement target. */
	isQuotaReplacement(actor: Actor, agentId: string, currentAgentId?: string): Promise<boolean>;
	resolve(actor: Actor, id?: string, permissions?: AgentSettings["permissions"]): Promise<ModelProviderSnapshot>;
	candidates(
		actor: Actor,
		id: string | undefined,
		permissions?: AgentSettings["permissions"],
	): AsyncIterable<{ snapshot: ModelProviderSnapshot; providerId: string; limit: number; agentLimit: number | null }>;
}

export class TaskAgentService implements ITaskAgents {
	constructor(
		private readonly store: ITaskAgentStore,
		private readonly providers: IModelProviderService,
		private readonly access: IAccessService,
		private readonly id: () => string,
		private readonly randomIndex: (length: number) => number,
		private readonly serialize: <T>(operation: () => Promise<T>) => Promise<T> = (operation) => operation(),
		private readonly wake: () => void = () => {},
	) {}
	async list(actor: Actor): Promise<TaskAgent[]> {
		this.access.assertOwner(actor);
		const agents = await this.store.list();
		return agents.toSorted(
			(left, right) =>
				left.name.localeCompare(right.name, "en", { sensitivity: "base" })
				|| (left.id < right.id ? -1 : left.id > right.id ? 1 : 0),
		);
	}
	get(actor: Actor, id: string): Promise<TaskAgent | undefined> {
		this.access.assertOwner(actor);
		return this.store.get(id);
	}
	async quotaReplacement(actor: Actor, currentAgentId?: string): Promise<TaskAgent | undefined> {
		this.access.assertOwner(actor);
		for (const agent of await this.list(actor)) {
			if (agent.id === currentAgentId || agent.retired) continue;
			if (await this.hasOllamaModel(actor, agent)) return agent;
		}
		return undefined;
	}
	async isQuotaReplacement(actor: Actor, agentId: string, currentAgentId?: string): Promise<boolean> {
		this.access.assertOwner(actor);
		const agent = await this.store.get(agentId);
		if (!agent || agent.retired || agent.id === currentAgentId) return false;
		return this.hasOllamaModel(actor, agent);
	}
	private async hasOllamaModel(actor: Actor, agent: TaskAgent): Promise<boolean> {
		for (const entry of agent.models) {
			if (!entry.model) continue;
			try {
				if ((await this.providers.require(actor, entry.providerId)).kind === "ollama") return true;
			} catch (error) {
				if (!(error instanceof ModelProviderError)) throw error;
			}
		}
		return false;
	}
	async save(actor: Actor, input: unknown, id?: string): Promise<TaskAgent> {
		this.access.assertOwner(actor);
		const parsed = taskAgentInputSchema.safeParse(input);
		if (!parsed.success) throw new TaskAgentError(400, "invalid-task-agent");
		return this.serialize(async () => {
			const previous = id === undefined ? undefined : await this.active(id);
			for (const entry of parsed.data.models) {
				if (
					previous?.models.some(
						(saved) =>
							saved.providerId === entry.providerId
							&& saved.model === entry.model
							&& saved.reasoningEffort === entry.reasoningEffort,
					)
				)
					continue;
				await this.validateModel(actor, entry);
			}
			const agent = {
				...parsed.data,
				id: id ?? this.id(),
				retired: false,
				avatarColour:
					parsed.data.avatarColour
					?? previous?.avatarColour
					?? agentAvatarColours.at(this.randomIndex(agentAvatarColours.length))!,
				avatarSymbol: parsed.data.avatarSymbol ?? previous?.avatarSymbol ?? "Robot",
				maxConcurrentTickets:
					parsed.data.maxConcurrentTickets !== undefined
						? parsed.data.maxConcurrentTickets
						: previous
							? previous.maxConcurrentTickets
							: 1,
			};
			await this.write(agent);
			this.wake();
			return agent;
		});
	}
	private async validateModel(actor: Actor, settings: TaskAgentModel): Promise<void> {
		if (!settings.model) throw new TaskAgentError(400, "invalid-task-agent");
		try {
			const provider = await this.providers.require(actor, settings.providerId);
			const valid =
				provider.kind === "ollama"
					? settings.reasoningEffort === undefined
						&& inferenceProviderSchema.options[1].shape.model.safeParse(settings.model).success
					: resolveAgentSettings(await this.providers.options(actor, provider.id), settings).supported;
			if (!valid) throw new TaskAgentError(400, "invalid-task-agent");
		} catch (error) {
			if (error instanceof ModelProviderError) throw new TaskAgentError(400, "invalid-task-agent");
			throw error;
		}
	}
	async retire(actor: Actor, id: string): Promise<void> {
		this.access.assertOwner(actor);
		await this.serialize(async () => {
			if (!(await this.store.retire(id))) {
				if (await this.store.get(id)) throw new TaskAgentError(409, "task-agent-retired");
				throw new TaskAgentError(404, "task-agent-not-found");
			}
		});
	}
	async resolve(
		actor: Actor,
		id?: string,
		permissions?: AgentSettings["permissions"],
	): Promise<ModelProviderSnapshot> {
		for await (const { snapshot } of this.candidates(actor, id, permissions)) return snapshot;
		throw new ModelProviderError("provider-required");
	}
	async *candidates(actor: Actor, id: string | undefined, permissions?: AgentSettings["permissions"]) {
		this.access.assertOwner(actor);
		const agent = id ? await this.store.get(id) : undefined;
		if (!agent || agent.retired) return;
		for (const entry of agent.models) {
			try {
				const provider = await this.providers.require(actor, entry.providerId);
				const configuration = inferenceConfiguration(provider, entry.model);
				const options = await this.providers.snapshotOptions(actor, configuration);
				const resolved = resolveAgentSettings(options, { ...entry, permissions });
				if (!resolved.supported || !resolved.model) continue;
				yield {
					providerId: provider.id,
					limit: provider.maxConcurrentAgents,
					agentLimit: agent.maxConcurrentTickets,
					snapshot: {
						providerId: provider.id,
						providerName: provider.name,
						configuration,
						agentId: agent.id,
						model: resolved.model.id,
						reasoningEffort: resolved.reasoningEffort,
					},
				};
			} catch (cause) {
				if (!(cause instanceof ModelProviderError || cause instanceof AgentError)) throw cause;
			}
		}
	}
	private async active(id: string): Promise<TaskAgent> {
		const agent = await this.store.get(id);
		if (!agent) throw new TaskAgentError(404, "task-agent-not-found");
		if (agent.retired) throw new TaskAgentError(409, "task-agent-retired");
		return agent;
	}
	private async write(agent: TaskAgent): Promise<void> {
		try {
			await this.store.save(agent);
		} catch (cause) {
			if (
				(await this.store.get(agent.id).then((value) => value?.retired))
				|| (await this.store.list()).some(
					(value) =>
						!value.retired
						&& value.id !== agent.id
						&& value.name.toLowerCase() === agent.name.toLowerCase(),
				)
			)
				throw new TaskAgentError(409, "task-agent-conflict");
			throw cause;
		}
	}
}

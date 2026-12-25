import {
	ticketAgentId,
	ticketNotificationsSchema,
	type Ticket,
	type TicketNotification,
} from "@forge/contracts/tickets";

import type { AgentThreadStore } from "../agents/agent-thread-store.ts";
import type { AgentThreadRecord } from "../agents/types.ts";
import type { IAccessService } from "../auth/access-service.ts";
import type { Actor } from "../auth/types.ts";
import type { IEpicStore } from "../epics/epic-store.ts";
import type { IProjectStore } from "../projects/project-store.ts";
import type { ITaskAgents } from "../task-agents/task-agent-service.ts";
import { TicketError } from "./errors.ts";
import {
	normalizeChatExcerpt,
	workflowNotificationKeys,
	type INotificationStore,
	type NotificationMetadata,
} from "./notification-store.ts";
import type { ITicketService } from "./ticket-service.ts";
import { ticketWorkflowSummary, type TicketWorkflowRecord } from "./types.ts";

const completionSource = "chat-completion:";

/**
 * Quota notification copy that identifies the reported exhausted windows on its own, so failure text
 * can never overwrite owner guidance. Missing window evidence says exactly that.
 */
function quotaWaitMessage(job: TicketWorkflowRecord): string {
	const windows = job.quotaWait?.windows ?? [];
	const fiveHour = windows.some((window) => window.window === "five-hour");
	const weekly = windows.some((window) => window.window === "weekly");
	if (!fiveHour && !weekly)
		return "OpenAI usage limit reached; the ticket is pending until Codex reports quota is available again.";
	const labels = [...(fiveHour ? ["5-hour limit"] : []), ...(weekly ? ["weekly limit"] : [])];
	const resetsAt = [...new Set(windows.map((window) => window.resetsAt).filter((value) => value !== undefined))];
	const reset = resetsAt.length === 1 && resetsAt[0] !== undefined ? ` Reported reset: ${resetsAt[0]}.` : "";
	return `OpenAI usage limit reached (${labels.join(" and ")}); the ticket is pending until quota resets.${reset}`;
}

/** Public context for one delivered standalone chat completion. */
interface ChatCompletion {
	id: string;
	at: string;
	kind: "chat-completed";
	projectId: string;
	projectName: string;
	chatId: string;
	title: string;
	excerpt: string;
}

export class NotificationService {
	constructor(
		private readonly store: INotificationStore,
		private readonly tickets: Pick<ITicketService, "listByIds">,
		private readonly epics: Pick<IEpicStore, "listByIds">,
		private readonly projects: Pick<IProjectStore, "get">,
		private readonly agents: Pick<AgentThreadStore, "get" | "pendingStandaloneRequests">,
		private readonly access: IAccessService,
		private readonly taskAgents?: Pick<ITaskAgents, "quotaReplacement">,
	) {}
	/** Bootstrap only first-observed metadata; never infer historical timestamps. */
	async initialize(): Promise<void> {
		for (const job of await this.store.workflows()) {
			await this.store.syncWorkflow(job);
			for (const id of [job.plannerId, job.implementerId]) {
				if (!id) continue;
				const agent = await this.agents.get(id);
				await this.store.sync(
					`agent:${id}`,
					agent?.managed && !agent.abandoned ? agent.requests.map((request) => request.id) : [],
				);
			}
		}
		for (const chat of await this.agents.pendingStandaloneRequests())
			await this.store.sync(
				`agent:${chat.id}`,
				chat.requests.map((request) => request.id),
			);
	}
	async list(actor: Actor): Promise<TicketNotification[]> {
		this.access.assertOwner(actor);
		const [jobs, chats, visible] = await Promise.all([
			this.store.workflows(),
			this.agents.pendingStandaloneRequests(),
			this.store.readVisible(),
		]);
		// Batch-fetch only the tickets eligible for feed cards, plus their active parent epics.
		const ticketIds = [...new Set(jobs.map((job) => job.ticketId))];
		const tickets = (await this.tickets.listByIds(actor, ticketIds)).filter((ticket) => !ticket.archivedAt);
		const epicIds = [...new Set(tickets.flatMap((ticket) => (ticket.epicId ? [ticket.epicId] : [])))];
		const epics = (await this.epics.listByIds(epicIds)).filter((epic) => !epic.archivedAt);
		const result: TicketNotification[] = [];
		for (const job of jobs) {
			const ticket = tickets.find((ticket) => ticket.id === job.ticketId);
			if (!ticket || ticket.archivedAt) continue;
			const epic = epics.find((epic) => epic.id === ticket.epicId);
			const workflow = ticketWorkflowSummary(job);
			const context = { ticket: { ...ticket, needsAttention: true as const }, epic, workflow };
			const keys = workflowNotificationKeys(job, ticket.status);
			for (const item of visible.filter(
				(item) => item.source === `workflow:${ticket.id}` && keys.includes(item.condition),
			)) {
				const plan = item.condition.startsWith("plan:");
				const review = item.condition.startsWith("review:");
				const cleanup = item.condition.startsWith("cleanup:");
				const quota = item.condition.startsWith("quota:");
				const quotaReassignment =
					quota && this.taskAgents ? await this.resolveQuotaReassignment(actor, job, ticket) : undefined;
				result.push({
					...context,
					id: item.id,
					at: item.at,
					kind: quota ? "quota" : plan ? "plan" : review ? "review" : "recovery",
					message: cleanup
						? (job.resetError ?? "Workspace cleanup failed.")
						: quota
							? quotaWaitMessage(job)
							: (job.message
								?? (review ? "Implementation ready for review." : `Execution ${job.state}.`)),
					...(quota
						? quotaReassignment && { quotaReassignment }
						: review || (job.state === "failed" && job.resultSha && ticket.status === "in-progress")
							? { action: "merge" as const }
							: cleanup || ["setup-failed", "uncertain"].includes(job.state)
								? { action: "reconcile" as const }
								: {}),
				});
			}
			const agentId = job.phase === "planning" ? job.plannerId : job.implementerId;
			if (!agentId || job.state !== "running") continue;
			const agent = await this.agents.get(agentId);
			if (!agent?.managed || agent.abandoned) continue;
			for (const request of agent.requests) {
				const item = visible.find(
					(item) => item.source === `agent:${agentId}` && item.condition === request.id,
				);
				if (item) result.push({ ...context, id: item.id, at: item.at, kind: "request", agentId, request });
			}
		}
		for (const chat of chats) {
			for (const request of chat.requests) {
				const item = visible.find(
					(item) => item.source === `agent:${chat.id}` && item.condition === request.id,
				);
				if (item)
					result.push({
						id: item.id,
						at: item.at,
						kind: "chat-request",
						projectId: chat.projectId,
						chatId: chat.id,
						title: chat.title,
						request,
					});
			}
		}
		result.push(...(await this.completedChats(visible)));
		return ticketNotificationsSchema.parse(
			result.sort((a, b) => a.at.localeCompare(b.at) || Number(a.id) - Number(b.id)),
		);
	}
	/**
	 * Resolves the owner-directed quota replacement candidate in `list` order: first active agent other than
	 * the interrupted assignee with a configured model on an active Ollama provider. Capacity and worker
	 * health never change the selection.
	 */
	private async resolveQuotaReassignment(
		actor: Actor,
		job: TicketWorkflowRecord,
		ticket: Ticket,
	): Promise<{ agentId: string; name: string } | undefined> {
		if (!this.taskAgents) return undefined;
		const phase = job.phase === "planning" ? "planning" : "implementation";
		const pin = job.phase === "planning" ? job.planningProviderSnapshot : job.implementationProviderSnapshot;
		const currentAgentId =
			pin?.agentId
			?? (job.phase === "planning" ? job.plannerId : job.implementerId)
			?? ticketAgentId(ticket.executionSettings ?? {}, phase);
		const replacement = await this.taskAgents.quotaReplacement(actor, currentAgentId);
		return replacement ? { agentId: replacement.id, name: replacement.name } : undefined;
	}
	/** Reads unarchived completion rows with current public labels; never loads transcripts. */
	private async completedChats(visible: NotificationMetadata[]): Promise<ChatCompletion[]> {
		const completions = visible.filter((item) => item.source.startsWith(completionSource));
		const chatIds = [...new Set(completions.map((item) => item.source.slice(completionSource.length)))];
		const records = new Map<string, AgentThreadRecord>();
		for (const id of chatIds) {
			const record = await this.agents.get(id);
			if (record && !record.managed && !record.abandoned && !record.upstreamRecovery) records.set(id, record);
		}
		const names = new Map<string, string>();
		const result: ChatCompletion[] = [];
		for (const item of completions) {
			const chat = records.get(item.source.slice(completionSource.length));
			if (!chat) continue;
			let projectName = names.get(chat.projectId);
			if (projectName === undefined) {
				const project = await this.projects.get(chat.projectId);
				if (!project) continue;
				projectName = project.name;
				names.set(chat.projectId, projectName);
			}
			result.push({
				id: item.id,
				at: item.at,
				kind: "chat-completed",
				projectId: chat.projectId,
				projectName,
				chatId: chat.id,
				title: chat.title.trim() || "Forge chat",
				excerpt: normalizeChatExcerpt(item.excerpt ?? undefined),
			});
		}
		return result;
	}
	async archive(actor: Actor, id: string): Promise<void> {
		this.access.assertOwner(actor);
		if (!/^[0-9]+$/.test(id) || !/[1-9]/.test(id)) throw new TicketError("invalid-request");
		await this.store.archive(id);
	}
}

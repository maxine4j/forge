import { randomInt, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { readBuildInfo } from "@forge/backend-infrastructure/build-info";
import * as files from "@forge/backend-infrastructure/file";
import { createLogger } from "@forge/backend-infrastructure/logger";
import { sleep } from "@forge/backend-infrastructure/sleep";
import { liveUpdatesPath } from "@forge/contracts";

import { AccountAttemptStore } from "./accounts/account-attempt-store.ts";
import { AccountProcess } from "./accounts/account-process.ts";
import { AccountRouter } from "./accounts/account-router.ts";
import { AccountService } from "./accounts/account-service.ts";
import { CodexAccountClient } from "./accounts/codex-account-client.ts";
import { CodexConnection } from "./accounts/codex-connection.ts";
import { GithubAccountClient } from "./accounts/github-account-client.ts";
import { AgentExecutionTracker } from "./agents/agent-execution-tracker.ts";
import { AgentRouter } from "./agents/agent-router.ts";
import { AgentService } from "./agents/agent-service.ts";
import { AgentThreadStore, legacyStandaloneProviderId } from "./agents/agent-thread-store.ts";
import { ChatViewPresence } from "./agents/chat-view-presence.ts";
import { AccessService } from "./auth/access-service.ts";
import { BacklogMcpListener } from "./backlog-mcp/listener.ts";
import { AgentRuntimeMetrics, AgentRuntimeMetricsStore } from "./codex/agent-runtime-metrics.ts";
import { CodexAgentClient } from "./codex/codex-agent-client.ts";
import { CodexUsageClient } from "./codex/codex-usage-client.ts";
import { PerformanceStore } from "./codex/performance-store.ts";
import { PerformanceTelemetry } from "./codex/performance-telemetry.ts";
import { TelemetryReceiver, telemetryArguments } from "./codex/telemetry-receiver.ts";
import { UsageRecovery, UsageRollouts } from "./codex/usage-rollouts.ts";
import { releaseWorktree } from "./codex/worktree-release.ts";
import { Configuration } from "./config/configuration.ts";
import { CostRouter } from "./cost/cost-router.ts";
import { CostService } from "./cost/cost-service.ts";
import { CostStore } from "./cost/cost-store.ts";
import { ExchangeRateCacheStore, ExchangeRates, FrankfurterClient } from "./cost/exchange-rate.ts";
import { QuotaCollector } from "./cost/quota-collector.ts";
import { QuotaStore } from "./cost/quota-store.ts";
import { SqliteDatabase } from "./database/sqlite-database.ts";
import { DockerClient } from "./docker/docker-client.ts";
import { DOCKER_SOCKET, DockerCommand } from "./docker/docker-command.ts";
import { DockerRouter } from "./docker/docker-router.ts";
import { DockerService } from "./docker/docker-service.ts";
import { EpicRouter } from "./epics/epic-router.ts";
import { EpicService } from "./epics/epic-service.ts";
import { EpicStore } from "./epics/epic-store.ts";
import { HttpApplication } from "./http/http-application.ts";
import type { ILifecycle } from "./http/lifecycle.ts";
import { LiveUpdatesSocket } from "./http/live-updates-socket.ts";
import { StaticAssets } from "./http/static-assets.ts";
import { ForgeMetrics } from "./metrics/forge-metrics.ts";
import { modelProviderHealth } from "./model-providers/model-provider-health.ts";
import { migrateModelProviders } from "./model-providers/model-provider-migration.ts";
import { ModelProviderRouter } from "./model-providers/model-provider-router.ts";
import { ModelProviderService } from "./model-providers/model-provider-service.ts";
import { ModelProviderStore } from "./model-providers/model-provider-store.ts";
import { ollamaModelReader } from "./model-providers/ollama-model-catalog.ts";
import { readRelayMetrics } from "./model-providers/ollama-relay-metrics.ts";
import { pollOllamaRelay } from "./model-providers/ollama-relay-poller.ts";
import { releaseProviderConcurrencyLocks } from "./model-providers/provider-concurrency-locks.ts";
import { ActProcess } from "./pipelines/act-process.ts";
import { GitSnapshotClient } from "./pipelines/git-snapshot-client.ts";
import { GithubActionsClient } from "./pipelines/github-actions-client.ts";
import { GithubActionsProvider } from "./pipelines/github-actions-provider.ts";
import { LocalActProvider } from "./pipelines/local-act-provider.ts";
import { migratePipelineLogPurge } from "./pipelines/pipeline-log-purge.ts";
import { PipelineRouter } from "./pipelines/pipeline-router.ts";
import { PipelineService } from "./pipelines/pipeline-service.ts";
import { PipelineStore } from "./pipelines/pipeline-store.ts";
import { ProjectRouter } from "./projects/project-router.ts";
import { ProjectService } from "./projects/project-service.ts";
import { ProjectStore } from "./projects/project-store.ts";
import { PullRequestClient } from "./pull-requests/pull-request-client.ts";
import { PullRequestRouter } from "./pull-requests/pull-request-router.ts";
import { PullRequestService } from "./pull-requests/pull-request-service.ts";
import { PullRequestStore } from "./pull-requests/pull-request-store.ts";
import { PushDispatcher } from "./push/push-dispatcher.ts";
import { PushRouter } from "./push/push-router.ts";
import { PushStore } from "./push/push-store.ts";
import { WebPushSender } from "./push/web-push-sender.ts";
import { remoteTestCompletionHandler } from "./remote-tests/completion.ts";
import { RemoteTestLogs } from "./remote-tests/logs.ts";
import { RemoteTestMcpListener } from "./remote-tests/mcp.ts";
import { RemoteTestService } from "./remote-tests/service.ts";
import { RemoteTestSnapshot } from "./remote-tests/snapshot.ts";
import { RemoteTestStore } from "./remote-tests/store.ts";
import { GitDiffClient } from "./repositories/git-diff-client.ts";
import { GitTransport } from "./repositories/git-transport.ts";
import { RepositoryBrowserClient } from "./repositories/repository-browser-client.ts";
import { RepositoryBrowserRouter } from "./repositories/repository-browser-router.ts";
import { RepositoryBrowserService } from "./repositories/repository-browser-service.ts";
import { RepositoryClient } from "./repositories/repository-client.ts";
import { UpstreamRecoveryService } from "./repositories/upstream-recovery-service.ts";
import { UpstreamRecoveryStore } from "./repositories/upstream-recovery-store.ts";
import { UpstreamSyncClient } from "./repositories/upstream-sync-client.ts";
import { UpstreamSyncRouter } from "./repositories/upstream-sync-router.ts";
import { UpstreamSyncService } from "./repositories/upstream-sync-service.ts";
import { createAboutReader } from "./settings/about-service.ts";
import { DiskCatalog } from "./settings/disk-catalog.ts";
import { DiskFiles } from "./settings/disk-files.ts";
import { DiskUsageRouter } from "./settings/disk-usage-router.ts";
import { DiskUsageService } from "./settings/disk-usage-service.ts";
import { ForgeLogsRouter } from "./settings/forge-logs-router.ts";
import { GitSystemConfig } from "./settings/git-system-config.ts";
import { SettingsRouter } from "./settings/settings-router.ts";
import { SettingsService } from "./settings/settings-service.ts";
import { SettingsStore } from "./settings/settings-store.ts";
import { migrateTaskAgents } from "./task-agents/task-agent-migration.ts";
import { TaskAgentRouter } from "./task-agents/task-agent-router.ts";
import { TaskAgentService } from "./task-agents/task-agent-service.ts";
import { TaskAgentStore } from "./task-agents/task-agent-store.ts";
import { TerminalInventory } from "./terminal/terminal-inventory.ts";
import { TerminalProcess } from "./terminal/terminal-process.ts";
import { TerminalRouter } from "./terminal/terminal-router.ts";
import { TerminalService } from "./terminal/terminal-service.ts";
import { TerminalSocket } from "./terminal/terminal-socket.ts";
import { TerminalStore } from "./terminal/terminal-store.ts";
import { AgentQueueStore } from "./tickets/agent-queue-store.ts";
import { BoardConcurrencyService } from "./tickets/board-concurrency-service.ts";
import { BoardSettingsRouter } from "./tickets/board-settings-router.ts";
import { BoardSettingsService, ProjectBoardSettingsService } from "./tickets/board-settings-service.ts";
import { BoardSettingsStore } from "./tickets/board-settings-store.ts";
import { NotificationService } from "./tickets/notification-service.ts";
import { NotificationStore } from "./tickets/notification-store.ts";
import { migrateProviderReservations } from "./tickets/provider-reservation-migration.ts";
import { TicketDiffService } from "./tickets/ticket-diff-service.ts";
import { TicketHistoryService } from "./tickets/ticket-history-service.ts";
import { TicketHistoryStore } from "./tickets/ticket-history-store.ts";
import { TicketPrompts } from "./tickets/ticket-prompts.ts";
import { TicketRouter } from "./tickets/ticket-router.ts";
import { TicketService } from "./tickets/ticket-service.ts";
import { TicketStore } from "./tickets/ticket-store.ts";
import { TicketWorkflowService } from "./tickets/ticket-workflow-service.ts";
import { TicketWorkflowStore, providerCapacityCheck } from "./tickets/ticket-workflow-store.ts";
import type { StartOptions } from "./types.ts";
import { PreviewFrameStreams } from "./web-preview/frame-stream.ts";
import { WebPreviewMcpListener } from "./web-preview/listener.ts";
import { PlaywrightPreviewRenderer } from "./web-preview/playwright-renderer.ts";
import { WebPreviewState } from "./web-preview/preview-state.ts";
import { AbandonedWorkspaceCleanup } from "./workspaces/abandoned-workspace-cleanup.ts";
import { WorkspaceClient } from "./workspaces/workspace-client.ts";
import { WorkspaceDiffClient } from "./workspaces/workspace-diff-client.ts";
import { WorkspaceMergeClient } from "./workspaces/workspace-merge-client.ts";
import { WorkspaceRouter } from "./workspaces/workspace-router.ts";
import { WorkspaceService } from "./workspaces/workspace-service.ts";
import { WorkspaceStore } from "./workspaces/workspace-store.ts";

/** Nested daemon resets drain as soon as a ticket is Done and retry failures after a short delay. */
const dockerResetIdleMs = 30_000;
const dockerResetRetryMs = 5_000;

export const start = async (lifecycle: ILifecycle, options: StartOptions = {}): Promise<void> => {
	process.umask(0o077);
	const log = createLogger("Forge");
	const config = new Configuration(process.env).load();
	await files.mkdir(config.dataDirectory, { recursive: true, mode: 0o700 });
	if (!(await files.lstat(config.dataDirectory)).isDirectory())
		throw new Error("Forge data root must be a directory");
	await files.chmod(config.dataDirectory, 0o700);
	if (!lifecycle.isOpen()) return;
	const access = new AccessService(config);
	const liveUpdates = new LiveUpdatesSocket(access, sleep);
	let pushDispatcher: PushDispatcher | undefined;
	const database = new SqliteDatabase(join(config.dataDirectory, "forge.sqlite"), undefined, (tables) => {
		liveUpdates.committed(tables);
		if (tables.includes("ticket_notifications") || tables.includes("push_subscriptions")) pushDispatcher?.wake();
	});
	lifecycle.register(() => database.close());
	lifecycle.register(() => liveUpdates.close());
	await database.initialize();
	if (!lifecycle.isOpen()) return;
	const store = new ProjectStore(database);
	await store.initialize();
	if (!lifecycle.isOpen()) return;
	const dockerCommand = new DockerCommand(sleep);
	lifecycle.register(() => dockerCommand.close());
	const dockerClient = new DockerClient(dockerCommand);
	const costStore = new CostStore(database);
	await costStore.initialize(new Date().toISOString());
	const performanceStore = new PerformanceStore(database);
	await performanceStore.initialize();
	const performance = new PerformanceTelemetry(
		database,
		performanceStore,
		(threadId) => performanceStore.ownsThread(threadId),
		(sample) => costStore.saveRequestUsage(sample),
	);
	await performance.initialize();
	const telemetrySecret = randomUUID();
	const telemetryReceiver = new TelemetryReceiver(telemetrySecret, performance);
	const telemetryServer = createServer((request, response) => {
		void telemetryReceiver.handle(request, response);
	});
	const telemetryListening = new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => reject(error);
		telemetryServer.once("error", onError);
		telemetryServer.listen(0, "127.0.0.1", () => {
			telemetryServer.off("error", onError);
			resolve();
		});
	});
	lifecycle.register(async () => {
		await telemetryListening.catch(() => {});
		telemetryServer.closeAllConnections();
		if (telemetryServer.listening)
			await new Promise<void>((resolve, reject) =>
				telemetryServer.close((error) => (error ? reject(error) : resolve())),
			);
		await telemetryReceiver.close();
	});
	await telemetryListening;
	if (!lifecycle.isOpen()) return;
	telemetryServer.on("error", (error) => {
		throw error;
	});
	const telemetryAddress = telemetryServer.address();
	if (!telemetryAddress || typeof telemetryAddress === "string") throw new Error("Telemetry listener unavailable");
	const processes = new AccountProcess(
		{
			dataDirectory: config.dataDirectory,
			path: process.env["PATH"] ?? "",
			codexExecutable: fileURLToPath(new URL("../node_modules/.bin/codex", import.meta.url)),
			githubExecutable: "gh",
			codexArguments: telemetryArguments(`http://127.0.0.1:${telemetryAddress.port}`, telemetrySecret),
		},
		sleep,
	);
	const connection = new CodexConnection(processes, sleep, undefined, undefined, options.containerLifetime);
	lifecycle.register(() => connection.close());
	const exchangeStore = new ExchangeRateCacheStore(database);
	await exchangeStore.initialize();
	const exchange = new ExchangeRates(new FrankfurterClient(fetch, sleep), exchangeStore, () => new Date());
	const usage: CodexUsageClient = new CodexUsageClient(
		connection,
		(turn) => costStore.save(turn),
		() => new Date(),
		async () => {
			const { localCurrency, monthlyPlanLocal } = settings.current();
			const [rate, audRate] = await Promise.all([
				exchange.get(localCurrency),
				localCurrency === "AUD" ? undefined : exchange.get("AUD"),
			]);
			return {
				localCurrency,
				monthlyPlanLocal,
				usdToLocal: rate?.rate,
				usdToAud: audRate?.rate,
				rateDate: rate?.date,
				fetchedAt: rate?.fetchedAt,
			};
		},
		() => collector.sample(),
		async (id) => (id ? (await providerStore.get(id))?.comparisonModel : undefined),
		costStore,
	);
	lifecycle.register(() => usage.close());
	const runtimeMetricsStore = new AgentRuntimeMetricsStore(database);
	let runtimeMetrics: AgentRuntimeMetrics | undefined;
	if (config.metricsPort !== undefined) {
		await runtimeMetricsStore.initialize();
		const observer = new AgentRuntimeMetrics(
			runtimeMetricsStore,
			Date.now,
			() => globalThis.performance.now(),
			(err) => log.warn({ err }, "Agent runtime metrics write failed"),
		);
		runtimeMetrics = observer;
		lifecycle.register(() => observer.close());
	}
	let backlogMcp: BacklogMcpListener | undefined;
	let previewMcp: WebPreviewMcpListener | undefined;
	let remoteTestsMcp: RemoteTestMcpListener | undefined;
	const agentClient = new CodexAgentClient(
		connection,
		files.realpath,
		randomUUID,
		usage,
		{
			command: process.execPath,
			bridge: fileURLToPath(new URL("../dist/typescript-lsp/main.js", import.meta.url)),
		},
		(projectId) => backlogMcp?.options(projectId),
		(chatId) => previewMcp?.options(chatId),
		ollamaModelReader(fetch, sleep),
		runtimeMetrics,
		(threadId) => remoteTestsMcp?.options(threadId),
	);
	const settingsStore = new SettingsStore(database);
	await settingsStore.initialize();
	const settings: SettingsService = new SettingsService(
		settingsStore,
		options.containerGitConfig ? new GitSystemConfig(options.containerGitConfig, files.atomicWriteFile) : undefined,
		access,
		() => agentClient.options(),
		(operation) => workflow.serialize(operation),
	);
	await settings.initialize();
	if (!lifecycle.isOpen()) return;
	const ticketStore = new TicketStore(database);
	const epicStore = new EpicStore(database);
	await epicStore.initialize();
	await ticketStore.initialize();
	const ticketHistory = new TicketHistoryStore(database);
	const identity = () => settings.gitIdentity();
	const localGit = new GitTransport(sleep, { identity });
	const git = options.git ?? localGit;
	const githubGit = new GitTransport(sleep, {
		identity,
		githubConfigDirectory: join(config.dataDirectory, "github"),
	});
	let recovery = Promise.resolve();
	lifecycle.register(async () => {
		await Promise.all([...new Set([git, localGit, githubGit])].map((transport) => transport.close()));
		await recovery.catch(() => {});
	});
	const differences = new GitDiffClient(git);
	const repositories = new RepositoryClient(config.dataDirectory, config.importHosts, files, git);
	const projects = new ProjectService(store, repositories, access, randomUUID, () => new Date());
	const pipelineStore = new PipelineStore(database);
	await pipelineStore.initialize();
	await migratePipelineLogPurge(database, config.dataDirectory, files);
	const snapshots = new GitSnapshotClient(config.dataDirectory, git, files, repositories);
	const now = () => new Date();
	const githubActions = new GithubActionsProvider(
		config.dataDirectory,
		githubGit,
		new GithubActionsClient(processes, fetch, sleep, now),
		pipelineStore,
		now,
		sleep,
	);
	const localAct = new LocalActProvider(
		snapshots,
		new ActProcess(dockerCommand, files, sleep, process.env["PATH"] ?? ""),
		() => new Date(),
	);
	const pipelines = new PipelineService(
		projects,
		pipelineStore,
		snapshots,
		localAct,
		randomUUID,
		() => new Date(),
		sleep,
		undefined,
		{ provider: () => settings.current().ciProvider, github: githubActions, snapshots },
	);
	lifecycle.register(() => pipelines.shutdown());
	const docker = new DockerService(
		dockerClient,
		access,
		randomUUID,
		() => new Date(),
		(work) => pipelines.withStorageMaintenance(work),
		() => pipelines.storageBusy(),
		options.dockerReset,
	);
	recovery = projects.recover();
	await recovery;
	if (!lifecycle.isOpen()) return;
	const workspaceStore = new WorkspaceStore(database);
	await workspaceStore.initialize();
	const workspaceClient = new WorkspaceClient(
		config.dataDirectory,
		files,
		git,
		repositories,
		(path) => agentClient.releaseWorktree(path, () => releaseWorktree(connection, path, sleep)),
		(path, operation) =>
			agentClient.withWorktreeReleased(path, () => releaseWorktree(connection, path, sleep), operation),
	);
	const workspaceDiffs = new WorkspaceDiffClient(workspaceClient, git, files, differences);
	const workspaces = new WorkspaceService(
		workspaceStore,
		workspaceClient,
		projects,
		access,
		randomUUID,
		() => new Date(),
		workspaceDiffs,
	);
	recovery = workspaces.recover();
	await recovery;
	if (!lifecycle.isOpen()) return;
	const terminalStore = new TerminalStore(database);
	const pullRequestStore = new PullRequestStore(database);
	await pullRequestStore.initialize();
	const pullRequests = new PullRequestService(
		pullRequestStore,
		new PullRequestClient(workspaces, git, differences),
		access,
		randomUUID,
		() => new Date(),
	);
	await terminalStore.initialize();
	const terminals = new TerminalService(
		terminalStore,
		new TerminalProcess(process.env["PATH"] ?? "", sleep, new TerminalInventory(files), process.platform),
		workspaces,
		access,
		randomUUID,
		() => new Date(),
		sleep,
	);
	lifecycle.register(() => terminals.shutdown());
	await terminals.recover();
	if (!lifecycle.isOpen()) return;
	const attempts = new AccountAttemptStore(database);
	await attempts.initialize();
	if (!lifecycle.isOpen()) return;
	// Credential-home failure is reported by account APIs, without withholding project HTTP or health.
	try {
		await processes.initialize();
	} catch (err) {
		log.warn({ err }, "Account credential homes unavailable");
	}
	if (!lifecycle.isOpen()) return;
	await pipelines.recover();
	if (!lifecycle.isOpen()) return;
	const quotas = new QuotaStore(database, costStore);
	await quotas.initialize();
	const collector = new QuotaCollector(
		usage,
		quotas,
		() => new Date(),
		sleep,
		(err) => log.warn({ err }, "Weekly quota collection failed"),
	);
	lifecycle.register(() => collector.close());
	const codex = new CodexAccountClient(connection, attempts);
	const github = new GithubAccountClient(processes, sleep, attempts);
	lifecycle.register(() => github.close());
	const accounts = new AccountService(access, codex, github);
	const notificationStore = new NotificationStore(database, () => new Date());
	await notificationStore.initialize();
	const pushStore = new PushStore(database);
	await pushStore.initialize();
	const agentStore = new AgentThreadStore(database, notificationStore);
	await agentStore.initialize();
	const providerStore = new ModelProviderStore(database);
	await providerStore.initialize();
	let dockerResetWait: AbortController | undefined;
	const dockerResetAbort = new AbortController();
	const acknowledgedResets = new Set<string>();
	const workflowStore = new TicketWorkflowStore(
		database,
		() => new Date(),
		notificationStore,
		() => {
			if (options.dockerReset) dockerResetWait?.abort();
		},
	);
	await workflowStore.initialize();
	// One serialized consumer drains committed Done transitions, including entries retained by earlier runs.
	const dockerResetLoop = docker.resetSupported()
		? (async () => {
				while (!dockerResetAbort.signal.aborted) {
					let ticketId: string | undefined;
					const wait = new AbortController();
					dockerResetWait = wait;
					try {
						[ticketId] = await workflowStore.pendingDockerResets(1);
						if (ticketId === undefined) {
							try {
								await sleep(dockerResetIdleMs, AbortSignal.any([dockerResetAbort.signal, wait.signal]));
							} catch {
								// A committed Done transition or shutdown ends the wait.
							}
							continue;
						}
						if (!acknowledgedResets.has(ticketId)) {
							await docker.ticketReset(ticketId);
							acknowledgedResets.add(ticketId);
						}
						await workflowStore.completeDockerReset(ticketId);
						acknowledgedResets.delete(ticketId);
					} catch (error) {
						// A failed reset keeps the committed Done status; retry the retained request.
						log.warn(
							{ err: error, ticketId },
							"Nested Docker reset failed; the pending request is retained",
						);
						try {
							await sleep(dockerResetRetryMs, dockerResetAbort.signal);
						} catch {
							// Shutdown ends the retry wait.
						}
					} finally {
						dockerResetWait = undefined;
					}
				}
			})()
		: Promise.resolve();
	lifecycle.register(async () => {
		dockerResetAbort.abort();
		await dockerResetLoop;
		options.dockerReset?.close();
	});
	const hasProviderCapacity = providerCapacityCheck(workflowStore, agentStore);
	const cost = new CostService(access, ticketStore, costStore, usage, () => new Date(), quotas, providerStore);
	let wakeRequested = false;
	let schedulerWait: AbortController | undefined;
	const wakeScheduler = () => {
		wakeRequested = true;
		schedulerWait?.abort();
	};
	const serializeAdmission = <T>(operation: () => Promise<T>): Promise<T> => workflow.serialize(operation);
	const providers = new ModelProviderService(
		providerStore,
		access,
		randomUUID,
		(provider) => agentClient.options(undefined, provider),
		serializeAdmission,
		wakeScheduler,
		modelProviderHealth(
			fetch,
			() => agentClient.options(undefined, { kind: "openai" }),
			() => usage.quotaExhausted(),
			sleep,
			config.ollamaRelayOrigin,
		),
		(rows) => readRelayMetrics(config.ollamaRelayOrigin, rows, fetch),
		(id) => releaseProviderConcurrencyLocks(database, id),
	);
	const tracker = new AgentExecutionTracker(wakeScheduler);
	// Active viewing lives only in this process; a restart simply forgets every lease.
	const chatViewPresence = new ChatViewPresence(() => Date.now());
	const previews = new (class extends WebPreviewState {
		override request(chatId: string, url: string): number {
			const revision = super.request(chatId, url);
			previewFrames.replace(chatId);
			agents.previewChanged(chatId);
			return revision;
		}
	})();
	const previewFrames = new PreviewFrameStreams(previews, new PlaywrightPreviewRenderer(), (chatId) =>
		agents.previewChanged(chatId),
	);
	const agents = new AgentService(
		agentStore,
		agentClient,
		workspaces,
		projects,
		access,
		randomUUID,
		() => new Date(),
		tracker,
		undefined,
		ticketHistory,
		performance,
		true,
		wakeScheduler,
		{
			serialize: serializeAdmission,
			providerId: async (thread) =>
				thread.providerId ?? legacyStandaloneProviderId(thread.provider, await providerStore.list(true)),
			check: async (actor, id) => {
				const provider = await providers.require(actor, id);
				const available = await hasProviderCapacity(id, provider.maxConcurrentAgents);
				return {
					available,
					blockingTicket: available ? undefined : await workflowStore.reservationBlocker(id),
				};
			},
		},
		providers,
		previews,
		chatViewPresence,
		notificationStore,
	);
	lifecycle.register(() => agents.shutdown());
	const boardStore = new BoardSettingsStore(database);
	await boardStore.initialize();
	const boardSettings = new BoardSettingsService(boardStore, agents, access, wakeScheduler);
	await boardSettings.initialize();
	const boardConcurrency = new BoardConcurrencyService(ticketStore, () => boardSettings.maxInProgressLimit());
	await migrateModelProviders(database, randomUUID, !!(await codex.status()).account);
	const taskAgentStore = new TaskAgentStore(database);
	await taskAgentStore.initialize();
	await migrateTaskAgents(database, randomUUID);
	await migrateProviderReservations(database);
	const codexHome = join(config.dataDirectory, "codex");
	await new UsageRecovery(new UsageRollouts(codexHome, files), costStore).recover();
	await costStore.backfillPrices(
		new Map(
			(await providerStore.list(true)).flatMap((provider) =>
				provider.comparisonModel ? [[provider.id, provider.comparisonModel] as const] : [],
			),
		),
	);
	await quotas.repairResetJitter();
	await agentStore.recover();
	const taskAgents = new TaskAgentService(
		taskAgentStore,
		providers,
		access,
		randomUUID,
		randomInt,
		serializeAdmission,
		wakeScheduler,
	);
	collector.start();
	let upstreamSync: UpstreamSyncService;
	const workflow = new TicketWorkflowService(
		workflowStore,
		ticketStore,
		agents,
		new WorkspaceMergeClient(workspaces, git),
		workspaces,
		new TicketPrompts(() => settings.current()),
		access,
		wakeScheduler,
		() => boardSettings.dispatchMode(),
		new AbandonedWorkspaceCleanup(terminals, workspaces),
		providers,
		taskAgents,
		() => usage.quotaExhausted(),
		workspaces,
		hasProviderCapacity,
		{ board: boardStore, pipelines, destination: () => settings.ciDestination(), id: randomUUID },
		boardConcurrency,
		async (actor, ticketId, workspaceId, sha, capturedProjectId) => {
			try {
				if (!boardSettings.get(actor).autoSyncMain) return;
				const projectId =
					capturedProjectId ?? (await workspaces.resolve(actor, workspaceId)).workspace.projectId;
				void upstreamSync
					.afterMerge(actor, projectId, sha)
					.then((result) => {
						log.info({ projectId, ticketId, outcome: result.outcome }, "Post-merge upstream sync finished");
					})
					.catch(() =>
						log.warn({ projectId, ticketId, outcome: "unavailable" }, "Post-merge upstream sync finished"),
					);
			} catch {
				log.warn({ ticketId, outcome: "unavailable" }, "Post-merge upstream sync finished");
			}
		},
		async () => (await usage.limits())?.windows.filter((window) => window.bucketId === "codex"),
		() => new Date(),
	);
	const projectBoardSettings = new ProjectBoardSettingsService(
		boardStore,
		pipelines,
		access,
		serializeAdmission,
		wakeScheduler,
	);
	const tickets = new TicketService(ticketStore, store, access, () => new Date(), workflow, epicStore, wakeScheduler);
	const epics = new EpicService(epicStore, tickets, access, () => new Date(), store);
	const notifications = new NotificationService(
		notificationStore,
		tickets,
		epicStore,
		store,
		agentStore,
		access,
		taskAgents,
	);
	await notifications.initialize();
	const actor = { username: config.owner };
	const remoteTestStore = new RemoteTestStore(database);
	await remoteTestStore.initialize();
	if (!lifecycle.isOpen()) return;
	const remoteTests = new RemoteTestService({
		dataDirectory: config.dataDirectory,
		git: localGit,
		store: remoteTestStore,
		github: githubActions,
		snapshots: new RemoteTestSnapshot(localGit, files),
		logs: new RemoteTestLogs(processes, sleep),
		provider: () => settings.current().ciProvider,
		id: randomUUID,
		now,
		sleep,
		onCompletion: remoteTestCompletionHandler(actor, remoteTestStore, workflow),
	});
	const remoteTestListener = new RemoteTestMcpListener(
		{
			resolveScope: (threadId) =>
				agents.remoteTestScope(actor, threadId, { tickets: ticketStore, workflows: workflowStore }),
			remoteTests,
		},
		randomUUID,
	);
	const remoteTestsListening = remoteTestListener.listen();
	let remoteTestsClosing: Promise<void> | undefined;
	const closeRemoteTests = () =>
		(remoteTestsClosing ??= remoteTestsListening
			.catch(() => {})
			.then(async () => {
				await Promise.all([remoteTestListener.close(), remoteTests.shutdown()]);
			}));
	lifecycle.register(closeRemoteTests);
	await remoteTestsListening;
	if (!lifecycle.isOpen()) return;
	remoteTestsMcp = remoteTestListener;
	const backlog = new BacklogMcpListener({ actor, tickets, epics }, randomUUID);
	const backlogListening = backlog.listen();
	lifecycle.register(async () => {
		await backlogListening.catch(() => {});
		await backlog.close();
	});
	await backlogListening;
	if (!lifecycle.isOpen()) return;
	backlogMcp = backlog;
	const previewListener = new WebPreviewMcpListener(previews, randomUUID);
	const previewListening = previewListener.listen();
	const closePreview = async () => {
		await previewListening.catch(() => {});
		await Promise.all([previewListener.close(), previewFrames.close()]);
	};
	lifecycle.register(closePreview);
	await previewListening;
	if (!lifecycle.isOpen()) return;
	previewMcp = previewListener;
	const upstreamSyncClient = new UpstreamSyncClient(config.dataDirectory, repositories, git, githubGit, files);
	const upstreamRecoveryStore = new UpstreamRecoveryStore(database);
	await upstreamRecoveryStore.initialize();
	const upstreamRecovery = new UpstreamRecoveryService(
		upstreamRecoveryStore,
		upstreamSyncClient,
		workspaces,
		agents,
		taskAgents,
		randomUUID,
		sleep,
	);
	upstreamSync = new UpstreamSyncService(upstreamSyncClient, store, access, repositories, upstreamRecovery);
	const agentRecovery = await workflowStore.agentRecoveryThreads();
	await agents.seed(actor, agentRecovery.ticketThreadIds);
	const startupRecovery = (async () => {
		await upstreamRecovery.recover(actor);
		await agents.recover(actor, agentRecovery);
		await workflow.recover(actor);
		if (lifecycle.isOpen()) await remoteTests.recover();
	})();
	lifecycle.register(async () => {
		await upstreamRecovery.close();
		await startupRecovery;
	});
	// Browser push dispatch begins after startup recovery and drains before the database closes.
	const pushAbort = new AbortController();
	const dispatcher = new PushDispatcher(
		notifications,
		actor,
		pushStore,
		new WebPushSender(fetch, sleep, config.origin, await pushStore.keyPair(), pushAbort.signal, log),
		sleep,
		log,
	);
	pushDispatcher = dispatcher;
	void startupRecovery
		.then(() => dispatcher.start())
		.catch((error: unknown) =>
			log.warn({ err: error }, "Browser push dispatch unavailable after recovery failure"),
		);
	lifecycle.register(async () => {
		pushAbort.abort();
		await dispatcher.close();
	});
	const relayAbort = new AbortController();
	const relayLoop = startupRecovery.then(() =>
		pollOllamaRelay(
			config.ollamaRelayOrigin,
			fetch,
			sleep,
			(inventory) =>
				providers.reconcileRelay(config.ollamaRelayOrigin!, inventory, (workerId) =>
					log.warn({ workerId }, "Relay provider name conflict"),
				),
			(err) => log.warn({ err }, "Relay provider discovery failed"),
			relayAbort.signal,
		),
	);
	lifecycle.register(async () => {
		relayAbort.abort();
		await relayLoop;
	});
	const agentRouter = new AgentRouter(agents, sleep, previewFrames);
	lifecycle.register(() => agentRouter.close());
	const diskUsage = new DiskUsageService(
		access,
		new DiskFiles(await files.realpath(config.dataDirectory), files),
		new DiskCatalog(database),
		{
			list: () => workspaceStore.list(),
			get: (id) => workspaceStore.get(id),
			exclusive: (work) => workspaces.withStorageMaintenance(work),
			purge: (record) => workspaceClient.purgeCheckout(record),
		},
		pipelines,
		terminals,
		() => dockerClient.diskUsage(),
		() => tracker.activeIds().length > 0,
		async () => {
			try {
				await files.lstat(DOCKER_SOCKET);
			} catch (error) {
				if (files.isFileError(error, "ENOENT") && !options.containerGitConfig) return [];
				throw error;
			}
			const sources = await dockerClient.activeBindMounts();
			const canonicalSources = await Promise.all(
				sources.map((source) =>
					files.realpath(source).catch((error: unknown) => {
						if (files.isFileError(error, "ENOENT")) return source;
						throw error;
					}),
				),
			);
			return [...new Set([...sources, ...canonicalSources])];
		},
	);
	const assets = new StaticAssets(fileURLToPath(new URL("../../forge-web/dist", import.meta.url)), files);
	if (!(await assets.read("/"))) throw new Error("Build Forge frontend before starting the application");
	const build = await readBuildInfo(
		fileURLToPath(new URL("../dist/build-info.json", import.meta.url)),
		files.readFile,
	);
	if (!lifecycle.isOpen()) return;
	const forgeLogs = options.processLogs && new ForgeLogsRouter(access, config.origin, options.processLogs, sleep);
	const app = new HttpApplication(new ProjectRouter(projects), access).create(
		[
			new AccountRouter(accounts),
			new SettingsRouter(settings, createAboutReader(build, config.ollamaRelayOrigin, fetch, relayAbort.signal)),
			...(forgeLogs ? [forgeLogs] : []),
			new DiskUsageRouter(diskUsage, docker),
			new ModelProviderRouter(providers),
			new TaskAgentRouter(taskAgents),
			agentRouter,
			new BoardSettingsRouter(boardSettings, projectBoardSettings),
			new DockerRouter(docker),
			new PipelineRouter(pipelines),
			new TicketRouter(
				tickets,
				workflow,
				new TicketHistoryService(ticketHistory, taskAgentStore),
				notifications,
				new TicketDiffService(workflowStore, workspaces, git, differences, workspaceDiffs),
			),
			new EpicRouter(epics),
			new CostRouter(cost),
			new WorkspaceRouter(workspaces),
			new UpstreamSyncRouter(upstreamSync),
			new RepositoryBrowserRouter(
				new RepositoryBrowserService(
					new RepositoryBrowserClient(config.dataDirectory, git, repositories),
					projects,
					access,
				),
			),
			new TerminalRouter(terminals),
			new PullRequestRouter(pullRequests),
			new PushRouter(pushStore, config.origin),
		],
		assets,
	);
	app.on("error", (err) => log.error({ err }, "HTTP request failed"));
	const server = createServer(app.callback());
	const terminalSockets = new TerminalSocket(terminals, access, sleep);
	terminalSockets.register(server, (request) => request.url === liveUpdatesPath);
	server.on("upgrade", (request, socket, head) => {
		if (request.url === liveUpdatesPath) liveUpdates.upgrade(request, socket, head);
	});
	lifecycle.register(() => terminalSockets.close());
	let listening: Promise<void> = Promise.resolve();
	lifecycle.register(() =>
		listening
			.catch(() => {})
			.then(() =>
				(async () => {
					if (!server.listening) {
						return;
					}
					const drained = new Promise<void>((resolve, reject) =>
						server.close((error) => (error ? reject(error) : resolve())),
					);
					server.closeIdleConnections();
					await Promise.all([agentRouter.close(), closePreview(), liveUpdates.close()]);
					await agents.shutdown();
					await terminalSockets.close();
					await terminals.shutdown();
					await git.close();
					await drained;
				})(),
			),
	);
	lifecycle.register(closeRemoteTests);
	// Lifecycle runs in reverse registration order. Drain ticks before HTTP teardown closes AgentService.
	const workflowAbort = new AbortController();
	const workflowLoop = (async () => {
		await startupRecovery;
		while (!workflowAbort.signal.aborted) {
			wakeRequested = false;
			try {
				await workflow.tick(actor);
			} catch (err) {
				log.error({ err }, "Ticket scheduler failed");
			}
			if (wakeRequested || workflowAbort.signal.aborted) continue;
			schedulerWait = new AbortController();
			try {
				await sleep(500, AbortSignal.any([workflowAbort.signal, schedulerWait.signal]));
			} catch (err) {
				if (!schedulerWait.signal.aborted && !workflowAbort.signal.aborted) throw err;
			} finally {
				schedulerWait = undefined;
			}
		}
	})();
	lifecycle.register(async () => {
		workflowAbort.abort();
		await workflowLoop;
	});
	lifecycle.register(async () => forgeLogs?.close());
	listening = new Promise<void>((resolve, reject) => {
		const onError = (error: Error) => {
			reject(error);
		};
		server.once("error", onError);
		server.listen(config.port, "0.0.0.0", () => {
			server.off("error", onError);
			resolve();
		});
	});
	await listening;
	if (!lifecycle.isOpen()) return;
	if (config.metricsPort !== undefined) {
		const metrics = new ForgeMetrics(costStore, quotas, performanceStore, providerStore, () => new Date(), {
			queue: new AgentQueueStore(database),
			runtime: runtimeMetricsStore,
		});
		const metricsServer = createServer((request, response) => {
			void metrics.handle(request, response, (err) => log.warn({ err }, "Forge metrics scrape failed"));
		});
		const metricsListening = new Promise<void>((resolve, reject) => {
			metricsServer.once("error", reject);
			metricsServer.listen(config.metricsPort, "0.0.0.0", () => {
				metricsServer.off("error", reject);
				resolve();
			});
		});
		lifecycle.register(async () => {
			await metricsListening.catch(() => {});
			if (metricsServer.listening)
				await new Promise<void>((resolve, reject) =>
					metricsServer.close((error) => (error ? reject(error) : resolve())),
				);
		});
		await metricsListening;
		if (!lifecycle.isOpen()) return;
		metricsServer.on("error", (error) => {
			throw error;
		});
	}
	server.on("error", (error) => {
		throw error;
	});
	log.info({ port: config.port }, "Forge listening");
	const telemetryRecoveryAbort = new AbortController();
	const telemetryRecovery = performance
		.recover(telemetryRecoveryAbort.signal)
		.catch((err: unknown) => log.warn({ err }, "Historical request telemetry recovery failed"));
	lifecycle.register(async () => {
		telemetryRecoveryAbort.abort();
		await telemetryRecovery;
	});
	void connection
		.initialize()
		.catch((err: unknown) => log.warn({ err }, "Codex unavailable; project HTTP remains available"));
};

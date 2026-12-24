import { costRangeSchema, defaultCostRange, type Costs } from "@forge/contracts";
import type { AgentView } from "@forge/contracts/agents";
import type { DockerOverview } from "@forge/contracts/docker";
import {
	defaultMaxHandoffs,
	type ModelProvider,
	type ModelProviderHealth,
	type RelayMetrics,
} from "@forge/contracts/model-providers";
import type { PipelineRun } from "@forge/contracts/pipelines";
import { defaultForgeSettings, type AboutSettings } from "@forge/contracts/settings";
import type { TaskAgent } from "@forge/contracts/task-agents";
import {
	archivedPageQuerySchema,
	createTicketSchema,
	defaultBoardSettings,
	ticketPrioritySchema,
	type EpicDetail,
	type EpicSummary,
	type Ticket,
} from "@forge/contracts/tickets";
import type { Plugin } from "vite";

import { costFixture } from "./cost-fixture.ts";
import { historyFixture } from "./history-fixture.ts";

const date = "2026-11-02T00:00:00.000Z";
const [openaiProvider, busyMacBook, idleMacBook, offlineMacBook] = [
	{
		id: "123e4567-e89b-42d3-a456-426614174099",
		name: "OpenAI",
		kind: "openai",
		retired: false,
		maxConcurrentAgents: 3,
		maxHandoffs: defaultMaxHandoffs,
	},
	{
		id: "123e4567-e89b-42d3-a456-426614174098",
		name: "MacBook Pro M4",
		kind: "ollama",
		endpoint: "http://ollama-relay:8081/macbook-pro-m4/openai/v1",
		retired: false,
		maxConcurrentAgents: 2,
		maxHandoffs: null,
		contextWindow: 65_536,
		supportedConcurrency: 4,
		comparisonModel: "gpt-5.4",
	},
	{
		id: "123e4567-e89b-42d3-a456-426614174097",
		name: "MacBook Pro M3",
		kind: "ollama",
		endpoint: "http://ollama-relay:8081/macbook-pro-m3/openai/v1",
		retired: false,
		maxConcurrentAgents: 2,
		maxHandoffs: 5,
		contextWindow: 32_768,
		supportedConcurrency: 2,
	},
	{
		id: "123e4567-e89b-42d3-a456-426614174096",
		name: "MacBook Air M2",
		kind: "ollama",
		endpoint: "http://ollama-relay:8081/macbook-air-m2/openai/v1",
		retired: false,
		maxConcurrentAgents: 1,
		maxHandoffs: defaultMaxHandoffs,
		contextWindow: 16_384,
		supportedConcurrency: 1,
	},
] as const satisfies readonly ModelProvider[];
const relayProviders = [busyMacBook, idleMacBook, offlineMacBook];
const gibibyte = 1024 ** 3;

const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const costNow = Math.floor(Date.now() / 300_000) * 300_000;
const costSince = costNow - 29 * dayMs;
const iso = (time: number) => new Date(time).toISOString();
const costRange = (url: URL) => {
	const range = costRangeSchema.safeParse(url.searchParams.get("range")).data ?? defaultCostRange;
	const duration = -Number.parseInt(range, 10) * (range.endsWith("hr") ? hourMs : dayMs);
	return { cutoff: Math.max(costSince, costNow - duration), hourly: range.endsWith("hr") && duration <= dayMs };
};

const usageFor = (turns: number) =>
	costFixture(
		{ input: 73500 * turns, cached: 47000 * turns, output: 3400 * turns, turns },
		0.3 * turns,
		0.084 * turns,
		0.014 * turns,
	);
const providerUsage = (turns: number, benchmarkModels: string[] = []) => {
	const { input, cached, output, localCurrencies, apiUsd } = usageFor(turns);
	const incomplete = Math.floor(turns / 17);
	const interruptedTurns = Math.floor(turns / 11);
	return {
		input,
		cached,
		output,
		turns,
		apiAud: localCurrencies[0]!.api,
		incomplete,
		incompleteTokens: incomplete,
		details: turns
			? {
					apiUsd,
					pricedTurns: turns - incomplete,
					noPrice: 0,
					noFx: Math.floor(turns / 29),
					backfilled: 0,
					approximate: 0,
					durationMs: turns * 98_000,
					timedTurns: turns,
					completedTurns: turns - interruptedTurns,
					failedTurns: 0,
					interruptedTurns,
					unknownOutcome: 0,
					partialTurns: interruptedTurns,
					benchmarkModels,
				}
			: undefined,
	};
};
const localUsage = (turns: number) => ({
	...providerUsage(turns, ["gpt-5.4"]),
	weeklySavedPercent: usageFor(turns).weeklyUsagePercent,
	incompleteWeekly: Math.floor(turns / 17),
});
const previewProviders = (turns: number, localTurns: number): Pick<Costs, "providers" | "providerTotals"> => {
	const secondaryTurns = Math.floor(localTurns / 4);
	const primaryTurns = localTurns - secondaryTurns;
	const openai = providerUsage(turns - localTurns);
	const share = (count: number) => (turns ? (100 * count) / turns : 0);
	return {
		providerTotals: { openai, ollama: localUsage(localTurns) },
		providers: [
			{
				id: openaiProvider.id,
				name: openaiProvider.name,
				kind: openaiProvider.kind,
				current: true,
				workSharePercent: share(openai.turns),
				...openai,
			},
			...relayProviders.map(({ id, name, kind }, index) => {
				const count = [primaryTurns, secondaryTurns, 0][index]!;
				return { id, name, kind, workSharePercent: share(count), ...localUsage(count) };
			}),
		],
	};
};
const previewUsage = (samples: CostSample[]) => {
	const turns = sumTurns(samples);
	const localTurns = sumLocalTurns(samples);
	const apiTurns = turns - localTurns;
	const usage = usageFor(turns);
	const cloud = usageFor(apiTurns);
	return {
		...usage,
		apiUsd: cloud.apiUsd,
		weeklyUsagePercent: cloud.weeklyUsagePercent,
		effectiveUsd: cloud.effectiveUsd,
		weeklyBuckets: cloud.weeklyBuckets,
		localCurrencies: cloud.localCurrencies,
		providerTotals: { openai: providerUsage(apiTurns), ollama: localUsage(localTurns) },
		incomplete: { ...usage.incomplete, api: Math.floor(apiTurns / 17), tokens: Math.floor(turns / 17) },
	};
};

type CostPhase = Costs["phases"][number]["phase"];
type CostSample = { at: number; turns: number; phase: CostPhase };
const sumTurns = (samples: CostSample[]) => samples.reduce((total, sample) => total + sample.turns, 0);
const sumLocalTurns = (samples: CostSample[]) =>
	samples.reduce((total, sample) => total + Math.round(sample.turns / 3), 0);
const phases = ["planning", "implementation", "review", "rebase", "chat"] as const;
const samplePhases = (samples: CostSample[]): Costs["phases"] =>
	phases.flatMap((phase) => {
		const selected = samples.filter((sample) => sample.phase === phase);
		return selected.length ? [{ phase, ...previewUsage(selected) }] : [];
	});
const ticketSamples = (ticket: Ticket): CostSample[] => {
	if (ticket.status === "backlog" || ticket.status === "todo") return [];
	const number = Number(ticket.id.slice(5));
	const dates = Array.from({ length: 29 }, (_, index) => index);
	const phasePattern = [
		"implementation",
		"planning",
		"implementation",
		"review",
		"implementation",
		"rebase",
	] as const;
	return dates.flatMap((daysAgo) => {
		const turns = (number * 5 + daysAgo * 3) % (number === 136 ? 21 : 5 + (number % 5));
		if (!turns || (number + daysAgo) % 4 === 0) return [];
		const at = costNow - daysAgo * dayMs - ((number + daysAgo * 3) % 18) * hourMs;
		return [{ at, turns, phase: phasePattern[(number + daysAgo) % phasePattern.length]! }];
	});
};
const chats: CostSample[] = Array.from({ length: 29 }, (_, daysAgo) => ({
	at: costNow - daysAgo * dayMs - hourMs,
	turns: 3 + ((daysAgo * 3) % 7),
	phase: "chat",
}));
const previewSeries = (samples: CostSample[], cutoff: number, interval: number) => {
	const turnsByTime = new Map<number, number>();
	for (const sample of samples) {
		const bucket = Math.floor(sample.at / interval) * interval;
		turnsByTime.set(bucket, (turnsByTime.get(bucket) ?? 0) + sample.turns);
	}
	const start = Math.floor(cutoff / interval) * interval;
	return Array.from({ length: Math.floor((costNow - start) / interval) + 1 }, (_, index) => {
		const at = start + index * interval;
		const { input, cached, output } = usageFor(turnsByTime.get(at) ?? 0);
		return { date: interval === dayMs ? iso(at).slice(0, 10) : iso(at), input, cached, output };
	});
};
const weeklyReset = costNow + 5 * dayMs;
const usageWindow = {
	bucket: "Codex",
	bucketId: "codex",
	minutes: 10080,
	usedPercent: 39,
	resetsAt: iso(weeklyReset),
} as const;
const observations = Array.from({ length: 2 * 288 + 1 }, (_, index) => ({
	...usageWindow,
	observedAt: iso(costNow - (576 - index) * 300_000),
	usedPercent: Math.round(39 * Math.pow(index / 576, 1.35) * 10) / 10,
}));
const head = "a".repeat(40);
const baseSha = "b".repeat(40);
const commit = { sha: head, subject: "Improve repository navigation", author: "Owner", date };
const empty = { files: [], patch: "", truncated: false };
const change = {
	files: [{ path: "src/index.ts", binary: false }],
	patch: "diff --git a/src/index.ts b/src/index.ts\n--- a/src/index.ts\n+++ b/src/index.ts\n@@ -1 +1 @@\n-export const greeting = 'Hello';\n+export const greeting = 'Hello, Forge';\n",
	truncated: false,
};
const revision = { baseSha, head, mergeBase: baseSha };
const files: Record<string, string> = {
	"README.md":
		"# Forge\n\nA workspace for building your next repository.\n\n## Development\n\nRun `pnpm dev` to start the application.\n",
	"package.json": '{\n  "name": "forge-demo",\n  "private": true,\n  "scripts": { "dev": "vite" }\n}\n',
	"src/index.ts": "export const greeting = 'Hello, Forge';\n",
	"src/style.css": "body {\n  margin: 0;\n  font-family: system-ui, sans-serif;\n}\n",
};
const projects = [
	{
		id: "123e4567-e89b-42d3-a456-426614174000",
		name: "Forge",
		status: "ready",
		createdAt: date,
		upstreamSyncAvailable: true,
	},
	{ id: "123e4567-e89b-42d3-a456-426614174010", name: "Homelab dashboard", status: "ready", createdAt: date },
];
const previewChatId = "123e4567-e89b-42d3-a456-426614174120";
const previewFramePath = `/api/agents/${previewChatId}/preview/1/frames`;
const mockPreviewFrame = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 420" width="640" height="420">
	<rect width="640" height="420" fill="#f0f4f8"/>
	<rect width="640" height="64" fill="#17283a"/>
	<text x="32" y="40" fill="white" font-family="system-ui" font-size="22" font-weight="bold">Forge</text>
	<text x="32" y="121" fill="#17283a" font-family="system-ui" font-size="30" font-weight="bold">Project dashboard</text>
	<rect x="32" y="150" width="576" height="186" rx="12" fill="white" stroke="#d5dde6"/>
	<text x="56" y="194" fill="#17283a" font-family="system-ui" font-size="22" font-weight="bold">Repository navigation</text>
	<text x="56" y="231" fill="#405870" font-family="system-ui" font-size="17">Browse branches, files and recent changes.</text>
	<rect x="56" y="258" width="185" height="44" rx="6" fill="#205db3"/>
	<text x="74" y="286" fill="white" font-family="system-ui" font-size="17">Browse repository</text>
</svg>`;
const epics = [
	{
		id: "EPIC-1",
		title: "Repository experience",
		description: "Improve how people browse and navigate repositories.",
	},
	{ id: "EPIC-2", title: "Dashboard foundations", description: "Build the first set of Homelab dashboard features." },
].map((epic, index) => ({ ...epic, projectId: projects.at(index)!.id, archivedAt: undefined as string | undefined }));
const recentTicketTitles = [
	"Document project defaults for new tickets",
	"Add a compact activity view for mobile",
	"Retain the selected chat after project navigation",
	"Show CI status on the ticket board",
	"Repair the merge queue after a worker restarts",
	"Group pending approvals by conversation",
	"Keep repository filters when switching branches",
	"Stream partial tool output into the chat timeline",
	"Add keyboard shortcuts for ticket navigation",
	"Defer workspace cleanup until the pipeline finishes",
	"Display local runner capacity in Model providers",
	"Show the effective plan cost in the ticket summary",
	"Prevent a stale event from reopening merged tickets",
	"Preserve terminal scrollback across reconnects",
	"Improve the mobile layout for long pull request titles",
	"Refresh provider health after an agent finishes",
	"Record token usage for interrupted implementation turns",
	"Fix repository file links in project chats",
	"Show archived work in the cost history",
	"Reconcile completed reviews after a Forge restart",
	"Read cache usage from Ollama request telemetry",
	"Resume the active implementation after plan handoff",
	"Make worktree cleanup resilient to a missing checkout",
	"Allow changing implementer agent while ticket is in progress",
];
const navigationPlan = {
	revision: 1,
	text: "## Repository navigation\n\n- Keep the active section visible on mobile.\n- Preserve links to each section when the layout changes.",
};
const searchPlan = {
	revision: 1,
	text: "## Search ranking\n\nRank exact title matches first, followed by title prefixes and description matches. Break ties by title and then ticket key.\n\n1. Normalize the query and searchable fields for case-insensitive matching.\n2. Preserve the existing filters and empty-query ordering.\n3. Verify match order, ties, and queries with no results.",
};
const dockerOverview: DockerOverview = {
	available: true,
	statisticsAt: date,
	statisticsStale: false,
	operation: null,
	containers: [
		{
			id: "d1".repeat(32),
			name: "forge-preview-web",
			image: "node:24-alpine",
			status: "Up 8 minutes",
			ports: "5173/tcp",
			stats: {
				cpu: "1.24%",
				memory: "128 MiB / 2 GiB",
				network: "840 kB / 1.2 MB",
				block: "16 MB / 4 MB",
				processes: "12",
			},
		},
		{
			id: "d2".repeat(32),
			name: "forge-preview-db",
			image: "postgres:17-alpine",
			status: "Up 8 minutes",
			ports: "5432/tcp",
			stats: {
				cpu: "0.08%",
				memory: "64 MiB / 2 GiB",
				network: "210 kB / 96 kB",
				block: "8 MB / 2 MB",
				processes: "7",
			},
		},
	],
};

export interface IMockApi {
	/** Returns a deterministic fixture, or undefined for an unknown route or query. */
	read(url: URL): unknown;
}

export class MockApi implements IMockApi {
	private readonly routes = new Map<string, (url: URL) => unknown>();
	private readonly boardTickets: Ticket[] = [];
	private readonly transcripts = new Map<string, { generation: number; revision: number }>();

	constructor(emptyNotifications = false) {
		const planner = { name: "Planner", avatarColour: "Sky", avatarSymbol: "Robot" } as const;
		const implementer = { name: "Local implementer", avatarColour: "Mint", avatarSymbol: "Terminal" } as const;
		const plannerAgentId = "123e4567-e89b-42d3-a456-426614174090";
		this.routes.set("/api/projects", () => projects);
		this.routes.set("/api/settings", () => defaultForgeSettings);
		this.routes.set("/api/settings/about", (): AboutSettings => ({
			backend: { commitSha: null, packageVersion: null, codexCliVersion: null },
			relay: { status: "unconfigured", build: null, clients: [] },
		}));
		this.routes.set("/api/tickets/agent-metrics", () => ({
			providers: [
				{ providerId: openaiProvider.id, running: 1, reserved: 1 },
				{ providerId: busyMacBook.id, running: 1, reserved: busyMacBook.maxConcurrentAgents },
			],
			agents: [{ agentId: plannerAgentId, queued: 2 }],
		}));
		this.routes.set("/api/model-providers/health", (): ModelProviderHealth[] => [
			{ providerId: openaiProvider.id, status: "usage-limits-reached" },
			{ providerId: busyMacBook.id, status: "healthy" },
			{ providerId: idleMacBook.id, status: "healthy" },
			{ providerId: offlineMacBook.id, status: "unhealthy" },
		]);
		this.routes.set("/api/model-providers", () => [openaiProvider, ...relayProviders]);
		this.routes.set("/api/model-providers/relay-metrics", (): RelayMetrics[] => [
			{
				providerId: busyMacBook.id,
				freshness: "fresh",
				receivedAt: date,
				macos: {
					chipName: "Apple M4 Pro",
					deviceModel: "Mac16,7",
					macosVersion: "26.1",
					ollamaVersion: "0.12.9",
					batteryPercent: 96,
					powerWatts: 24.6,
					powerSource: "ac",
					gpuUtilization: 72,
					memory: { total: 48 * gibibyte, free: 14 * gibibyte },
				},
			},
			{
				providerId: idleMacBook.id,
				freshness: "fresh",
				receivedAt: date,
				macos: {
					chipName: "Apple M3 Pro",
					deviceModel: "Mac15,7",
					macosVersion: "26.1",
					ollamaVersion: "0.12.9",
					batteryPercent: 78,
					powerWatts: 3.2,
					powerSource: "battery",
					gpuUtilization: 2,
					memory: { total: 36 * gibibyte, free: 25 * gibibyte },
				},
			},
			{ providerId: offlineMacBook.id, freshness: "offline", receivedAt: null },
		]);
		this.routes.set("/api/model-providers/comparison-models", () => ({
			models: ["gpt-6.1-terra", "gpt-5.5", "gpt-5.4"],
			defaultModel: "gpt-6.1-terra",
		}));
		const ollamaOptions = (models: string[]) => () => ({
			models: models.map((id) => ({ id, name: id, isDefault: false })),
			skills: [],
			supportsAutoReview: false as const,
		});
		this.routes.set(
			`/api/model-providers/${busyMacBook.id}/model-options`,
			ollamaOptions(["llama3.1:8b", "local:latest", "qwen3-coder:30b"]),
		);
		this.routes.set(
			`/api/model-providers/${idleMacBook.id}/model-options`,
			ollamaOptions(["local:latest", "qwen3-coder:30b"]),
		);
		this.routes.set(`/api/model-providers/${offlineMacBook.id}/model-options`, () => {
			throw new Error("ollama-unreachable");
		});
		this.routes.set("/api/task-agents", (): TaskAgent[] => [
			{
				id: plannerAgentId,
				...planner,
				maxConcurrentTickets: 2,
				models: [
					{
						providerId: openaiProvider.id,
						model: "preview-model",
						reasoningEffort: "high",
					},
					{ providerId: busyMacBook.id, model: "local:latest" },
					{ providerId: idleMacBook.id, model: "local:latest" },
				],
				retired: false,
			},
			{
				id: "123e4567-e89b-42d3-a456-426614174091",
				...implementer,
				maxConcurrentTickets: 2,
				models: [{ providerId: busyMacBook.id, model: "local:latest" }],
				retired: false,
			},
		]);
		this.routes.set("/api/board/settings", () => defaultBoardSettings);
		this.routes.set("/api/board/docker", () => dockerOverview);
		this.routes.set("/api/accounts", () => ({
			codex: { connection: "available", account: { name: "owner@example.test" }, login: { state: "completed" } },
			github: { connection: "available", login: { state: "idle" } },
		}));
		const samplesByTicket = new Map<string, CostSample[]>();
		const boardTickets = this.boardTickets;
		this.routes.set("/api/tickets/notifications", () =>
			(emptyNotifications ? [] : boardTickets)
				.filter((ticket) => ticket.needsAttention)
				.map((ticket) => ({
					id: `plan-${ticket.id}`,
					at: date,
					kind: "plan",
					ticket,
					epic: { ...epics.find((epic) => epic.id === ticket.epicId)!, createdAt: date },
					workflow: this.routes.get(`/api/tickets/${ticket.id}/workflow`)!(new URL("http://localhost")),
				})),
		);
		this.routes.set("/api/tickets", (url) =>
			boardTickets.filter((ticket) => url.searchParams.get("includeArchived") === "true" || !ticket.archivedAt),
		);
		this.routes.set("/api/costs", (url): Costs => {
			const { cutoff, hourly } = costRange(url);
			const ticketSamples: CostSample[] = [];
			const tickets = boardTickets.map(({ id, title, epicId, status, archivedAt }) => {
				const samples = samplesByTicket.get(id)!.filter((sample) => sample.at >= cutoff);
				ticketSamples.push(...samples);
				return {
					id,
					title,
					epicId: epicId ?? undefined,
					status,
					archivedAt,
					...previewUsage(samples),
					phases: samplePhases(samples),
				};
			});
			const chatSamples = chats.filter((sample) => sample.at >= cutoff);
			const allSamples = [...ticketSamples, ...chatSamples];
			const turns = sumTurns(allSamples);
			const ticketEstimates = previewUsage(ticketSamples);
			const allocated = ticketEstimates.weeklyUsagePercent ?? 0;
			return {
				...previewProviders(turns, sumLocalTurns(allSamples)),
				since: iso(cutoff),
				tickets,
				totals: previewUsage(allSamples),
				chats: previewUsage(chatSamples),
				ticketEstimates,
				phases: samplePhases(allSamples),
				days: previewSeries(allSamples, cutoff, dayMs),
				hours: hourly ? previewSeries(allSamples, cutoff, hourMs) : undefined,
				quotaAttribution: [{ bucketId: "codex", consumption: allocated + 9, allocated, unallocated: 9 }],
				limits: {
					plan: "plus",
					windows: [
						{
							bucket: "Codex",
							bucketId: "codex",
							minutes: 300,
							usedPercent: 64,
							resetsAt: iso(costNow + 2 * hourMs),
						},
						usageWindow,
					],
				},
				weeklyBudget: {
					window: { from: iso(cutoff), to: iso(costNow) },
					defaultBucketId: "codex",
					buckets: [
						{
							bucketId: "codex",
							bucket: "Codex",
							remainingPercent: 61,
							lastObservedAt: iso(costNow),
							resetsAt: iso(weeklyReset),
							fresh: true,
							additionalTickets: 12,
							completedTickets: 8,
							coverageHours: Math.min(48, (costNow - cutoff) / hourMs),
							consumption: 39,
							periodStart: iso(costNow - 2 * dayMs),
							periodEnd: iso(costNow),
							observations: observations.filter((entry) => Date.parse(entry.observedAt) >= cutoff),
						},
					],
				},
			};
		});
		for (const [projectIndex, project] of projects.entries()) {
			const epicId = epics[projectIndex]!.id;
			const id = project.id.replace(/0$/, "1");
			const prId = project.id.replace(/0$/, "2");
			const workspace = {
				id,
				projectId: project.id,
				name: "Repository files",
				branch: `forge/workspace/${id}`,
				head,
				baseSha,
				status: "ready",
				createdAt: date,
			};
			const pr = {
				id: prId,
				projectId: project.id,
				workspaceId: id,
				branch: workspace.branch,
				base: "main",
				title: "Improve repository navigation",
				body: "Simplify browsing files and reviewing changes.",
				status: "open",
				createdAt: date,
			};
			const projectRoot = `/api/projects/${project.id}`;
			const workflowPath = ".github/workflows/ci.yml";
			const completed = { startedAt: date, finishedAt: "2026-11-02T00:08:27.000Z" };
			const builds: Omit<PipelineRun["jobs"][number], keyof typeof completed | "steps">[] = [
				{ id: "lint", name: "Lint", needs: [], matrix: {}, state: "succeeded", githubJobId: 60001 },
				{
					id: "test",
					name: "Tests",
					needs: ["lint"],
					matrix: { node: 22 },
					state: "succeeded",
					githubJobId: 60002,
				},
				{ id: "test", name: "Tests", needs: ["lint"], matrix: { node: 24 }, state: "failed" },
				{ id: "package", name: "Package", needs: ["test"], matrix: {}, state: "skipped" },
			];
			const pipeline: PipelineRun = {
				...completed,
				id: project.id.replace(/0$/u, "8"),
				projectId: project.id,
				branch: "main",
				workflowPath,
				workflowName: "Continuous integration",
				event: "push",
				commit: head,
				state: "failed",
				createdAt: date,
				failure: null,
				provider: "github-actions",
				remoteRun: {
					repository: "example/pipelines",
					branch: "forge-ci/main",
					deadlineAt: "2026-11-02T01:00:00.000Z",
					pushPhase: "pushed",
					runId: 12345,
					attempt: 1,
					conclusion: "failure",
				},
				jobs: builds.map((job) => ({
					...job,
					...completed,
					steps: ["Check out source", "Run " + job.name.toLowerCase()].map((name, order) => ({
						...completed,
						id: String(order),
						name,
						order,
						phase: "Main",
						state: job.state === "skipped" || order !== 0 ? job.state : "succeeded",
					})),
				})),
			};
			const earlier: PipelineRun = {
				...pipeline,
				id: project.id.replace(/0$/u, "9"),
				workflowName: "Package verification",
				workflowPath: ".github/workflows/package.yml",
				branch: "feature/navigation",
				commit: baseSha,
				event: "workflow_dispatch",
				state: "succeeded",
				createdAt: "2026-11-01T21:04:00.000Z",
				startedAt: "2026-11-01T21:04:02.000Z",
				finishedAt: "2026-11-01T21:07:18.000Z",
				jobs: pipeline.jobs.map((job) => ({
					...job,
					state: "succeeded",
					steps: job.steps.map((step) => ({ ...step, state: "succeeded" })),
				})),
			};
			const runs = [pipeline, earlier];
			this.routes.set(`${projectRoot}/pipelines`, (url) => {
				if (!this.validBranch(url)) return undefined;
				return {
					commit: url.searchParams.get("branch") === "main" ? head : baseSha,
					workflows: runs.map((run) => ({
						path: run.workflowPath,
						name: run.workflowName,
						events: ["push", "workflow_dispatch"],
						messages: [],
					})),
				};
			});
			this.routes.set(`${projectRoot}/pipeline-runs`, (url) => ({
				runs:
					Number(url.searchParams.get("offset")) > 0
						? []
						: runs.map(({ jobs: _jobs, ...summary }) => summary),
				hasMore: false,
			}));
			for (const run of runs) {
				const runRoute = `${projectRoot}/pipeline-runs/${run.id}`;
				this.routes.set(runRoute, () => run);
			}
			const agent: AgentView["thread"] = {
				id: project.id.replace(/0$/, "5"),
				projectId: project.id,
				workspaceId: project.id.replace(/0$/, "6"),
				title: "Review repository navigation",
				createdAt: date,
				status: "waiting",
				providerId: openaiProvider.id,
				providerName: openaiProvider.name,
			};
			const previewChat: AgentView["thread"] = {
				...agent,
				id: previewChatId,
				title: "Review the web preview",
				status: "idle",
			};
			this.routes.set(`${projectRoot}/agents`, () => [agent]);
			this.routes.set(`${projectRoot}/chats`, (url) =>
				url.searchParams.get("archived") === "true"
					? []
					: [
							{
								id: agent.id,
								projectId: agent.projectId,
								title: agent.title,
								createdAt: agent.createdAt,
								status: agent.status,
								providerId: agent.providerId,
								providerName: agent.providerName,
								working: false,
								attention: true,
							},
							...(project === projects[0]
								? [
										{
											id: previewChat.id,
											projectId: project.id,
											title: previewChat.title,
											status: previewChat.status,
											createdAt: previewChat.createdAt,
											providerId: previewChat.providerId,
											providerName: previewChat.providerName,
											working: false,
											attention: false,
										},
									]
								: []),
						],
			);
			const agentOptions = () => ({
				models: [
					{
						id: "preview-model",
						name: "Codex",
						isDefault: true,
						defaultReasoningEffort: "medium",
						supportedReasoningEfforts: ["medium", "high"].map((reasoningEffort) => ({
							reasoningEffort,
							description: reasoningEffort,
						})),
					},
				],
				skills: [{ name: "review", description: "Review changes and check behavior" }],
			});
			this.routes.set(`/api/model-providers/${openaiProvider.id}/model-options`, agentOptions);
			this.routes.set(`/api/agents/${agent.id}/options`, agentOptions);
			this.routes.set(`/api/agents/${agent.id}/files`, () => ["src/main.ts"]);
			const agentView = (): AgentView => ({
				thread: agent,
				items: [
					{ id: "user", role: "user", text: "Review the navigation and suggest a small improvement." },
					{
						id: "activity",
						role: "activity",
						title: "git status --short",
						status: "completed",
						text: "Working tree clean",
					},
					{
						id: "read",
						role: "activity",
						title: "Read src/main.ts",
						status: "completed",
						text: "Read application routing and repository navigation.",
					},
					{
						id: "answer",
						role: "assistant",
						text: "The project sections are clear. I can improve the mobile layout and verify it in the browser.",
					},
				],
				requests: [
					{
						id: "preview-question",
						kind: "input",
						description: "Choose the next step",
						questions: [
							{
								id: "scope",
								question: "Which scope should I use?",
								secret: false,
								options: ["Mobile navigation", "All navigation"],
							},
						],
					},
				],
				truncated: false,
			});
			this.routes.set(`/api/agents/${agent.id}`, agentView);
			this.updatesRoute(agent.id, agentView);
			if (project === projects[0]) {
				this.routes.set(`/api/agents/${previewChat.id}/options`, agentOptions);
				this.routes.set(`/api/agents/${previewChat.id}/files`, () => ["src/main.ts"]);
				const previewView = (): AgentView => ({
					thread: previewChat,
					items: [
						{ id: "user", role: "user", text: "Open the project dashboard in the web preview." },
						{ id: "answer", role: "assistant", text: "The project dashboard is ready to review." },
					],
					requests: [],
					truncated: false,
					preview: { revision: 1, status: "streaming" },
				});
				this.routes.set(`/api/agents/${previewChat.id}`, previewView);
				this.updatesRoute(previewChat.id, previewView);
			}
			const tickets: Ticket[] = [
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 11 : 13}`,
					projectId: project.id,
					title: "Add keyboard navigation",
					epicId,
					description: "Support keyboard shortcuts.",
					status: "todo",
					priority: "P3",
					agentStatus: "queued",
					assignee: planner,
					createdAt: date,
				},
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 12 : 14}`,
					projectId: project.id,
					title: "Improve search results",
					description: "Implement search ranking.",
					status: "in-progress",
					priority: "P3",
					agentStatus: "working",
					assignee: planner,
					createdAt: date,
					subtaskProgress: {
						titles: [
							"Normalize the query and searchable fields for case-insensitive matching",
							"Preserve the existing filters and empty-query ordering",
							"Verify match order, ties, and queries with no results",
						],
						completedCount: 1,
						currentState: "running",
					},
				},
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 1 : 4}`,
					projectId: project.id,
					title: "Define the next change",
					epicId,
					description: "Write a small, clear scope before starting work.",
					status: "backlog",
					priority: "P3",
					createdAt: date,
				},
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 2 : 5}`,
					projectId: project.id,
					title: "Improve repository navigation",
					epicId,
					description:
						"Review the completed navigation plan. The orange card and notification dot remain until the plan is approved.",
					status: "in-progress",
					priority: "P3",
					needsAttention: true,
					assignee: planner,
					createdAt: date,
				},
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 3 : 6}`,
					projectId: project.id,
					title: "Set up the repository",
					epicId,
					description: "Create the initial repository.",
					status: "done",
					priority: "P3",
					createdAt: date,
				},
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 7 : 8}`,
					projectId: project.id,
					title: "Explore initial requirements",
					description: "Capture requirements for the first release.",
					status: "done",
					priority: "P3",
					createdAt: date,
					archivedAt: date,
				},
			];
			tickets.push(
				...Array.from({ length: 2 }, (_, index): Ticket => ({
					id: `TASK-${15 + index + (project.id === projects.at(0)!.id ? 0 : 2)}`,
					projectId: project.id,
					title: `Archived preview task ${index + 1}`,
					description: "Completed preview task.",
					status: "done",
					priority: "P3",
					createdAt: date,
					archivedAt: date,
				})),
			);
			if (projectIndex === 0)
				tickets.push(
					...recentTicketTitles.map((title, index): Ticket => ({
						id: `TASK-${113 + index}`,
						projectId: project.id,
						title,
						description: title,
						epicId: index % 4 === 0 ? undefined : epicId,
						status:
							index === 0
								? "backlog"
								: index === 1
									? "todo"
									: index % 7 !== 1 && index % 5 === 0
										? "in-progress"
										: "done",
						priority: "P3",
						createdAt: date,
						archivedAt: index > 1 && index % 7 === 1 ? date : undefined,
					})),
				);
			boardTickets.push(...tickets);
			for (const ticket of tickets) {
				const samples = ticketSamples(ticket);
				samplesByTicket.set(ticket.id, samples);
				this.routes.set(`/api/tickets/${ticket.id}/cost`, (url) => {
					const { cutoff } = costRange(url);
					const selected = samples.filter((sample) => sample.at >= cutoff);
					return {
						since: iso(cutoff),
						phases: samplePhases(selected),
						ticket: previewUsage(selected),
					};
				});
				this.routes.set(`/api/tickets/${ticket.id}/history`, (url) => {
					const history = historyFixture(
						ticket.id,
						ticket.status,
						ticket.agentStatus === "working" ? "working" : "queued",
					);
					return {
						...history,
						events: history.events.filter((event) => event.id > Number(url.searchParams.get("after") ?? 0)),
					};
				});
				const working = ticket.agentStatus === "working";
				const plannerId = ticket.needsAttention
					? project.id.replace(/0$/, "7")
					: working
						? project.id.replace(/0$/, "8")
						: undefined;
				if (plannerId) {
					const conversation: AgentView = {
						thread: {
							id: plannerId,
							projectId: project.id,
							workspaceId: id,
							title: ticket.title,
							createdAt: date,
							status: working ? "running" : "idle",
						},
						items: working
							? [
									{
										id: "scope",
										role: "user",
										text: "Improve search ranking so exact title matches appear first.",
									},
									{
										id: "inspect",
										role: "activity",
										title: "Inspect search ranking",
										status: "completed",
										text: "Reviewed the existing search and filtering behavior.",
									},
									{
										id: "update",
										role: "assistant",
										text: "I’m checking the ranking rules and will preserve the existing filters.",
									},
									{
										id: "work",
										role: "activity",
										title: "Review search tests",
										status: "running",
										text: "Checking ranking and filter coverage.",
									},
								]
							: [
									{
										id: "scope",
										role: "user",
										text: "Make repository navigation easier to use on smaller screens.",
									},
									{
										id: "inspect",
										role: "activity",
										title: "Read repository navigation",
										status: "completed",
										text: "Reviewed the repository tabs and their links at desktop and mobile widths.",
									},
									{
										id: "findings",
										role: "assistant",
										text: "The tabs can overflow on narrow screens. I’ll keep the active tab in view and preserve links to each section.",
									},
									{ id: "plan", role: "assistant", kind: "plan", text: navigationPlan.text },
								],
						requests: [],
						truncated: false,
						contextWindow: { used: 8200, max: 128000 },
					};
					this.routes.set(`/api/agents/${plannerId}`, () => conversation);
					this.updatesRoute(plannerId, () => conversation);
					this.routes.set(`/api/agents/${plannerId}/options`, agentOptions);
					this.routes.set(`/api/agents/${plannerId}/files`, () => Object.keys(files));
				}
				ticket.executionSettings = {
					plannerAgentId: "123e4567-e89b-42d3-a456-426614174090",
					implementerAgentId: "123e4567-e89b-42d3-a456-426614174091",
					...ticket.executionSettings,
				};
				this.routes.set(`/api/tickets/${ticket.id}`, () => ticket);
				this.routes.set(`/api/tickets/${ticket.id}/diff`, () =>
					ticket.status === "done" || ticket.id === "TASK-1"
						? {
								status: "ready",
								branch: ticket.status === "done" ? null : "ticket/task-1",
								baseSha,
								head,
								committed: {
									status: "available",
									truncated: false,
									files: [
										{
											path: "src/index.ts",
											status: "M",
											preview: {
												kind: "text",
												hunks: [
													{
														header: "@@ -1 +1 @@",
														lines: [
															{
																kind: "deletion",
																text: "-export const greeting = 'Hello';",
																old: 1,
															},
															{
																kind: "addition",
																text: "+export const greeting = 'Hello, Forge';",
																new: 1,
															},
														],
													},
												],
											},
										},
										...(ticket.id === "TASK-1"
											? Array.from({ length: 24 }, (_, index) => ({
													path: `src/navigation/section-${index + 1}.ts`,
													status: "A",
													preview: {
														kind: "text",
														hunks: [
															{
																header: "@@ -0,0 +1 @@",
																lines: [
																	{
																		kind: "addition",
																		text: `+export const section = ${index + 1};`,
																		new: 1,
																	},
																],
															},
														],
													},
												}))
											: []),
									],
								},
							}
						: { status: "unavailable", reason: "no-branch" },
				);
				this.routes.set(`/api/tickets/${ticket.id}/model-options`, agentOptions);
				this.routes.set(`/api/tickets/${ticket.id}/workflow`, () => ({
					ticketId: ticket.id,
					phase: ticket.status === "done" ? "implementation" : "planning",
					state:
						ticket.agentStatus === "queued"
							? "queued"
							: ticket.agentStatus === "working"
								? "running"
								: "idle",
					mergeAttempts: 0,
					plannerId,
					plan: ticket.needsAttention ? navigationPlan : working ? searchPlan : undefined,
				}));
			}
			const workspaceRoot = `/api/workspaces/${id}`;
			const repositoryRoot = `${projectRoot}/repository`;
			const commitFiles = [
				{ path: "src/index.ts", status: "M", additions: 2, deletions: 1, binary: false },
				{
					path: "src/theme.css",
					oldPath: "src/style.css",
					status: "R",
					additions: 1,
					deletions: 1,
					binary: false,
				},
				{ path: "assets/logo.bin", status: "A", additions: 0, deletions: 0, binary: true },
				{
					path: "scripts/check.sh",
					status: "M",
					additions: 0,
					deletions: 0,
					binary: false,
					oldMode: "100644",
					newMode: "100755",
				},
			];
			for (const sha of [head, baseSha]) {
				this.routes.set(`${repositoryRoot}/commits/${sha}`, () => ({
					...commit,
					sha,
					subject: sha === head ? commit.subject : "Initialize project",
					message:
						sha === head
							? `${commit.subject}\n\nKeep navigation consistent across desktop and mobile.\nRetain editor drafts while reviewing commits.`
							: "Initialize project",
					parents: sha === head ? [baseSha] : [],
					base: sha === head ? baseSha : null,
					files: commitFiles,
					additions: 3,
					deletions: 2,
					truncated: false,
				}));
				this.routes.set(`${repositoryRoot}/commits/${sha}/diff`, (url) => {
					const file = commitFiles.find((file) => file.path === url.searchParams.get("path"));
					if (!file || ![null, "true", "false"].includes(url.searchParams.get("ignoreWhitespace")))
						return undefined;
					const hidden = url.searchParams.get("ignoreWhitespace") === "true" && file.status === "R";
					return {
						path: file.path,
						status: file.status,
						binary: file.binary,
						oldMode: file.oldMode,
						newMode: file.newMode,
						submodule: false,
						truncated: false,
						additions: hidden ? 0 : file.additions,
						deletions: hidden ? 0 : file.deletions,
						hunks:
							file.additions && !hidden
								? [
										{
											header: "@@ -1 +1,2 @@",
											lines: [
												{ kind: "deletion", text: "export const greeting = 'Hello';", old: 1 },
												{
													kind: "addition",
													text: "export const greeting = 'Hello, Forge';",
													new: 1,
												},
												{ kind: "addition", text: "export const navigation = 'Code';", new: 2 },
											],
										},
									]
								: [],
					};
				});
			}
			this.routes.set(`${repositoryRoot}/upstream-sync`, () =>
				project.upstreamSyncAvailable
					? { state: "ready", branch: "main", ahead: 2, behind: 1 }
					: { state: "unconfigured" },
			);
			this.routes.set(projectRoot, () => project);
			this.routes.set(`${projectRoot}/workspaces`, () => [workspace]);
			this.routes.set(`${repositoryRoot}/branches`, () => [
				{ name: "main", sha: head },
				{ name: "feature/navigation", sha: baseSha },
			]);
			this.routes.set(`${repositoryRoot}/tree`, (url) => this.tree(url, true));
			this.routes.set(`${repositoryRoot}/tree-metadata`, (url) => this.treeMetadata(url));
			this.routes.set(`${repositoryRoot}/file`, (url) => this.file(url, true));
			this.routes.set(`${repositoryRoot}/history`, (url) =>
				this.validBranch(url)
					? {
							head,
							commits: [
								commit,
								{
									sha: baseSha,
									subject: "Initialize project",
									author: "Owner",
									date: "2026-11-01T00:00:00.000Z",
								},
							],
							hasMore: false,
						}
					: undefined,
			);
			this.routes.set(`${workspaceRoot}/tree`, (url) => this.tree(url, false));
			this.routes.set(`${workspaceRoot}/file`, (url) => this.file(url, false));
			this.routes.set(`${workspaceRoot}/diff`, () => ({
				comparison: "merge-base(main, workspace)..workspace",
				head,
				baseSha,
				branch: change,
				staged: empty,
				unstaged: change,
				untracked: empty,
			}));
			this.routes.set(`${workspaceRoot}/change-summary`, () => ({
				files: [
					"README.md",
					"src/search/ranking.ts",
					"src/search/ranking.test.ts",
					"src/search/results.ts",
					"src/search/query.ts",
					"src/search/sort.ts",
					"src/style.css",
				],
				fileCount: 7,
				additions: 123,
				deletions: 45,
				truncated: false,
			}));
			this.routes.set(`${workspaceRoot}/terminal`, () => ({}));
			this.routes.set(`${workspaceRoot}/pull-request-revision`, () => ({ revision, hasChanges: true }));
			this.routes.set(`${projectRoot}/pull-requests`, () => [pr]);
			this.routes.set(`/api/pull-requests/${prId}`, () => ({
				...pr,
				revision,
				approval: "none",
				discussion: [
					{
						id: project.id.replace(/0$/, "3"),
						pullRequestId: prId,
						kind: "comment",
						body: "Ready for a first review.",
						revision,
						createdAt: date,
					},
				],
			}));
			this.routes.set(`/api/pull-requests/${prId}/diff`, () => ({
				comparison: "merge-base(main, workspace)..workspace (committed)",
				revision,
				diff: change,
			}));
		}
		const summaries = epics.map((epic) => {
			const children = boardTickets.filter((ticket) => !ticket.archivedAt && ticket.epicId === epic.id);
			const counts = { backlog: 0, todo: 0, "in-progress": 0, done: 0 };
			for (const child of children) counts[child.status]++;
			const summary = {
				...epic,
				createdAt: date,
				counts,
				total: children.length,
				done: counts.done,
				complete: children.length > 0 && counts.done === children.length,
			};
			const detail: EpicDetail = { ...summary, children };
			this.routes.set(`/api/epics/${epic.id}`, () => detail);
			return summary;
		});
		this.routes.set("/api/epics", (url) =>
			summaries.filter((epic) => !epic.archivedAt || url.searchParams.get("includeArchived") === "true"),
		);
		const summaryById = new Map(summaries.map((epic) => [epic.id, epic] as const));
		const numericId = (id: string) => Number(id.slice(id.indexOf("-") + 1));
		/** Mirrors the backend keyset contract: archived records for one project, at most 100 per page. */
		const archivedPage = <T extends { id: string; projectId: string | null; archivedAt?: string }>(
			url: URL,
			records: readonly T[],
		) => {
			const query = archivedPageQuerySchema.safeParse(Object.fromEntries(url.searchParams));
			if (!query.success) return undefined;
			const { projectId, after } = query.data;
			const remaining = records
				.filter((record) => record.archivedAt && record.projectId === projectId)
				.sort((a, b) => numericId(a.id) - numericId(b.id))
				.filter((record) => after === undefined || numericId(record.id) > after);
			const items = remaining.slice(0, 100);
			const nextCursor = remaining.length > items.length ? numericId(items.at(-1)!.id) : null;
			return { items, nextCursor };
		};
		this.routes.set("/api/tickets/archived", (url) => {
			const page = archivedPage(url, boardTickets);
			if (!page) return undefined;
			const parents = new Map<string, EpicSummary>();
			for (const ticket of page.items) {
				if (!ticket.epicId) continue;
				const summary = summaryById.get(ticket.epicId);
				if (summary) parents.set(summary.id, summary);
			}
			return { ...page, parentEpics: [...parents.values()] };
		});
		this.routes.set("/api/epics/archived", (url) => archivedPage(url, epics));
	}

	read(url: URL): unknown {
		return this.routes.get(url.pathname)?.(url);
	}

	/** Serves both incremental contract variants: a snapshot without a cursor, one-item deltas with one. */
	private updatesRoute(chatId: string, snapshot: () => AgentView): void {
		this.routes.set(`/api/agents/${chatId}/updates`, (url) => {
			const state = this.transcripts.get(chatId) ?? { generation: 1, revision: 0 };
			this.transcripts.set(chatId, state);
			const view = snapshot();
			const last = view.items.at(-1);
			if (last && last.role === "assistant") last.text = `${last.text ?? ""}…`;
			else view.items.push({ id: `streamed-${state.revision}`, role: "assistant", text: "streaming…" });
			const cursor = `1:${chatId}:${state.generation}:${++state.revision}`;
			const request = url.searchParams.get("cursor");
			if (request === null) return { kind: "snapshot", cursor, view };
			const { items: _items, ...metadata } = view;
			return {
				kind: "delta",
				base: request,
				cursor,
				metadata,
				removed: [],
				upserts: [{ item: view.items.at(-1)!, index: view.items.length - 1 }],
			};
		});
	}

	/** Enforces the owner ticket contract for the priority mutation and ticket creation; other writes stay read-only. */
	write(url: URL, method: string, body: unknown): { status: number; value: unknown } {
		if (method === "POST" && url.pathname === "/api/tickets") {
			const input = createTicketSchema.safeParse(body);
			if (!input.success) return { status: 400, value: { error: "invalid-request" } };
			const next = Math.max(0, ...this.boardTickets.map((ticket) => Number(ticket.id.slice(5)) || 0)) + 1;
			const ticket: Ticket = {
				...input.data,
				id: `TASK-${next}`,
				status: "backlog",
				createdAt: iso(Date.now()),
			};
			this.boardTickets.push(ticket);
			return { status: 201, value: ticket };
		}
		const priority = url.pathname.match(/^\/api\/tickets\/([^/]+)\/priority$/u);
		if (method === "PATCH" && priority) {
			const record =
				typeof body === "object" && body !== null && !Array.isArray(body)
					? (body as Record<string, unknown>)
					: undefined;
			const input =
				record && Object.keys(record).length === 1 && Object.hasOwn(record, "priority")
					? ticketPrioritySchema.safeParse(record["priority"])
					: undefined;
			if (!input?.success) return { status: 400, value: { error: "invalid-request" } };
			const ticket = this.boardTickets.find((value) => value.id === decodeURIComponent(priority[1]!));
			if (!ticket) return { status: 404, value: { error: "ticket-not-found" } };
			if (ticket.archivedAt || ticket.status === "done")
				return { status: 409, value: { error: "ticket-conflict" } };
			ticket.priority = input.data;
			return { status: 200, value: ticket };
		}
		return { status: 405, value: { error: "mock-read-only" } };
	}

	private validBranch(url: URL): boolean {
		return ["main", "feature/navigation"].includes(url.searchParams.get("branch") ?? "main");
	}

	private tree(url: URL, committed: boolean): unknown {
		if (committed && !this.validBranch(url)) return undefined;
		const path = url.searchParams.get("path") ?? "";
		if (path !== "" && path !== "src") return undefined;
		const entries =
			path === ""
				? [
						{ name: "src", path: "src", kind: "directory" },
						{ name: "README.md", path: "README.md", kind: "file" },
						{ name: "package.json", path: "package.json", kind: "file" },
					]
				: [
						{ name: "index.ts", path: "src/index.ts", kind: "file" },
						{ name: "style.css", path: "src/style.css", kind: "file" },
					];
		return {
			path,
			...(committed ? { head } : {}),
			entries: committed ? entries : entries.map((entry) => ({ ...entry, lastChangedAt: date })),
			truncated: false,
		};
	}

	private treeMetadata(url: URL): unknown {
		if (!this.validBranch(url)) return undefined;
		if (url.searchParams.get("head") !== head) return undefined;
		const path = url.searchParams.get("path") ?? "";
		if (path !== "" && path !== "src") return undefined;
		const entries = path === "" ? ["README.md", "package.json", "src"] : ["src/index.ts", "src/style.css"];
		return { head, path, entries: entries.map((entry) => ({ path: entry, lastCommit: commit })) };
	}

	private file(url: URL, committed: boolean): unknown {
		if (committed && !this.validBranch(url)) return undefined;
		const path = url.searchParams.get("path") ?? "";
		if (!Object.hasOwn(files, path)) return undefined;
		return { path, content: files[path], ...(committed ? {} : { version: "1".repeat(64) }) };
	}
}

export const mockApi = (): Plugin => ({
	name: "forge-mock-api",
	apply: "serve",
	configureServer(server) {
		const api = new MockApi(process.env["FORGE_MOCK_EMPTY_NOTIFICATIONS"] === "1");
		server.middlewares.use((request, response, next) => {
			const url = new URL(request.url ?? "/", "http://forge.test");
			if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return next();
			response.setHeader("Content-Type", "application/json");
			response.setHeader("Cache-Control", "no-store");
			response.setHeader("X-Forge-Mock", "ticket-priority-only");
			const method = request.method ?? "GET";
			const writable =
				(method === "POST" && url.pathname === "/api/tickets")
				|| (method === "PATCH" && /^\/api\/tickets\/[^/]+\/priority$/u.test(url.pathname));
			if (method !== "GET" && method !== "HEAD" && !writable) {
				response.statusCode = 405;
				response.setHeader("Allow", "GET, HEAD");
				response.end(JSON.stringify({ error: "mock-read-only" }));
				return;
			}
			if (method !== "GET" && method !== "HEAD") {
				const chunks: Buffer[] = [];
				request.on("data", (chunk: Buffer) => chunks.push(chunk));
				request.on("end", () => {
					let body: unknown;
					try {
						body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
					} catch {
						body = undefined;
					}
					const result = api.write(url, method, body);
					response.statusCode = result.status;
					response.end(JSON.stringify(result.value));
				});
				return;
			}
			if (/^\/api\/agents\/[^/]+\/events$/u.test(url.pathname)) {
				const agentUrl = new URL(url.pathname.slice(0, -"/events".length), url);
				if (api.read(agentUrl)) {
					response.setHeader("Content-Type", "text/event-stream");
					if (request.method === "HEAD") response.end();
					else response.write(": connected\n\n");
					return;
				}
			}
			if (url.pathname === previewFramePath) {
				response.setHeader("Content-Type", "image/svg+xml");
				response.end(method === "HEAD" ? undefined : mockPreviewFrame);
				return;
			}
			const value = api.read(url);
			response.statusCode = value === undefined ? 404 : 200;
			response.end(request.method === "HEAD" ? undefined : JSON.stringify(value ?? { error: "not-found" }));
		});
	},
});

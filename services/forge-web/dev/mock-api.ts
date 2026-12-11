import { costRangeSchema, defaultCostRange, type Costs } from "@forge/contracts";
import type { AgentView } from "@forge/contracts/agents";
import type { DockerOverview } from "@forge/contracts/docker";
import { defaultMaxHandoffs, type ModelProvider, type ModelProviderHealth } from "@forge/contracts/model-providers";
import type { PipelineRun } from "@forge/contracts/pipelines";
import { defaultForgeSettings } from "@forge/contracts/settings";
import { defaultBoardSettings, type EpicDetail, type Ticket } from "@forge/contracts/tickets";
import type { Plugin } from "vite";

import { costFixture, phaseFixtures } from "./cost-fixture.ts";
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

const costCutoff = (url: URL) => {
	const range = costRangeSchema.safeParse(url.searchParams.get("range")).data ?? defaultCostRange;
	return Date.parse(date) + Number.parseInt(range, 10) * (range.endsWith("hr") ? 3_600_000 : 86_400_000);
};
const previewUsage = (turns: number) =>
	costFixture(
		{ input: 20500 * turns, cached: 12000 * turns, output: 2624 * turns, turns },
		(0.73 * turns) / 8,
		(1.17 * turns) / 8,
		(0.075 * turns) / 8,
	);
const previewProviderUsage = (turns: number) => {
	const { input, cached, output, localCurrencies } = previewUsage(turns);
	return {
		input,
		cached,
		output,
		turns,
		apiAud: localCurrencies.at(0)?.api ?? 0,
		incomplete: 0,
		incompleteTokens: 0,
	};
};
const previewProviders = (turns: number): Pick<Costs, "providers" | "providerTotals"> => {
	const localTurns = Math.floor(turns / 4);
	const openai = previewProviderUsage(turns - localTurns);
	const idleUsage = { ...previewProviderUsage(0), weeklySavedPercent: 0, incompleteWeekly: 0 };
	const incomplete = localTurns > 0 ? 1 : 0;
	const ollama = {
		...previewProviderUsage(localTurns),
		incomplete,
		incompleteTokens: incomplete,
		weeklySavedPercent: previewUsage(localTurns).weeklyUsagePercent,
		incompleteWeekly: incomplete,
	};
	const localShare = turns ? (100 * localTurns) / turns : 0;
	return {
		providerTotals: { openai, ollama },
		providers: [
			{
				id: openaiProvider.id,
				name: openaiProvider.name,
				kind: openaiProvider.kind,
				current: true,
				workSharePercent: turns ? 100 - localShare : 0,
				...openai,
			},
			{
				id: busyMacBook.id,
				name: busyMacBook.name,
				kind: busyMacBook.kind,
				workSharePercent: localShare,
				...ollama,
			},
			...[idleMacBook, offlineMacBook].map(({ id, name, kind }) => ({
				id,
				name,
				kind,
				workSharePercent: 0,
				...idleUsage,
			})),
		],
	};
};
const previewDays = (days: Costs["days"], cutoff: number): Costs["days"] =>
	days
		.filter(
			(day) =>
				Date.parse(day.date)
				>= new Date(Math.max(Date.parse(days.at(0)!.date), cutoff)).setUTCHours(0, 0, 0, 0),
		)
		.map((day) => (Date.parse(day.date) < cutoff ? { ...day, input: 0, cached: 0, output: 0 } : day));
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
const epics = [
	{
		id: "EPIC-1",
		title: "Repository experience",
		description: "Improve how people browse and navigate repositories.",
	},
	{ id: "EPIC-2", title: "Dashboard foundations", description: "Build the first set of Homelab dashboard features." },
].map((epic, index) => ({ ...epic, projectId: projects.at(index)!.id }));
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

	constructor() {
		const planner = { name: "Planner", avatarColour: "Sky", avatarSymbol: "Robot" } as const;
		const implementer = { name: "Local implementer", avatarColour: "Mint", avatarSymbol: "Terminal" } as const;
		this.routes.set("/api/projects", () => projects);
		this.routes.set("/api/settings", () => defaultForgeSettings);
		this.routes.set("/api/tickets/agent-metrics", () => ({
			providers: [
				{ providerId: openaiProvider.id, running: 1, reserved: 1 },
				{ providerId: busyMacBook.id, running: 1, reserved: busyMacBook.maxConcurrentAgents },
			],
			agents: [],
		}));
		this.routes.set("/api/model-providers/health", (): ModelProviderHealth[] => [
			{ providerId: openaiProvider.id, status: "usage-limits-reached" },
			{ providerId: busyMacBook.id, status: "healthy" },
			{ providerId: idleMacBook.id, status: "healthy" },
			{ providerId: offlineMacBook.id, status: "unhealthy" },
		]);
		this.routes.set("/api/model-providers", () => [openaiProvider, ...relayProviders]);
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
		this.routes.set("/api/task-agents", () => [
			{
				id: "123e4567-e89b-42d3-a456-426614174090",
				...planner,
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
		const costData: Costs[] = [];
		const boardTickets: Ticket[] = [];
		this.routes.set("/api/tickets/notifications", () =>
			boardTickets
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
		this.routes.set("/api/costs", (url) => {
			const first = costData[0]!;
			const cutoff = costCutoff(url);
			const days = previewDays(first.days, cutoff);
			const turnCount = days.filter((day) => day.input > 0).length;
			const totals = previewUsage(turnCount * costData.length);
			const chats = previewUsage(turnCount);
			const account = previewUsage(totals.turns + chats.turns);
			const turnsPerDay = costData.length + 1;
			const hourly = Date.parse(date) - cutoff <= 86_400_000 && url.searchParams.get("range")?.endsWith("hr");
			const weeklyBudget = first.weeklyBudget;
			return {
				...first,
				tickets: costData.flatMap((cost) =>
					cost.tickets.map((row) => {
						const summary = previewUsage(row.turns ? turnCount : 0);
						return { ...row, ...summary, phases: phaseFixtures(summary) };
					}),
				),
				...previewProviders(account.turns),
				totals: account,
				chats,
				ticketEstimates: totals,
				days: days.map((day) => ({
					...day,
					input: day.input * turnsPerDay,
					cached: day.cached * turnsPerDay,
					output: day.output * turnsPerDay,
				})),
				hours: hourly
					? Array.from({ length: (Date.parse(date) - cutoff) / 3_600_000 + 1 }, (_, index) => {
							const start = new Date(cutoff + index * 3_600_000).toISOString();
							const { input, cached, output } = previewUsage(start === date ? turnsPerDay : 0);
							return { date: start, input, cached, output };
						})
					: undefined,
				phases: [...phaseFixtures(totals), { ...chats, phase: "chat" }],
				quotaAttribution: [
					{
						bucketId: "codex",
						consumption: (2 * totals.turns) / 8,
						allocated: totals.weeklyUsagePercent,
						unallocated: (0.83 * totals.turns) / 8,
					},
				],
				weeklyBudget: weeklyBudget && {
					...weeklyBudget,
					window: { from: new Date(cutoff).toISOString(), to: date },
					buckets: weeklyBudget.buckets.map((bucket) => ({
						...bucket,
						observations: bucket.observations.filter((entry) => Date.parse(entry.observedAt) >= cutoff),
						...(hourly && cutoff > Date.parse(date) - 86_400_000
							? {
									additionalTickets: undefined,
									unavailable: "learning",
									completedTickets: 0,
									coverageHours: (Date.parse(date) - cutoff) / 3_600_000,
									consumption: 0,
									periodStart: undefined,
									periodEnd: undefined,
								}
							: {}),
					})),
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
				{ id: "lint", name: "Lint", needs: [], matrix: {}, state: "succeeded" },
				{ id: "test", name: "Tests", needs: ["lint"], matrix: { node: 22 }, state: "succeeded" },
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
				run.jobs.forEach((job, index) => {
					this.routes.set(`${runRoute}/builds/${index}/logs`, () => ({
						available: true,
						truncated: false,
						lines:
							job.state === "skipped"
								? []
								: [
										{
											stepId: "0",
											phase: "Main",
											text: "Checked out source at " + run.commit.slice(0, 7),
										},
										{
											stepId: "1",
											phase: "Main",
											text:
												job.state === "failed"
													? "FAIL repository navigation\nExpected 3 entries, received 2."
													: `${job.name} completed successfully.`,
										},
									],
					}));
				});
			}
			const agent = {
				id: project.id.replace(/0$/, "5"),
				projectId: project.id,
				workspaceId: project.id.replace(/0$/, "6"),
				title: "Review repository navigation",
				createdAt: date,
				status: "waiting",
				providerId: openaiProvider.id,
				providerName: openaiProvider.name,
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
			this.routes.set(`/api/agents/${agent.id}`, () => ({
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
			}));
			const tickets: Ticket[] = [
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 11 : 13}`,
					projectId: project.id,
					title: "Add keyboard navigation",
					epicId,
					description: "Support keyboard shortcuts.",
					status: "todo",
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
					agentStatus: "working",
					assignee: planner,
					createdAt: date,
				},
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 1 : 4}`,
					projectId: project.id,
					title: "Define the next change",
					epicId,
					description: "Write a small, clear scope before starting work.",
					status: "backlog",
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
					createdAt: date,
				},
				{
					id: `TASK-${project.id === projects.at(0)!.id ? 7 : 8}`,
					projectId: project.id,
					title: "Explore initial requirements",
					description: "Capture requirements for the first release.",
					status: "done",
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
					createdAt: date,
					archivedAt: date,
				})),
			);
			boardTickets.push(...tickets);
			const usage = previewUsage(8);
			const daily = Array.from({ length: 30 }, (_, index) => ({
				date: new Date(Date.parse(date) - (29 - index) * 86_400_000).toISOString().slice(0, 10),
				input: index >= 22 ? 20500 : 0,
				cached: index >= 22 ? 12000 : 0,
				output: index >= 22 ? 2624 : 0,
			}));
			const cost: Costs = {
				...previewProviders(usage.turns),
				ticketEstimates: usage,
				chats: costFixture({ input: 0, cached: 0, output: 0, turns: 0 }),
				quotaAttribution: [{ bucketId: "codex", consumption: 2, allocated: 1.17, unallocated: 0.83 }],
				weeklyBudget: {
					window: { from: new Date(Date.parse(date) - 7 * 86_400_000).toISOString(), to: date },
					defaultBucketId: "codex",
					buckets: [
						{
							bucketId: "codex",
							bucket: "Codex",
							remainingPercent: 40,
							lastObservedAt: date,
							resetsAt: new Date(Date.parse(date) + 86_400_000).toISOString(),
							fresh: true,
							additionalTickets: 8,
							completedTickets: 3,
							coverageHours: 24,
							consumption: 15,
							periodStart: new Date(Date.parse(date) - 86_400_000).toISOString(),
							periodEnd: date,
							observations: Array.from({ length: 289 }, (_, index) => ({
								bucketId: "codex",
								bucket: "Codex",
								minutes: 10080,
								observedAt: new Date(Date.parse(date) - (288 - index) * 300_000).toISOString(),
								usedPercent: 45 + (index * 15) / 288,
								resetsAt: new Date(Date.parse(date) + 86_400_000).toISOString(),
							})),
						},
					],
				},
				since: `${daily.at(0)!.date}T00:00:00.000Z`,
				totals: usage,
				days: daily,
				phases: phaseFixtures(usage),
				tickets: tickets.map(({ id, title, epicId, status, archivedAt }, index) => {
					const summary = index === 1 ? usage : costFixture({ input: 0, cached: 0, output: 0, turns: 0 });
					return {
						id,
						title,
						...(epicId && { epicId }),
						status,
						archivedAt,
						...summary,
						phases: phaseFixtures(summary),
					};
				}),
				limits: {
					plan: "plus",
					windows: [
						{ bucket: "Codex", minutes: 300, usedPercent: 37 },
						{ bucket: "Codex", minutes: 10080, usedPercent: 64 },
					],
				},
			};
			costData.push(cost);
			for (const row of cost.tickets)
				this.routes.set(`/api/tickets/${row.id}/cost`, (url) => {
					const summary = previewUsage(
						row.turns ? previewDays(daily, costCutoff(url)).filter((day) => day.input > 0).length : 0,
					);
					return { since: cost.since, phases: phaseFixtures(summary), ticket: summary };
				});
			for (const ticket of tickets) {
				this.routes.set(`/api/tickets/${ticket.id}/history`, (url) => {
					const history = historyFixture(ticket.id, ticket.status);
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
					ticket.status === "done"
						? {
								status: "ready",
								branch: null,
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
		this.routes.set("/api/epics", () => summaries);
	}

	read(url: URL): unknown {
		return this.routes.get(url.pathname)?.(url);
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
			entries: entries.map((entry) => ({
				...entry,
				...(committed ? { lastCommit: commit } : { lastChangedAt: date }),
			})),
			truncated: false,
		};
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
		const api = new MockApi();
		server.middlewares.use((request, response, next) => {
			const url = new URL(request.url ?? "/", "http://forge.test");
			if (url.pathname !== "/api" && !url.pathname.startsWith("/api/")) return next();
			response.setHeader("Content-Type", "application/json");
			response.setHeader("Cache-Control", "no-store");
			response.setHeader("X-Forge-Mock", "read-only");
			if (request.method !== "GET" && request.method !== "HEAD") {
				response.statusCode = 405;
				response.setHeader("Allow", "GET, HEAD");
				response.end(JSON.stringify({ error: "mock-read-only" }));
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
			const value = api.read(url);
			response.statusCode = value === undefined ? 404 : 200;
			response.end(request.method === "HEAD" ? undefined : JSON.stringify(value ?? { error: "not-found" }));
		});
	},
});

import type { AccountProvider, AccountStatus, AccountsStatus, Project } from "@forge/contracts";
import { createProjectSchema } from "@forge/contracts";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
import { Link, Navigate, useLocation } from "react-router";

import { AgentOptionsRevision } from "./agents/execution-settings.tsx";
import type { IApiClient } from "./api/api-client.ts";
import { subscribeLiveUpdates } from "./api/live-updates.ts";
import { ResourcePoller } from "./api/resource-poller.ts";
import type { IWorkspaceApi } from "./api/workspace-api.ts";
import { CostSkeleton } from "./cost/cost-skeleton.tsx";
import { DropdownSurface } from "./dropdown.tsx";
import {
	NavigationProvider,
	useDialogDismissal,
	useNavigationGuard,
	useModalDraft,
	useModalNavigation,
} from "./navigation/controller.tsx";
import { InterfaceIcon } from "./navigation/interface-icon.tsx";
import {
	costsPath,
	indexProjectRoutes,
	isTicketWorkspace,
	pipelineRunPath,
	projectPath,
	redirectRoute,
	resolveRoute,
	settingsPath,
} from "./navigation/routes.ts";
import type { ProjectRouteIndex, ProjectSection } from "./navigation/types.ts";
import { SectionHeader } from "./section-header.tsx";
import { SectionTab, SectionTabs } from "./section-tabs.tsx";
import { AboutSettingsPanel } from "./settings/about-settings.tsx";
import { DiskUsageSettings } from "./settings/disk-usage.tsx";
import { DockerSettings } from "./settings/docker-settings.tsx";
import { ForgeLogsSettings } from "./settings/forge-logs-settings.tsx";
import { ModelProviders } from "./settings/model-providers.tsx";
import { ForgeSettingsForm } from "./settings/settings-form.tsx";
import { TaskAgents } from "./tasks/task-agents.tsx";
import { Tasks } from "./tasks/tasks.tsx";
import { TicketProvider, TicketHost, useTickets } from "./tasks/ticket-controller.tsx";
import { useTicketPresentation } from "./tasks/ticket-presentation.tsx";
import { useErrorState, useFailureToast, ToastVisibility } from "./toasts/toasts.tsx";
import { ProjectsSkeleton } from "./workspace/project-skeleton.tsx";
import { LoadingWorkbench, Workbench } from "./workspace/workbench.tsx";

const CostDashboard = lazy(() => import("./cost/cost-dashboard.tsx"));

const settingsTabs = [
	["providers", "Model providers"],
	["agents", "Agents"],
	["git", "Git"],
	["ci", "CI providers"],
	["disk", "Disk usage"],
	["docker", "Docker containers"],
	["logs", "Forge logs"],
	["about", "About"],
] as const;

const failureMessages = {
	unavailable: "Check the CLI installation and credential-home permissions on the server.",
	"verification-failed": "Check connectivity and account access, then refresh or retry sign-in.",
	"login-failed": "Request a fresh code and check your provider's device-login settings.",
	"connection-lost":
		"Previous sign-in outcome is unknown. Refresh to verify the account, then explicitly cancel or retry.",
};

const AccountCard = ({
	provider,
	status,
	busy,
	action,
}: {
	provider: AccountProvider;
	status?: AccountStatus;
	busy: boolean;
	action: (action: "login" | "retry" | "cancel") => void;
}) => {
	useFailureToast(
		status?.login.failure
			? failureMessages[status.login.failure]
			: status?.connection === "unavailable"
				? "Account connection unavailable. Repository access is still available."
				: undefined,
	);
	const title = provider === "codex" ? "ChatGPT" : "GitHub";
	return (
		<section className='account-card' aria-label={title}>
			<div className='card-top'>
				<span className='provider-icon' aria-hidden='true'>
					{provider === "codex" ? "✳" : "⑂"}
				</span>
				<div>
					<h3>{title}</h3>
					<p>{provider === "codex" ? "Codex account" : "Repository access"}</p>
				</div>
				<span className={`dot ${status?.account ? "connected" : ""}`} />
			</div>
			{!status ? (
				<p>Checking account…</p>
			) : (
				<>
					<p className='account-name'>{status.account ? status.account.name : "Not signed in"}</p>

					{status.login.state === "pending" && (
						<div className='device-code'>
							<span>Enter this one-time code</span>
							<strong>{status.login.userCode}</strong>
							<a href={status.login.verificationUrl} target='_blank' rel='noopener noreferrer'>
								Open verification page <span aria-hidden='true'>↗</span>
							</a>
							<small>Waiting for account verification…</small>
						</div>
					)}
					{status.login.state === "completed" && <p className='success'>Account verified.</p>}
					{status.login.state === "cancelled" && <p>Sign-in cancelled.</p>}
					<div className='account-actions'>
						{status.login.state === "pending" ? (
							<button type='button' disabled={busy} onClick={() => action("cancel")}>
								Cancel sign-in
							</button>
						) : (
							<button
								type='button'
								disabled={busy}
								onClick={() =>
									action(
										["failed", "uncertain", "cancelled"].includes(status.login.state)
											? "retry"
											: "login",
									)
								}
							>
								{busy
									? "Working…"
									: ["failed", "uncertain", "cancelled"].includes(status.login.state)
										? "Retry sign-in"
										: status.account
											? "Sign in again"
											: "Sign in"}
							</button>
						)}
						{status.login.state === "uncertain" && (
							<button type='button' disabled={busy} onClick={() => action("cancel")}>
								Cancel sign-in
							</button>
						)}
					</div>
				</>
			)}
		</section>
	);
};

export const App = (props: { api: IApiClient; workspaceApi: IWorkspaceApi }) => (
	<NavigationProvider>
		<TicketProvider api={props.workspaceApi}>
			<Application {...props} />
		</TicketProvider>
	</NavigationProvider>
);

const NotificationLink = ({ selected }: { selected: boolean }) => {
	const { notifications, notificationsLoaded, pulse, setPulse } = useTickets();
	return (
		<Link
			id='global-notifications'
			to='/notifications'
			aria-current={selected ? "page" : undefined}
			aria-label={notificationsLoaded ? `Notifications (${notifications.length})` : "Notifications"}
			title='Notifications'
			className={`global-notifications global-icon${notifications.length ? " has-notifications" : ""}${pulse ? ` notifications-pulse${pulse % 2 ? "" : " notifications-pulse-repeat"}` : ""}`}
			onAnimationEnd={() => setPulse(0)}
		>
			<InterfaceIcon name='notifications' />
			{notifications.length > 0 && (
				<span className='notification-badge' aria-hidden='true'>
					{notifications.length}
				</span>
			)}
		</Link>
	);
};

const LegacyBacklogRedirect = ({ projectRoutes }: { projectRoutes: ProjectRouteIndex }) => {
	const location = useLocation();
	const query = new URLSearchParams(location.search);
	const { linked, epics, epicDetail } = useTickets();
	const legacyTicket = query.get("ticket");
	const legacyEpic = query.get("epic");
	const legacyProjectId = legacyTicket
		? linked?.id === legacyTicket
			? (linked.ticket?.projectId ?? null)
			: undefined
		: legacyEpic
			? (epics.find(({ id }) => id === legacyEpic)?.projectId
				?? (epicDetail?.id === legacyEpic ? (epicDetail.epic?.projectId ?? null) : undefined))
			: undefined;
	const slug = legacyProjectId ? (projectRoutes.get(legacyProjectId)?.slug ?? legacyProjectId) : legacyProjectId;
	const redirect = redirectRoute(location.pathname, location.search, location.hash, slug);
	return redirect ? (
		<Navigate to={redirect} state={location.state} replace />
	) : (
		<p role='status'>Opening saved link…</p>
	);
};

const Application = ({ api, workspaceApi }: { api: IApiClient; workspaceApi: IWorkspaceApi }) => {
	const location = useLocation();
	const navigation = useModalNavigation();
	const route = resolveRoute(location.pathname);
	const presentation = useTicketPresentation();
	const docked = new URLSearchParams(location.search).has("ticket") && presentation === "docked";
	const legacyRedirect = redirectRoute(location.pathname, location.search, location.hash);
	const constrained = isTicketWorkspace(route);
	const [viewport, setViewport] = useState({ height: window.visualViewport?.height ?? window.innerHeight, top: 0 });
	useEffect(() => {
		const update = () =>
			setViewport({
				height: window.visualViewport?.height ?? window.innerHeight,
				top: window.visualViewport?.offsetTop ?? 0,
			});
		update();
		window.visualViewport?.addEventListener("resize", update);
		window.visualViewport?.addEventListener("scroll", update);
		window.addEventListener("resize", update);
		return () => {
			window.visualViewport?.removeEventListener("resize", update);
			window.visualViewport?.removeEventListener("scroll", update);
			window.removeEventListener("resize", update);
		};
	}, []);
	const settings = route.page === "settings";
	const global =
		settings
		|| route.page === "notifications"
		|| route.page === "legacy-backlog"
		|| route.page === "active-tasks"
		|| route.page === "costs";
	const [retained, setRetained] = useState<Project>();
	const [projects, setProjects] = useState<Project[]>();
	const [projectSearch, setProjectSearch] = useState("");
	const projectRoutes = useMemo(() => indexProjectRoutes(projects ?? []), [projects]);
	const projectRoute = route.page === "project" ? projectRoutes.get(route.projectKey) : undefined;
	const switcherSection: ProjectSection = route.page === "project" ? route.section : "code";
	const redirect =
		route.page === "project" && projectRoute && route.projectKey !== projectRoute.slug
			? (route.pipelineRunId
					? pipelineRunPath(projectRoute.slug, route.pipelineRunId)
					: projectPath(projectRoute.slug, route.section))
				+ location.search
				+ location.hash
			: legacyRedirect;
	const selected = global ? retained : projectRoute?.project.status === "ready" ? projectRoute.project : undefined;
	const navigationProject =
		projects?.find((project) => project.id === selected?.id && project.status === "ready")
		?? projects?.find((project) => project.status === "ready");
	if (!global && retained !== selected) setRetained(selected);
	const [dirty, setDirty] = useState(false);
	const dirtyChange = useCallback((value: boolean) => setDirty(value), []);
	const [, setNavigationError] = useErrorState();
	useNavigationGuard({
		hard: true,
		blocks: (nextLocation) => {
			const next = resolveRoute(nextLocation.pathname);
			const blocked =
				dirty
				&& next.page !== "settings"
				&& next.page !== "notifications"
				&& next.page !== "legacy-backlog"
				&& next.page !== "active-tasks"
				&& next.page !== "costs"
				&& !(
					selected
					&& next.page === "project"
					&& projectRoutes.get(next.projectKey)?.project.id === selected.id
				);
			if (blocked) setNavigationError("Uncommitted drafts remain. Commit or discard them before leaving.");
			return blocked;
		},
	});
	const [accounts, setAccounts] = useState<AccountsStatus>();
	const [projectError, setProjectError] = useErrorState();
	const [, setAccountError] = useErrorState();
	const [name, setName] = useState("");
	const [source, setSource] = useState("");
	const [, setCreateError] = useErrorState();
	const [projectBusy, setProjectBusy] = useState(false);
	const creatingRepo = route.page === "projects" && navigation.modal?.owner === "create-repo";
	const repoDismissal = useDialogDismissal(projectBusy);
	const releaseRepo = useModalDraft(creatingRepo && !!(name || source), creatingRepo && projectBusy, () => {
		setName("");
		setSource("");
	});
	const [accountBusy, setAccountBusy] = useState(false);
	const [agentOptionsRevision, setAgentOptionsRevision] = useState(0);
	const defaultsSaved = () => setAgentOptionsRevision((revision) => revision + 1);
	const settingsView = new URLSearchParams(location.search).get("view");
	const settingsTab = settingsTabs.find(([id]) => id === settingsView)?.[0] ?? "providers";
	const projectPoller = useRef<ResourcePoller<Project[]> | undefined>(undefined);
	const createDialog = useRef<HTMLDialogElement>(null);
	const projectName = useRef<HTMLInputElement>(null);
	const accountPoller = useRef<ResourcePoller<AccountsStatus> | undefined>(undefined);
	useEffect(() => {
		if (creatingRepo) {
			createDialog.current?.showModal();
			projectName.current?.focus();
		} else createDialog.current?.close();
	}, [creatingRepo]);
	useEffect(() => {
		let accountLoginPending = false;
		const project = new ResourcePoller(
			(signal) => api.projects(signal),
			(value) => {
				setProjects(value);
				setProjectError("");
			},
			setProjectError,
			{ interval: false, retryInterval: 4000 },
		);
		const account = new ResourcePoller(
			(signal) => api.accounts(signal),
			(value) => {
				accountLoginPending = value.codex.login.state === "pending" || value.github.login.state === "pending";
				setAccounts(value);
				setAccountError("");
			},
			setAccountError,
			{ interval: () => (document.hidden ? false : accountLoginPending ? 3000 : 60_000) },
		);
		projectPoller.current = project;
		accountPoller.current = account;
		const unsubscribe = subscribeLiveUpdates("projects", () => project.refresh());
		const refreshAccount = () => {
			if (!document.hidden) account.refresh();
		};
		document.addEventListener("visibilitychange", refreshAccount);
		project.refresh();
		account.refresh();
		return () => {
			document.removeEventListener("visibilitychange", refreshAccount);
			unsubscribe();
			project.stop();
			account.stop();
		};
	}, [api, setProjectError, setAccountError]);
	const openCreateDialog = () => {
		setName("");
		setSource("");
		setCreateError("");
		navigation.open("create-repo");
	};
	const create = async (event: FormEvent) => {
		event.preventDefault();
		if (projectBusy) return;
		const input = createProjectSchema.safeParse({ name, ...(source.trim() ? { source: source.trim() } : {}) });
		if (!input.success) {
			setCreateError("Enter a repository name (up to 120 characters) and a credential-free HTTPS import URL.");
			return;
		}
		let created = false;
		setCreateError("");
		setProjectBusy(true);
		await projectPoller.current?.mutate(async (signal) => {
			try {
				const project = await api.create(input.data, signal);
				created = !signal.aborted;
				return api.projects(signal).catch(() => [...(projects ?? []), project]);
			} catch (error) {
				if (!signal.aborted)
					setCreateError(error instanceof Error ? error.message : "Repository operation failed. Try again.");
				return api.projects(signal);
			}
		});
		setProjectBusy(false);
		if (created) {
			releaseRepo();
			setName("");
			setSource("");
			navigation.dismiss();
		}
	};
	const retry = async (id: string) => {
		setProjectBusy(true);
		await projectPoller.current?.mutate(async (signal) => {
			const project = await api.retry(id, signal);
			return (projects ?? []).map((item) => (item.id === id ? project : item));
		});
		setProjectBusy(false);
	};
	const accountAction = async (provider: AccountProvider, action: "login" | "retry" | "cancel") => {
		setAccountBusy(true);
		await accountPoller.current?.mutate(async (signal) => {
			const status = await api.account(provider, action, signal);
			const current = accounts ?? (await api.accounts(signal));
			return { ...current, [provider]: status };
		});
		setAccountBusy(false);
	};
	return (
		<div className={`shell${constrained ? " shell-constrained" : ""}`}>
			<style>{`.shell { --forge-viewport-height: ${viewport.height}px; --forge-viewport-top: ${viewport.top}px; } .shell-constrained { height: ${viewport.height}px; top: ${viewport.top}px; }`}</style>
			{redirect && <Navigate to={redirect} state={location.state} replace />}
			<header>
				<Link className='brand' to='/' aria-label='Forge home'>
					<img src='/assets/anvil.svg' alt='' width={32} height={32} />
					<span className='brand-name'>forge</span>
				</Link>
				<nav className='global-nav' aria-label='Forge'>
					<div
						className={`project-navigation${route.page === "projects" || route.page === "project" || (route.page === "active-tasks" && !navigationProject) ? " active" : ""}`}
					>
						<Link
							to={
								navigationProject
									? projectPath(
											projectRoutes.get(navigationProject.id)?.slug ?? navigationProject.id,
											"code",
										)
									: "/"
							}
							aria-current={
								route.page === "project" || (route.page === "active-tasks" && !navigationProject)
									? "page"
									: undefined
							}
						>
							<InterfaceIcon name='repos' />
							<span className='project-navigation-name'>{navigationProject?.name ?? "Projects"}</span>
						</Link>
						<DropdownSurface
							label='Switch project'
							className='project-switcher'
							trigger={null}
							onOpen={() => setProjectSearch("")}
						>
							{(close, open) => (
								<div
									className='project-switcher-content'
									onKeyDown={(event) => {
										if (event.key !== "Escape") event.stopPropagation();
									}}
								>
									<strong>Switch project</strong>
									{open && (
										<input
											autoFocus
											type='search'
											aria-label='Search projects'
											placeholder='Search projects'
											value={projectSearch}
											onChange={(event) => setProjectSearch(event.target.value)}
										/>
									)}
									<div className='project-switcher-list'>
										{projects
											?.filter(
												(project) =>
													project.status === "ready"
													&& project.name
														.toLowerCase()
														.includes(projectSearch.trim().toLowerCase()),
											)
											.map((project) => (
												<Link
													key={project.id}
													to={projectPath(
														projectRoutes.get(project.id)?.slug ?? project.id,
														switcherSection,
													)}
													aria-current={
														project.id === navigationProject?.id ? "page" : undefined
													}
													onClick={() => close()}
												>
													<InterfaceIcon name='repos' />
													{project.name}
													{project.id === navigationProject?.id && (
														<span aria-hidden='true'>✓</span>
													)}
												</Link>
											))}
									</div>
									<Link className='project-switcher-all' to='/projects' onClick={() => close()}>
										View all projects
									</Link>
								</div>
							)}
						</DropdownSurface>
					</div>
					<NotificationLink selected={route.page === "notifications"} />
					<Link
						to={costsPath}
						aria-current={route.page === "costs" ? "page" : undefined}
						aria-label='Costs'
						title='Costs'
						className='global-icon'
					>
						<InterfaceIcon name='costs' />
					</Link>
					<Link
						to={settingsPath}
						aria-current={settings ? "page" : undefined}
						aria-label='Settings'
						title='Settings'
						className='global-icon'
					>
						<InterfaceIcon name='settings' />
					</Link>
				</nav>
			</header>
			<main className={docked ? "ticket-docked-layout" : undefined}>
				{route.page === "legacy-backlog"
					&& !redirect
					&& (projects || projectError ? (
						<LegacyBacklogRedirect projectRoutes={projectRoutes} />
					) : (
						<p role='status'>Opening saved link…</p>
					))}
				{route.page === "notifications" && (
					<div className='tasks-view'>
						<AgentOptionsRevision.Provider value={agentOptionsRevision}>
							<Tasks api={workspaceApi} view='notifications' />
						</AgentOptionsRevision.Provider>
					</div>
				)}
				{route.page === "active-tasks" && (
					<div className='tasks-view active-tasks-view'>
						<SectionTabs aria-label='Home sections'>
							<SectionTab
								id='home-tab-overview'
								to='/'
								panel='home-panel'
								selected={route.section === "overview"}
							>
								Overview
							</SectionTab>
							<SectionTab
								id='home-tab-board'
								to='/board'
								panel='home-panel'
								selected={route.section === "board"}
							>
								Board
							</SectionTab>
						</SectionTabs>
						<div id='home-panel' role='tabpanel' aria-labelledby={`home-tab-${route.section}`}>
							<AgentOptionsRevision.Provider value={agentOptionsRevision}>
								{route.section === "board" ? (
									<Tasks api={workspaceApi} view='board' projects={projects ?? []} />
								) : (
									<Tasks api={workspaceApi} view='active' />
								)}
							</AgentOptionsRevision.Provider>
						</div>
					</div>
				)}
				{settings && (
					<section className='tasks settings-view' aria-label='Settings'>
						<SectionTabs aria-label='Settings sections'>
							{settingsTabs.map(([id, name]) => (
								<SectionTab
									key={id}
									id={`settings-${id}`}
									panel='settings-panel'
									selected={settingsTab === id}
									to={id === "providers" ? settingsPath : `${settingsPath}?view=${id}`}
								>
									{name}
								</SectionTab>
							))}
						</SectionTabs>
						<div id='settings-panel' role='tabpanel' aria-labelledby={`settings-${settingsTab}`}>
							{settingsTab === "providers" && (
								<ModelProviders
									api={workspaceApi}
									changed={defaultsSaved}
									connectOpenAI={() => {
										if (!accounts?.codex.account && accounts?.codex.login.state !== "pending")
											void accountAction(
												"codex",
												["failed", "uncertain", "cancelled"].includes(
													accounts?.codex.login.state ?? "",
												)
													? "retry"
													: "login",
											);
									}}
									account={
										<AccountCard
											provider='codex'
											status={accounts?.codex}
											busy={accountBusy}
											action={(action) => void accountAction("codex", action)}
										/>
									}
								/>
							)}
							{settingsTab === "agents" && <TaskAgents api={workspaceApi} />}
							{settingsTab === "git" && (
								<div className='forge-settings forge-settings-wide'>
									<SectionHeader
										title='Git'
										actions={
											<button
												className='quiet'
												disabled={accountBusy}
												onClick={() => accountPoller.current?.refresh()}
											>
												Refresh accounts
											</button>
										}
									/>
									<AccountCard
										provider='github'
										status={accounts?.github}
										busy={accountBusy}
										action={(action) => void accountAction("github", action)}
									/>
								</div>
							)}
							{settingsTab === "disk" && (
								<div className='forge-settings'>
									<DiskUsageSettings api={workspaceApi} />
								</div>
							)}
							{settingsTab === "docker" && <DockerSettings api={workspaceApi} />}
							{settingsTab === "logs" && <ForgeLogsSettings />}
							{settingsTab === "about" && <AboutSettingsPanel api={workspaceApi} />}
							<ForgeSettingsForm
								api={workspaceApi}
								defaultsSaved={defaultsSaved}
								githubAccount={accounts?.github.account?.name}
								section={
									settingsTab === "git" || settingsTab === "ci" || settingsTab === "agents"
										? settingsTab
										: undefined
								}
							/>
						</div>
					</section>
				)}
				{route.page === "costs" && (
					<section className='tasks costs-view' aria-label='Costs'>
						<Suspense
							fallback={
								<div className='cost-dashboard' aria-busy='true'>
									<SectionHeader title='Costs' banded />
									<CostSkeleton />
								</div>
							}
						>
							<CostDashboard
								api={workspaceApi}
								settings={
									<ForgeSettingsForm
										api={workspaceApi}
										defaultsSaved={defaultsSaved}
										section='costs'
									/>
								}
							/>
						</Suspense>
					</section>
				)}
				{route.page === "not-found" && !redirect && (
					<section>
						<h1>Page not found</h1>
						<Link to='/projects'>View projects</Link>
					</section>
				)}
				{route.page === "project"
					&& !selected
					&& (!projects && !projectError ? (
						<LoadingWorkbench section={route.section} projectKey={route.projectKey} />
					) : (
						<section>
							<h1>Project unavailable</h1>
							<Link to='/projects'>View projects</Link>
						</section>
					))}
				{selected && (
					<div className='project-view' hidden={global}>
						<AgentOptionsRevision.Provider value={agentOptionsRevision}>
							<ToastVisibility value={!global}>
								<Workbench
									key={selected.id}
									project={selected}
									projectSlug={projectRoutes.get(selected.id)?.slug ?? selected.id}
									api={workspaceApi}
									dirtyChange={dirtyChange}
								/>
							</ToastVisibility>
						</AgentOptionsRevision.Provider>
					</div>
				)}
				{route.page === "projects" && (
					<section aria-labelledby='projects-heading' className='projects-section'>
						<SectionHeader
							id='projects-heading'
							title={
								<>
									Projects <span className='count'>{projects?.length ?? "—"}</span>
								</>
							}
							actions={
								<button className='primary' type='button' onClick={openCreateDialog}>
									Create project
								</button>
							}
						/>

						{!projects ? (
							projectError ? (
								<div className='empty'>Projects unavailable.</div>
							) : (
								<ProjectsSkeleton />
							)
						) : projects.length === 0 ? (
							<div className='empty'>
								<span aria-hidden='true'>＋</span>
								<h3>No projects yet</h3>
								<p>Create a project to host its repository and tickets.</p>
							</div>
						) : (
							<div className='project-list'>
								{projects.map((project) => {
									const card = (
										<article className='project' key={project.id}>
											<div className='repo-icon' aria-hidden='true'>
												⑂
											</div>
											<div className='project-info'>
												<h3>{project.name}</h3>
												<p>
													Created{" "}
													{new Date(project.createdAt).toLocaleDateString(undefined, {
														month: "short",
														day: "numeric",
														year: "numeric",
													})}
												</p>
											</div>
											<span className={`status ${project.status}`}>
												{project.status === "ready"
													? "Ready"
													: project.status === "creating"
														? "Creating"
														: "Failed"}
											</span>
											{project.status === "failed" && (
												<button
													disabled={projectBusy}
													aria-label={`Retry ${project.name}`}
													onClick={() => void retry(project.id)}
												>
													Retry
												</button>
											)}
										</article>
									);
									return project.status === "ready" ? (
										<Link
											key={project.id}
											className='project-link'
											to={projectPath(projectRoutes.get(project.id)?.slug ?? project.id, "code")}
											aria-label={`Open ${project.name}`}
										>
											{card}
										</Link>
									) : (
										card
									);
								})}
							</div>
						)}
						<dialog
							ref={createDialog}
							className='ticket-dialog'
							aria-labelledby='create-heading'
							{...repoDismissal}
						>
							<div className='ticket-dialog-heading'>
								<h2 id='create-heading'>New project</h2>
							</div>
							<form onSubmit={(event) => void create(event)}>
								<label>
									Project name
									<input
										ref={projectName}
										value={name}
										onChange={(event) => setName(event.target.value)}
										required
										maxLength={120}
										placeholder='e.g. homelab-dashboard'
										disabled={projectBusy}
									/>
								</label>
								<label>
									<strong>
										Import repository <span>(optional)</span>
									</strong>
									<input
										type='url'
										value={source}
										onChange={(event) => setSource(event.target.value)}
										maxLength={2048}
										placeholder='https://github.com/owner/repo.git'
										aria-describedby='project-source-help'
										disabled={projectBusy}
									/>
								</label>
								<small id='project-source-help'>
									Public HTTPS repositories from operator-approved hosts. Leave blank for an empty
									repository.
								</small>

								<div className='ticket-dialog-actions'>
									<button type='button' disabled={projectBusy} onClick={navigation.dismiss}>
										Cancel
									</button>
									<button className='primary' disabled={projectBusy} type='submit'>
										{projectBusy ? "Creating project…" : "Create project"}
									</button>
								</div>
							</form>
						</dialog>
					</section>
				)}
				<AgentOptionsRevision.Provider value={agentOptionsRevision}>
					{!redirect && (route.page !== "project" || projects || projectError) && (
						<TicketHost projectRoutes={projectRoutes} />
					)}
				</AgentOptionsRevision.Provider>
			</main>
		</div>
	);
};

import { workspaceSchema, workspacesSchema, type Project, type Workspace } from "@forge/contracts";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { useLocation } from "react-router";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { InterfaceIcon } from "../navigation/interface-icon.tsx";
import { projectPath, resolveRoute } from "../navigation/routes.ts";
import type { ProjectSection } from "../navigation/types.ts";
import { Pipelines } from "../pipelines/pipelines.tsx";
import { SectionTabs, SectionTab } from "../section-tabs.tsx";
import { Tasks } from "../tasks/tasks.tsx";
import { ToastVisibility, useErrorState } from "../toasts/toasts.tsx";
import { ToolbarButton } from "../toolbar-button.tsx";
import { ProjectChats } from "./project-chats.tsx";
import { ProjectTabSkeleton } from "./project-skeleton.tsx";
import { RepositoryBrowser } from "./repository-browser.tsx";
import { WorkspaceTerminal } from "./terminal.tsx";

const projectTabs = {
	code: "Code",
	chats: "Chats",
	board: "Board",
	backlog: "Backlog",
	pipelines: "Pipelines",
	terminals: "Terminals",
} satisfies Record<ProjectSection, string>;

const ProjectTabs = ({
	tab,
	projectSlug,
	url,
	loading,
}: {
	tab: string;
	projectSlug: string;
	url: string;
	loading?: boolean;
}) => (
	<SectionTabs aria-label='Project sections' inert={loading}>
		{(Object.keys(projectTabs) as ProjectSection[]).map((section) => {
			const name = projectTabs[section];
			return (
				<SectionTab
					key={name}
					id={`tab-${name}`}
					selected={tab === name}
					onClick={(event: MouseEvent<HTMLAnchorElement>) => {
						if (event.currentTarget.getAttribute("href") === url) event.preventDefault();
					}}
					panel={`panel-${name}`}
					icon={<InterfaceIcon name={section === "chats" ? "agents" : section} />}
					to={
						(section === "board" || section === "backlog") && tab === name
							? url
							: projectPath(projectSlug, section)
					}
				>
					{name}
				</SectionTab>
			);
		})}
	</SectionTabs>
);

export const LoadingWorkbench = ({ section, projectKey }: { section: ProjectSection; projectKey: string }) => {
	const location = useLocation();
	const tab = projectTabs[section];
	return (
		<div className='project-view'>
			<section className='workbench' aria-label='Project'>
				<ProjectTabs tab={tab} projectSlug={projectKey} url={location.pathname + location.search} loading />
				<section id={`panel-${tab}`} role='tabpanel' aria-label={tab}>
					<ProjectTabSkeleton
						section={section}
						label={`Loading ${tab}`}
						search={new URLSearchParams(location.search)}
					/>
				</section>
			</section>
		</div>
	);
};

const ProjectTerminal = ({ projectId, api }: { projectId: string; api: IWorkspaceApi }) => {
	const [workspace, setWorkspace] = useState<Workspace>();
	const [error, setError] = useErrorState();
	const [busy, setBusy] = useState(false);
	const preparing = useRef<Promise<Workspace> | undefined>(undefined);
	const createWorkspace = useCallback(
		() => api.read(`projects/${projectId}/workspaces`, workspaceSchema, "POST", { name: "Repository files" }),
		[api, projectId],
	);
	const prepare = useCallback(async () => {
		const values = await api.read(`projects/${projectId}/workspaces`, workspacesSchema);
		return (
			values.findLast((value) => value.name === "Repository files" && value.status !== "archived")
			?? values.find((value) => value.status !== "archived")
			?? createWorkspace()
		);
	}, [api, projectId, createWorkspace]);
	const markWorkspaceUnavailable = useCallback(() => {
		setWorkspace((current) => current && { ...current, status: "failed" });
	}, []);
	useEffect(() => {
		let cancelled = false;
		preparing.current ??= prepare();
		void preparing.current
			.then((value) => {
				if (!cancelled) setWorkspace(value);
			})
			.catch(() => {
				if (!cancelled) setError("Terminal files unavailable.");
			});
		return () => {
			cancelled = true;
		};
	}, [prepare, setError]);
	if (workspace?.status === "ready")
		return (
			<WorkspaceTerminal
				key={workspace.id}
				id={workspace.id}
				api={api}
				onWorkspaceUnavailable={markWorkspaceUnavailable}
			/>
		);
	const runPreparation = (operation: () => Promise<Workspace>) => {
		setBusy(true);
		void operation()
			.then((value) => {
				setWorkspace(value);
				setError("");
			})
			.catch(() => setError("Terminal files unavailable."))
			.finally(() => setBusy(false));
	};
	return (
		<section>
			{workspace?.status === "failed" || error ? (
				<>
					<p role='status'>
						{busy ? "Preparing terminal files…" : "Terminal files unavailable. Start fresh or retry."}
					</p>
					<ToolbarButton
						disabled={busy}
						onClick={() =>
							runPreparation(
								workspace?.status === "failed"
									? () => api.read(`workspaces/${workspace.id}/retry`, workspaceSchema, "POST", {})
									: prepare,
							)
						}
					>
						Retry opening files
					</ToolbarButton>
					<ToolbarButton disabled={busy} onClick={() => runPreparation(createWorkspace)}>
						New terminal
					</ToolbarButton>
				</>
			) : (
				<p role='status'>Preparing terminal files…</p>
			)}
		</section>
	);
};

export const Workbench = ({
	project,
	projectSlug,
	api,
	dirtyChange: reportDirty,
}: {
	project: Project;
	projectSlug: string;
	api: IWorkspaceApi;
	dirtyChange: (dirty: boolean) => void;
}) => {
	const location = useLocation();
	const route = resolveRoute(location.pathname);
	const projectActive = route.page === "project" && route.projectKey === projectSlug;
	const [navigation, setNavigation] = useState<{
		section: string;
		locations: Record<string, string>;
		opened: string[];
	}>({ section: "code", locations: {}, opened: [] });
	const section = projectActive ? route.section : navigation.section;
	const url = location.pathname + location.search;
	if (projectActive && navigation.locations[section] !== url) {
		setNavigation({
			section,
			locations: { ...navigation.locations, [section]: url },
			opened: navigation.opened.includes(section) ? navigation.opened : [...navigation.opened, section],
		});
	}
	const tab = section.charAt(0).toUpperCase() + section.slice(1);
	const codePath = projectPath(projectSlug, "code");
	const chatPath = projectPath(projectSlug, "chats");
	const [dirtyBranches, setDirtyBranches] = useState<Record<string, boolean>>({});
	const dirty = Object.values(dirtyBranches).some(Boolean);
	useEffect(() => {
		reportDirty(dirty);
	}, [dirty, reportDirty]);
	const dirtyChange = useCallback((branch: string, value: boolean) => {
		setDirtyBranches((current) => (current[branch] === value ? current : { ...current, [branch]: value }));
	}, []);
	useEffect(() => {
		const guard = (event: BeforeUnloadEvent) => {
			if (dirty) event.preventDefault();
		};
		window.addEventListener("beforeunload", guard);
		return () => window.removeEventListener("beforeunload", guard);
	}, [dirty]);
	return (
		<section className='workbench' aria-label='Project'>
			<ProjectTabs tab={tab} projectSlug={projectSlug} url={url} />
			<section id='panel-Code' role='tabpanel' aria-labelledby='tab-Code' hidden={tab !== "Code"}>
				<div>
					<ToastVisibility value={tab === "Code" && projectActive}>
						<RepositoryBrowser
							projectId={project.id}
							codePath={codePath}
							repositoryName={project.name}
							upstreamSyncAvailable={project.upstreamSyncAvailable === true}
							api={api}
							dirtyChange={dirtyChange}
						/>
					</ToastVisibility>
				</div>
			</section>
			<section id='panel-Terminals' role='tabpanel' aria-labelledby='tab-Terminals' hidden={tab !== "Terminals"}>
				{navigation.opened.includes("terminals") && <ProjectTerminal projectId={project.id} api={api} />}
			</section>
			<section id='panel-Chats' role='tabpanel' aria-labelledby='tab-Chats' hidden={tab !== "Chats"}>
				{navigation.opened.includes("chats") && (
					<ProjectChats
						project={project}
						api={api}
						path={chatPath}
						visible={tab === "Chats" && projectActive}
					/>
				)}
			</section>
			<section id='panel-Pipelines' role='tabpanel' aria-labelledby='tab-Pipelines' hidden={tab !== "Pipelines"}>
				{tab === "Pipelines" && projectActive && (
					<Pipelines projectId={project.id} projectSlug={projectSlug} runId={route.pipelineRunId} api={api} />
				)}
			</section>
			<section id='panel-Board' role='tabpanel' aria-labelledby='tab-Board' hidden={tab !== "Board"}>
				{tab === "Board" && projectActive && <Tasks api={api} project={project} view='board' />}
			</section>
			<section id='panel-Backlog' role='tabpanel' aria-labelledby='tab-Backlog' hidden={tab !== "Backlog"}>
				{tab === "Backlog" && projectActive && <Tasks api={api} project={project} view='backlog' />}
			</section>
		</section>
	);
};

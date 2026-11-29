import { workspaceSchema, workspacesSchema, type Project, type Workspace } from "@forge/contracts";
import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import { Link, useLocation } from "react-router";

import type { IWorkspaceApi } from "../api/workspace-api.ts";
import { InterfaceIcon } from "../navigation/interface-icon.tsx";
import { projectPath, resolveRoute } from "../navigation/routes.ts";
import { Pipelines } from "../pipelines/pipelines.tsx";
import { SectionTabs, SectionTab } from "../section-tabs.tsx";
import { Tasks } from "../tasks/tasks.tsx";
import { useErrorState } from "../toasts/toasts.tsx";
import { RepositoryBrowser } from "./repository-browser.tsx";
import { WorkspaceTerminal } from "./terminal.tsx";

const ProjectTerminal = ({ projectId, api }: { projectId: string; api: IWorkspaceApi }) => {
	const [workspace, setWorkspace] = useState<Workspace>();
	const [error, setError] = useErrorState();
	const [busy, setBusy] = useState(false);
	const preparing = useRef<Promise<Workspace> | undefined>(undefined);
	const prepare = useCallback(async () => {
		const values = await api.read(`projects/${projectId}/workspaces`, workspacesSchema);
		return (
			values.find((value) => value.name === "Repository files" && value.status !== "archived")
			?? values.find((value) => value.status !== "archived")
			?? api.read(`projects/${projectId}/workspaces`, workspaceSchema, "POST", { name: "Repository files" })
		);
	}, [api, projectId]);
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
	if (workspace?.status === "ready") return <WorkspaceTerminal id={workspace.id} api={api} />;
	return (
		<section>
			{workspace?.status === "failed" || error ? (
				<button
					disabled={busy}
					onClick={() => {
						setBusy(true);
						setError("");
						void (
							workspace?.status === "failed"
								? api.read(`workspaces/${workspace.id}/retry`, workspaceSchema, "POST", {})
								: prepare()
						)
							.then(setWorkspace)
							.catch(() => setError("Terminal files unavailable."))
							.finally(() => setBusy(false));
					}}
				>
					Retry opening files
				</button>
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
	const codeSearch = new URLSearchParams(navigation.locations["code"]?.split("?").at(1));
	const filesSearch = new URLSearchParams();
	for (const key of ["branch", "path"]) {
		const value = codeSearch.get(key);
		if (value) filesSearch.set(key, value);
	}
	const codeFiles = filesSearch.size ? `${codePath}?${filesSearch}` : codePath;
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
			<SectionTabs className='project-tabs' aria-label='Project sections'>
				{(
					[
						["Code", "code"],
						["Pipelines", "pipelines"],
						["Board", "board"],
						["Backlog", "backlog"],
					] as const
				).map(([name, section]) => (
					<SectionTab
						key={name}
						id={`tab-${name}`}
						selected={tab === name || (name === "Code" && tab === "Terminals")}
						onClick={(event: MouseEvent<HTMLAnchorElement>) => {
							if (event.currentTarget.getAttribute("href") === location.pathname + location.search)
								event.preventDefault();
						}}
						panel={`panel-${name}`}
						icon={<InterfaceIcon name={section} />}
						to={
							name === "Code"
								? codeFiles
								: (section === "board" || section === "backlog") && tab === name
									? url
									: projectPath(projectSlug, section)
						}
					>
						{name}
					</SectionTab>
				))}
			</SectionTabs>
			<section
				id='panel-Code'
				role='tabpanel'
				aria-labelledby='tab-Code'
				hidden={tab !== "Code" && tab !== "Terminals"}
			>
				{(tab === "Code" || tab === "Terminals") && projectActive && (
					<Link to={tab === "Code" ? projectPath(projectSlug, "terminals") : codeFiles}>
						{tab === "Code" ? "Terminals" : "Repository files"}
					</Link>
				)}
				<div hidden={tab !== "Terminals"}>
					{navigation.opened.includes("terminals") && <ProjectTerminal projectId={project.id} api={api} />}
				</div>
				<div hidden={tab === "Terminals"}>
					<RepositoryBrowser
						projectId={project.id}
						codePath={codePath}
						repositoryName={project.name}
						upstreamSyncAvailable={project.upstreamSyncAvailable === true}
						api={api}
						dirtyChange={dirtyChange}
					/>
				</div>
			</section>
			<section id='panel-Pipelines' role='tabpanel' aria-labelledby='tab-Pipelines' hidden={tab !== "Pipelines"}>
				{tab === "Pipelines" && <Pipelines key={project.id} projectId={project.id} api={api} />}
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

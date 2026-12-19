import { projectIdSchema, type Project } from "@forge/contracts";
import { matchPath } from "react-router";

import type { ForgeRoute, ProjectRouteIndex, ProjectSection } from "./types.ts";

export const indexProjectRoutes = (projects: readonly Project[]): ProjectRouteIndex => {
	const routes = new Map<string, { project: Project; slug: string }>();
	for (const project of projects.toSorted(
		(a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
	)) {
		const base =
			project.name
				.normalize("NFKD")
				.replace(/\p{Mark}/gu, "")
				.toLowerCase()
				.replace(/[^a-z0-9_]+/gu, "-")
				.replace(/^-|-$/gu, "") || "repository";
		const slug = routes.has(base) || projectIdSchema.safeParse(base).success ? `${base}~${project.id}` : base;
		const entry = { project, slug };
		routes.set(slug, entry);
		routes.set(project.id, entry);
	}
	return routes;
};

export const resolveRoute = (pathname: string): ForgeRoute => {
	if (matchPath("/", pathname)) return { page: "active-tasks", section: "overview" };
	if (matchPath("/board", pathname)) return { page: "active-tasks", section: "board" };
	if (matchPath("/backlog", pathname) || matchPath("/tasks", pathname)) return { page: "legacy-backlog" };
	if (matchPath("/notifications", pathname)) return { page: "notifications" };
	if (matchPath("/projects", pathname)) return { page: "projects" };
	if (matchPath("/settings", pathname)) return { page: "settings" };
	if (matchPath("/costs", pathname)) return { page: "costs" };
	const pipeline = matchPath("/projects/:projectKey/pipelines/runs/:runId", pathname)?.params;
	if (pipeline?.projectKey && pipeline.runId && projectIdSchema.safeParse(pipeline.runId).success) {
		return {
			page: "project",
			projectKey: pipeline.projectKey,
			section: "pipelines",
			pipelineRunId: pipeline.runId,
		};
	}
	const match = matchPath("/projects/:projectKey/:section", pathname);
	const { projectKey, section } = match?.params ?? {};
	if (
		projectKey
		&& (section === "code"
			|| section === "pipelines"
			|| section === "board"
			|| section === "backlog"
			|| section === "chats"
			|| section === "terminals")
	)
		return { page: "project", projectKey, section };
	return { page: "not-found" };
};

export const projectPath = (projectKey: string, section: ProjectSection): string =>
	`/projects/${projectKey}/${section}`;

export const pipelineRunPath = (projectKey: string, runId: string): string =>
	`${projectPath(projectKey, "pipelines")}/runs/${runId}`;

export const settingsPath = "/settings";
export const costsPath = "/costs";

export const isTicketWorkspace = (route: ForgeRoute) =>
	route.page === "notifications"
	|| route.page === "active-tasks"
	|| (route.page === "project" && (route.section === "board" || route.section === "backlog"));

export const redirectRoute = (
	pathname: string,
	search: string,
	hash: string,
	legacyProjectSlug?: string | null,
): string | undefined => {
	const query = new URLSearchParams(search);
	let path: string;
	if (matchPath("/repos", pathname)) path = "/projects";
	else if (matchPath("/", pathname)) return undefined;
	else if (matchPath("/agents", pathname)) path = settingsPath;
	else if (matchPath("/config", pathname)) {
		path = settingsPath;
		if (!query.has("provider")) query.set("view", "git");
	} else if (resolveRoute(pathname).page === "legacy-backlog") {
		const view = query.get("view");
		query.delete("view");
		if (view === "agents") {
			path = settingsPath;
			query.set("view", "agents");
		} else if (view === "notifications") path = "/notifications";
		else if (query.has("ticket") || query.has("epic")) {
			if (legacyProjectSlug === undefined) return;
			path = legacyProjectSlug
				? projectPath(legacyProjectSlug, "backlog")
				: query.has("ticket")
					? "/"
					: "/notifications";
		} else path = "/";
	} else if (resolveRoute(pathname).page === "settings" && query.get("view") === "costs") {
		path = settingsPath;
	} else {
		const legacy = matchPath("/repos/:projectKey/:section", pathname);
		const project = matchPath("/projects/:projectKey", pathname);
		if (legacy) return `/projects/${legacy.params.projectKey}/${legacy.params.section}${search}${hash}`;
		if (project?.params.projectKey) return projectPath(project.params.projectKey, "code") + search + hash;
		return undefined;
	}
	if (path === settingsPath && query.get("view") === "costs") {
		query.delete("view");
		path = costsPath;
	}
	return path + (query.size ? `?${query}` : "") + hash;
};

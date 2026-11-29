import { matchPath } from "react-router";

import type { ForgeRoute } from "./types.ts";

export const resolveRoute = (pathname: string): ForgeRoute => {
	if (matchPath("/backlog", pathname) || matchPath("/tasks", pathname)) return { page: "legacy-backlog" };
	if (matchPath("/notifications", pathname)) return { page: "notifications" };
	if (matchPath("/projects", pathname)) return { page: "projects" };
	if (matchPath("/config", pathname)) return { page: "config" };
	if (matchPath("/agents", pathname)) return { page: "agents" };
	const match = matchPath("/projects/:projectId/:section", pathname);
	const { projectId, section } = match?.params ?? {};
	if (
		projectId
		&& (section === "code"
			|| section === "pipelines"
			|| section === "board"
			|| section === "backlog"
			|| section === "terminals")
	)
		return { page: "project", projectId, section };
	return { page: "not-found" };
};

export const projectBacklogPath = (projectId: string) => `/projects/${projectId}/backlog`;

export const isTicketWorkspace = (route: ForgeRoute) =>
	route.page === "notifications"
	|| (route.page === "project" && (route.section === "board" || route.section === "backlog"));

export const redirectRoute = (
	pathname: string,
	search: string,
	hash: string,
	legacyProjectId?: string | null,
): string | undefined => {
	const query = new URLSearchParams(search);
	let path: string;
	if (matchPath("/", pathname) || matchPath("/repos", pathname)) path = "/projects";
	else if (matchPath("/config", pathname) && query.has("provider") && !query.has("ticket")) path = "/agents";
	else if (matchPath("/costs", pathname)) {
		path = "/agents";
		query.set("view", "costs");
	} else if (resolveRoute(pathname).page === "legacy-backlog") {
		const view = query.get("view");
		query.delete("view");
		if (view === "agents") {
			path = "/agents";
			query.set("view", "agents");
		} else if (view === "notifications") path = "/notifications";
		else if (query.has("ticket") || query.has("epic")) {
			if (legacyProjectId === undefined) return;
			path = legacyProjectId
				? projectBacklogPath(legacyProjectId)
				: query.has("ticket")
					? "/projects"
					: "/notifications";
		} else path = "/projects";
	} else {
		const legacy = matchPath("/repos/:projectId/:section", pathname);
		const project = matchPath("/projects/:projectId", pathname);
		if (legacy) path = `/projects/${legacy.params.projectId}/${legacy.params.section}`;
		else if (project) path = `/projects/${project.params.projectId}/code`;
		else return undefined;
	}
	return path + (query.size ? `?${query}` : "") + hash;
};

import { matchPath } from "react-router";

import type { ForgeRoute } from "./types.ts";

export const resolveRoute = (pathname: string): ForgeRoute => {
	if (matchPath("/backlog", pathname)) return { page: "backlog" };
	if (matchPath("/projects", pathname)) return { page: "projects" };
	if (matchPath("/config", pathname)) return { page: "config" };
	if (matchPath("/agents", pathname)) return { page: "agents" };
	const match = matchPath("/projects/:projectId/:section", pathname);
	const { projectId, section } = match?.params ?? {};
	if (projectId && (section === "code" || section === "pipelines" || section === "board" || section === "terminals"))
		return { page: "project", projectId, section };
	return { page: "not-found" };
};

export const redirectRoute = (pathname: string, search: string, hash: string): string | undefined => {
	const query = new URLSearchParams(search);
	let path: string;
	if (matchPath("/", pathname) || matchPath("/repos", pathname)) path = "/projects";
	else if (matchPath("/config", pathname) && query.has("provider") && !query.has("ticket")) path = "/agents";
	else if (matchPath("/costs", pathname)) {
		path = "/agents";
		query.set("view", "costs");
	} else if (matchPath("/tasks", pathname)) {
		const view = query.get("view");
		path = view === "agents" ? "/agents" : "/backlog";
		if (view === "agents" || view === "notifications") query.set("view", view);
		else query.delete("view");
	} else {
		const legacy = matchPath("/repos/:projectId/:section", pathname);
		const project = matchPath("/projects/:projectId", pathname);
		if (legacy) path = `/projects/${legacy.params.projectId}/${legacy.params.section}`;
		else if (project) path = `/projects/${project.params.projectId}/code`;
		else return undefined;
	}
	return path + (query.size ? `?${query}` : "") + hash;
};

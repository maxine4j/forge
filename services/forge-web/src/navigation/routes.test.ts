import { expect, test } from "vitest";

import { indexProjectRoutes, isTicketWorkspace, redirectRoute, resolveRoute } from "./routes.ts";

test("repository slugs resolve to the same projects as legacy UUIDs", () => {
	const firstId = "123e4567-e89b-42d3-a456-426614174000";
	const secondId = "123e4567-e89b-42d3-a456-426614174010";
	const thirdId = "123e4567-e89b-42d3-a456-426614174020";
	const fourthId = "123e4567-e89b-42d3-a456-426614174030";
	const first = { id: firstId, name: "Café Tools.js", status: "ready", createdAt: "2026-11-01T00:00:00Z" } as const;
	const second = { ...first, id: secondId, name: "CAFE--TOOLS.js", createdAt: "2026-11-02T00:00:00Z" };
	const third = { ...first, id: thirdId, name: firstId };
	const fourth = { ...first, id: fourthId, name: ".." };
	expect(indexProjectRoutes([first]).get("cafe-tools-js")?.project).toBe(first);
	const routes = indexProjectRoutes([fourth, second, third, first]);
	expect(routes.get("cafe-tools-js")).toEqual({ project: first, slug: "cafe-tools-js" });
	expect(routes.get(firstId)).toBe(routes.get("cafe-tools-js"));
	expect(routes.get(`cafe-tools-js~${secondId}`)?.project).toBe(second);
	expect(routes.get(`${firstId}~${thirdId}`)?.project).toBe(third);
	expect(routes.get("repository")?.project).toBe(fourth);
});

test("recognizes global views and project sections", () => {
	expect(resolveRoute("/")).toEqual({ page: "active-tasks", section: "overview" });
	expect(resolveRoute("/board")).toEqual({ page: "active-tasks", section: "board" });
	for (const page of ["projects", "notifications", "settings", "costs"])
		expect(resolveRoute(`/${page}`)).toEqual({ page });
	for (const section of ["code", "pipelines", "board", "backlog", "terminals"])
		expect(resolveRoute(`/projects/repository/${section}`)).toEqual({
			page: "project",
			projectKey: "repository",
			section,
		});
});

test("redirects retired URLs and preserves ticket deep links", () => {
	expect(redirectRoute("/", "", "")).toBeUndefined();
	expect(redirectRoute("/", "?ticket=TASK-1", "#reading")).toBeUndefined();
	expect(redirectRoute("/repos", "", "")).toBe("/projects");
	expect(redirectRoute("/tasks", "", "")).toBe("/");
	expect(redirectRoute("/backlog", "", "#top")).toBe("/#top");
	expect(redirectRoute("/tasks", "?ticket=TASK-1", "", null)).toBe("/?ticket=TASK-1");
	expect(redirectRoute("/backlog", "?epic=EPIC-1", "", null)).toBe("/notifications?epic=EPIC-1");
	expect(redirectRoute("/tasks", "?view=backlog&ticket=TASK-1&tab=chat", "#reading", "repository")).toBe(
		"/projects/repository/backlog?ticket=TASK-1&tab=chat#reading",
	);
	expect(redirectRoute("/tasks", "?view=notifications", "")).toBe("/notifications");
	expect(redirectRoute("/backlog", "?view=notifications&ticket=TASK-1&tab=chat", "#reading")).toBe(
		"/notifications?ticket=TASK-1&tab=chat#reading",
	);
	expect(redirectRoute("/backlog", "", "")).toBe("/");
	expect(redirectRoute("/tasks", "?view=agents", "")).toBe("/settings?view=agents");
	expect(redirectRoute("/config", "?ticket=TASK-1", "#reading")).toBe("/settings?ticket=TASK-1&view=git#reading");
	expect(redirectRoute("/config", "?provider=new", "")).toBe("/settings?provider=new");
	expect(redirectRoute("/agents", "?view=costs&range=-1hr&ticket=TASK-1", "#reading")).toBe(
		"/costs?range=-1hr&ticket=TASK-1#reading",
	);
	expect(redirectRoute("/settings", "?view=costs", "")).toBe("/costs");
	expect(redirectRoute("/settings", "?view=costs&provider=example&range=-12hr", "#reading")).toBe(
		"/costs?provider=example&range=-12hr#reading",
	);
	expect(redirectRoute("/settings", "?view=costs&range=-12hr&ticket=TASK-1&tab=cost", "#reading")).toBe(
		"/costs?range=-12hr&ticket=TASK-1&tab=cost#reading",
	);
	expect(redirectRoute("/settings", "?view=agents&ticket=TASK-1", "")).toBeUndefined();
	expect(redirectRoute("/settings", "", "")).toBeUndefined();
	expect(redirectRoute("/settings", "?view=providers", "")).toBeUndefined();
	expect(redirectRoute("/costs", "?ticket=TASK-1", "")).toBeUndefined();
	expect(redirectRoute("/costs", "?range=-12hr&ticket=TASK-1&tab=cost", "#reading")).toBeUndefined();
	expect(redirectRoute("/repos/repository/code", "?file=docs%2fmy%20file", "#reading")).toBe(
		"/projects/repository/code?file=docs%2fmy%20file#reading",
	);
	expect(redirectRoute("/projects/repository", "", "")).toBe("/projects/repository/code");
});

test("classifies ticket workspaces for home, notifications, and project boards", () => {
	expect(isTicketWorkspace(resolveRoute("/"))).toBe(true);
	expect(isTicketWorkspace(resolveRoute("/board"))).toBe(true);
	expect(isTicketWorkspace(resolveRoute("/notifications"))).toBe(true);
	for (const section of ["board", "backlog"])
		expect(isTicketWorkspace(resolveRoute(`/projects/repository/${section}`))).toBe(true);
	expect(isTicketWorkspace(resolveRoute("/projects"))).toBe(false);
	expect(isTicketWorkspace(resolveRoute("/settings"))).toBe(false);
	expect(isTicketWorkspace(resolveRoute("/costs"))).toBe(false);
	expect(isTicketWorkspace(resolveRoute("/missing"))).toBe(false);
	expect(isTicketWorkspace(resolveRoute("/projects/repository/code"))).toBe(false);
});

test("unknown paths and nested non-chat routes show not found", () => {
	for (const path of [
		"/missing",
		"/costs/extra",
		"/projects/repository/cost",
		"/projects/repository/code/chat",
		"/settings/extra",
	])
		expect(resolveRoute(path), path).toEqual({ page: "not-found" });
});

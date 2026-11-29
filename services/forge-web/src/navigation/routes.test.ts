import { expect, test } from "vitest";

import { redirectRoute, resolveRoute } from "./routes.ts";

test("recognizes global views and project sections", () => {
	for (const page of ["projects", "notifications", "agents", "config"])
		expect(resolveRoute(`/${page}`)).toEqual({ page });
	for (const section of ["code", "pipelines", "board", "backlog", "terminals"])
		expect(resolveRoute(`/projects/repository/${section}`)).toEqual({
			page: "project",
			projectId: "repository",
			section,
		});
});

test("redirects retired URLs and preserves ticket deep links", () => {
	expect(redirectRoute("/", "", "")).toBe("/projects");
	expect(redirectRoute("/tasks", "?view=backlog&ticket=TASK-1&tab=chat", "#reading", "repository")).toBe(
		"/projects/repository/backlog?ticket=TASK-1&tab=chat#reading",
	);
	expect(redirectRoute("/tasks", "?view=notifications", "")).toBe("/notifications");
	expect(redirectRoute("/backlog", "?view=notifications&ticket=TASK-1&tab=chat", "#reading")).toBe(
		"/notifications?ticket=TASK-1&tab=chat#reading",
	);
	expect(redirectRoute("/backlog", "", "")).toBe("/projects");
	expect(redirectRoute("/tasks", "?view=agents", "")).toBe("/agents?view=agents");
	expect(redirectRoute("/config", "?provider=new", "")).toBe("/agents?provider=new");
	expect(redirectRoute("/costs", "?ticket=TASK-1", "")).toBe("/agents?ticket=TASK-1&view=costs");
	expect(redirectRoute("/repos/repository/code", "?branch=main", "")).toBe("/projects/repository/code?branch=main");
	expect(redirectRoute("/projects/repository", "", "")).toBe("/projects/repository/code");
});

test("unknown paths and nested non-chat routes show not found", () => {
	for (const path of ["/missing", "/projects/repository/cost", "/projects/repository/code/chat", "/config/extra"])
		expect(resolveRoute(path), path).toEqual({ page: "not-found" });
});

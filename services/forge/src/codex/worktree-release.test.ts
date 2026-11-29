import { sleep } from "@forge/backend-infrastructure/sleep";
import { expect, test, vi } from "vitest";

import type { ICodexAgentConnection } from "../accounts/codex-connection.ts";
import { releaseWorktree } from "./worktree-release.ts";

test("awaits all associated thread closures and leaves unrelated agents and history intact", async () => {
	let notify = (_method: string, _params: unknown) => {};
	const calls: string[] = [];
	const request = vi.fn(async (method: string, params: { threadId?: string }) => {
		calls.push(`${method}:${params.threadId ?? ""}`);
		if (method === "thread/loaded/list")
			return { data: ["planner", "implementation", "unrelated"], nextCursor: null };
		if (method === "thread/read")
			return {
				thread: { cwd: params.threadId === "unrelated" ? "/other" : "/checkout", status: { type: "idle" } },
			};
		if (method === "thread/unsubscribe") {
			queueMicrotask(() => notify("thread/closed", { threadId: params.threadId }));
			return { status: "unsubscribed" };
		}
		throw new Error(method);
	});
	const unsubscribe = vi.fn();
	const connection = {
		initialize: async () => {},
		request,
		subscribe: (listener: typeof notify) => {
			notify = listener;
			return unsubscribe;
		},
	} as unknown as ICodexAgentConnection;
	await releaseWorktree(connection, "/checkout", sleep);
	expect(calls.filter((call) => call.startsWith("thread/unsubscribe"))).toEqual([
		"thread/unsubscribe:planner",
		"thread/unsubscribe:implementation",
	]);
	expect(unsubscribe).toHaveBeenCalledOnce();
});
test.each([{ type: "systemError" }, { type: "notLoaded" }, { type: "active", activeFlags: [] }])(
	"releases an unused worktree with a $type thread status",
	async (status) => {
		const unsubscribed = Promise.withResolvers<void>();
		let notify = (_method: string, _params: unknown) => {};
		const connection = {
			initialize: async () => {},
			subscribe: (listener: typeof notify) => {
				notify = listener;
				return () => {};
			},
			request: async (method: string) => {
				if (method === "thread/loaded/list") return { data: ["finished"] };
				if (method === "thread/read") return { thread: { cwd: "/checkout", status } };
				if (method === "thread/turns/list") return { data: [{ status: "interrupted" }] };
				if (method === "thread/unsubscribe") {
					unsubscribed.resolve();
					return { status: "unsubscribed" };
				}
				throw new Error(method);
			},
		} as unknown as ICodexAgentConnection;
		const onRelease = vi.fn();
		const release = releaseWorktree(connection, "/checkout", sleep).then(onRelease);
		await Promise.race([release, unsubscribed.promise]);
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(onRelease).not.toHaveBeenCalled();
		notify("thread/closed", { threadId: "finished" });
		await release;
		expect(onRelease).toHaveBeenCalledOnce();
	},
);

test.each([
	{ activeFlags: [], turns: [{ status: "inProgress" }, { status: "completed" }] },
	{ activeFlags: [], turns: [] },
	{ activeFlags: ["waitingOnApproval"], turns: [{ status: "interrupted" }] },
])("retains active threads without terminal evidence (%j)", async ({ activeFlags, turns }) => {
	const request = vi.fn(async (method: string) => {
		if (method === "thread/loaded/list") return { data: ["active"] };
		if (method === "thread/turns/list") return { data: turns };
		if (method === "thread/read") return { thread: { cwd: "/checkout", status: { type: "active", activeFlags } } };
		throw new Error(method);
	});
	const connection = {
		initialize: async () => {},
		subscribe: () => () => {},
		request,
	} as unknown as ICodexAgentConnection;
	await expect(releaseWorktree(connection, "/checkout", sleep)).rejects.toThrow("unsettled");
	expect(request.mock.calls).not.toContainEqual(["thread/unsubscribe"]);
});

import { expect, test, vi } from "vitest";

import {
	applicationResetChannel,
	DockerResetFailedError,
	type DockerResetMessage,
	parseResetMessage,
} from "./docker-reset-channel.ts";

/** In-process stand-in for the private IPC channel between Forge and its Docker supervisor. */
const channel = () => {
	const sent: DockerResetMessage[] = [];
	let listen: ((message: DockerResetMessage) => void) | undefined;
	let lose: (() => void) | undefined;
	let detached = false;
	const instance = applicationResetChannel(
		(message) => {
			sent.push(message);
			return !detached;
		},
		(handler) => {
			listen = handler;
			return () => {
				listen = undefined;
			};
		},
		(handler) => {
			lose = handler;
			return () => {
				lose = undefined;
			};
		},
	);
	return {
		instance,
		sent,
		/** Delivers a supervisor message as if it arrived over the private channel. */
		acknowledge: (message: unknown) => listen?.(parseResetMessage(message) ?? (message as DockerResetMessage)),
		disconnect: () => lose?.(),
	};
};

test("only a terminal message for the matching request settles the reset", async () => {
	const supervisor = channel();
	const progress = vi.fn();
	const pending = supervisor.instance.reset("TASK-1", progress);
	expect(supervisor.sent).toEqual([{ type: "docker-reset", requestId: "reset-1", ticketId: "TASK-1" }]);
	let settled = false;
	void pending.then(
		() => (settled = true),
		() => (settled = true),
	);
	await Promise.resolve();
	supervisor.acknowledge({ type: "docker-reset-progress", requestId: "reset-99", phase: "stop" });
	supervisor.acknowledge({ type: "docker-reset-progress", requestId: "reset-1", phase: "wipe" });
	await Promise.resolve();
	expect(settled).toBe(false);
	expect(progress).toHaveBeenCalledExactlyOnceWith("wipe");
	supervisor.acknowledge({
		type: "docker-reset-complete",
		requestId: "reset-1",
		ticketId: "TASK-1",
		reclaimedBytes: 2048,
	});
	await expect(pending).resolves.toEqual({ reclaimedBytes: 2048 });
});

test("an unknown measurement reports unavailable and a failed phase rejects with the sanitized stage", async () => {
	const unknown = channel();
	const pending = unknown.instance.reset("TASK-2");
	unknown.acknowledge({
		type: "docker-reset-complete",
		requestId: "reset-1",
		ticketId: "TASK-2",
		reclaimedBytes: null,
	});
	await expect(pending).resolves.toEqual({ reclaimedBytes: null });

	const failed = channel();
	const rejected = failed.instance.reset("TASK-3");
	failed.acknowledge({ type: "docker-reset-failed", requestId: "reset-1", ticketId: "TASK-3", phase: "restart" });
	await expect(rejected).rejects.toMatchObject({ phase: "restart" });
	await rejected.catch((error: unknown) => expect(error).toBeInstanceOf(DockerResetFailedError));
});

test("only validated messages cross the channel", () => {
	const request = { type: "docker-reset", requestId: "reset-1", ticketId: "TASK-1" };
	const progress = { type: "docker-reset-progress", requestId: "reset-1", phase: "wipe" };
	const complete = { type: "docker-reset-complete", requestId: "reset-1", ticketId: "TASK-1", reclaimedBytes: null };
	const failed = { type: "docker-reset-failed", requestId: "reset-1", ticketId: "TASK-1", phase: "restart" };
	for (const message of [request, progress, complete, failed]) expect(parseResetMessage(message)).toEqual(message);
	expect(parseResetMessage({ ...request, requestId: "" })).toBeUndefined();
	expect(parseResetMessage({ ...request, ticketId: "" })).toBeUndefined();
	expect(parseResetMessage({ ...request, requestId: "r".repeat(65) })).toBeUndefined();
	expect(parseResetMessage({ type: "docker-reset", requestId: "r" })).toBeUndefined();
	expect(parseResetMessage({ ...progress, phase: "shutdown" })).toBeUndefined();
	expect(parseResetMessage({ ...progress, phase: "rebuild" })).toBeUndefined();
	expect(parseResetMessage({ ...failed, phase: "quiescent" })).toBeUndefined();
	expect(parseResetMessage({ ...complete, reclaimedBytes: -1 })).toBeUndefined();
	expect(parseResetMessage({ ...complete, reclaimedBytes: 1.5 })).toBeUndefined();
	expect(parseResetMessage({ ...complete, reclaimedBytes: undefined })).toBeUndefined();
	expect(parseResetMessage({ type: "docker-reset-complete", requestId: "r", ticketId: "t" })).toBeUndefined();
	expect(parseResetMessage({ type: "docker-reset-progress", requestId: "r" })).toBeUndefined();
	expect(parseResetMessage({ type: "unknown", requestId: "r" })).toBeUndefined();
	expect(parseResetMessage(undefined)).toBeUndefined();
});

test("a send failure releases the request so the next attempt is admitted", async () => {
	const sent: DockerResetMessage[] = [];
	let connected = false;
	const instance = applicationResetChannel(
		(message) => {
			sent.push(message);
			return connected;
		},
		() => () => {},
	);
	await expect(instance.reset("TASK-4")).rejects.toThrow("Docker reset channel unavailable");
	connected = true;
	const pending = instance.reset("TASK-4");
	expect(sent).toHaveLength(2);
	expect(sent[1]).toMatchObject({ type: "docker-reset", requestId: "reset-2", ticketId: "TASK-4" });
	instance.close();
	await expect(pending).rejects.toThrow("Docker reset channel closed");
});

test("a throwing sender leaves no request outstanding", async () => {
	const instance = applicationResetChannel(
		() => {
			throw new Error("channel closed");
		},
		() => () => {},
	);
	await expect(instance.reset("TASK-9")).rejects.toThrow("Docker reset channel unavailable");
	const sent: DockerResetMessage[] = [];
	const reopened = applicationResetChannel(
		(message) => {
			sent.push(message);
			return true;
		},
		() => () => {},
	);
	const pending = reopened.reset("TASK-9");
	expect(sent).toHaveLength(1);
	reopened.close();
	await expect(pending).rejects.toThrow("Docker reset channel closed");
});

test("two concurrent requests are refused and close releases a waiting request", async () => {
	const supervisor = channel();
	const pending = supervisor.instance.reset("TASK-5");
	await expect(supervisor.instance.reset("TASK-5")).rejects.toThrow("Docker reset already in flight");
	supervisor.instance.close();
	await expect(pending).rejects.toThrow("Docker reset channel closed");
	supervisor.disconnect();
	const next = supervisor.instance.reset("TASK-6");
	supervisor.instance.close();
	await expect(next).rejects.toThrow("Docker reset channel closed");
});

test("channel loss rejects the waiting request and stops acknowledging later messages", async () => {
	const supervisor = channel();
	const pending = supervisor.instance.reset("TASK-7");
	supervisor.disconnect();
	await expect(pending).rejects.toThrow("Docker reset channel lost");
	const next = supervisor.instance.reset("TASK-8");
	supervisor.disconnect();
	await expect(next).rejects.toThrow("Docker reset channel lost");
	supervisor.instance.close();
});

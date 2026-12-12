import { randomUUID } from "node:crypto";

import { expect, test, vi } from "vitest";

import { AccessService } from "../auth/access-service.ts";
import type { DockerInspection, IDockerClient } from "./docker-client.ts";
import {
	DockerResetFailedError,
	type DockerResetOutcome,
	type DockerResetPhase,
	type IDockerResetChannel,
} from "./docker-reset-channel.ts";
import { DockerService } from "./docker-service.ts";

const actor = { username: "owner" };
const targetId = "a".repeat(64);
const otherId = "b".repeat(64);
const item = (id = targetId): DockerInspection => ({
	id,
	image: "sha256:image",
	volumes: ["named", "anonymous"],
	networks: ["custom"],
	running: true,
	summary: { id, name: "test", image: "test:latest", status: "running", ports: "", stats: null },
});
interface FixtureOptions {
	channel?: IDockerResetChannel;
	storageBusy?: () => boolean;
}
const fixture = (options: FixtureOptions = {}) => {
	let containers = [item()];
	const calls: string[] = [];
	const client: IDockerClient = {
		containers: vi.fn(async () => containers),
		inspect: vi.fn(async () => containers.find((value) => value.id === targetId)),
		stats: vi.fn(async () => new Map()),
		resources: vi.fn(async () => ({
			containers: containers.map((value) => value.id),
			images: [],
			volumes: [],
			networks: [],
			buildCache: [],
		})),
		remove: vi.fn(async (kind, id) => {
			calls.push(`${kind}:${id}`);
			if (kind === "container") containers = containers.filter((value) => value.id !== id);
		}),
		imageTags: vi.fn(async () => ["test:latest", "test:second"]),
		prune: vi.fn(async () => {
			calls.push("prune");
		}),
		pruneVolumes: vi.fn(async () => {
			calls.push("volumes");
		}),
	};
	const service = new DockerService(
		client,
		new AccessService({ owner: "owner", origin: "https://forge.test" }),
		randomUUID,
		() => new Date(),
		(work) => work(),
		options.storageBusy ?? (() => false),
		options.channel,
	);
	const finish = async (id: string) => {
		await vi.waitFor(() => expect(service.operation(actor, id).status).not.toBe("running"));
		return service.operation(actor, id);
	};
	return {
		client,
		service,
		calls,
		finish,
		setContainers: (value: DockerInspection[]) => {
			containers = value;
		},
	};
};
/** Controllable supervisor channel: records requests and settles only when a test decides. */
const channelFixture = () => {
	const requests: string[] = [];
	let pending:
		| {
				resolve(outcome: DockerResetOutcome): void;
				reject(error: Error): void;
				progress?: (phase: DockerResetPhase) => void;
		  }
		| undefined;
	const channel: IDockerResetChannel = {
		reset: (ticketId, progress) => {
			requests.push(ticketId);
			return new Promise<DockerResetOutcome>((resolve, reject) => {
				pending = { resolve, reject, progress };
			});
		},
		close: () => pending?.reject(new Error("Docker reset channel closed")),
	};
	return {
		channel,
		requests,
		settle: (reclaimedBytes: number | null) => pending!.resolve({ reclaimedBytes }),
		fail: (error: Error) => pending!.reject(error),
		progress: (phase: DockerResetPhase) => pending?.progress?.(phase),
		isPending: () => pending !== undefined,
	};
};

test("individual cleanup captures resources, removes container first, named volumes, networks and all image tags", async () => {
	const f = fixture();
	const op = f.service.cleanup(actor, targetId);
	expect(op.status).toBe("running");
	expect((await f.finish(op.id)).status).toBe("completed");
	expect(f.calls).toEqual([
		`container:${targetId}`,
		"volume:named",
		"volume:anonymous",
		"network:custom",
		"image:test:latest",
		"image:test:second",
		"image:sha256:image",
	]);
	expect(f.client.prune).not.toHaveBeenCalled();
	f.calls.length = 0;
	await f.finish(f.service.cleanup(actor, targetId).id);
	expect(f.calls).toEqual([]);
});

test("preserves shared resources, including references from stopped containers", async () => {
	const f = fixture();
	f.setContainers([item(), { ...item(otherId), running: false }]);
	const result = await f.finish(f.service.cleanup(actor, targetId).id);
	expect(f.calls).toEqual([`container:${targetId}`]);
	expect(result.retained).toHaveLength(4);
	expect(result.remaining?.containers).toEqual([otherId]);
});

test("already-removed target succeeds without daemon-wide pruning", async () => {
	const f = fixture();
	f.setContainers([]);
	expect((await f.finish(f.service.cleanup(actor, targetId).id)).status).toBe("completed");
	expect(f.calls).toEqual([]);
});

test("partial failures continue cleanup, retain a snapshot for retry, and sanitize errors", async () => {
	const f = fixture();
	vi.mocked(f.client.remove).mockImplementationOnce(async () => {
		throw new Error("secret credential");
	});
	const result = await f.finish(f.service.cleanup(actor, targetId).id);
	expect(result.status).toBe("partial");
	expect(result.failures).toEqual([`Remove container ${targetId}`]);
	expect(JSON.stringify(result)).not.toContain("secret");
	expect((await f.finish(f.service.cleanup(actor, targetId).id)).status).toBe("completed");
});

test("retry cleans a failed named volume after the container is gone", async () => {
	const f = fixture();
	const remove = f.client.remove;
	let fail = true;
	f.client.remove = async (kind, id) => {
		if (kind === "volume" && id === "named" && fail) {
			fail = false;
			throw new Error("timeout");
		}
		await remove(kind, id);
	};
	expect((await f.finish(f.service.cleanup(actor, targetId).id)).status).toBe("partial");
	expect((await f.finish(f.service.cleanup(actor, targetId).id)).status).toBe("completed");
	expect(f.calls).toContain("volume:named");
});

test("global cleanup includes stopped containers, both prune commands, and reports concurrent creation", async () => {
	const f = fixture();
	f.setContainers([item(), { ...item(otherId), running: false }]);
	vi.mocked(f.client.prune).mockImplementation(async () => {
		f.calls.push("prune");
		f.setContainers([item("c".repeat(64))]);
		throw new Error("prune timeout");
	});
	const result = await f.finish(f.service.cleanup(actor).id);
	expect(f.calls).toEqual([`container:${targetId}`, `container:${otherId}`, "prune", "volumes"]);
	expect(result.status).toBe("partial");
	expect(result.remaining?.containers).toEqual(["c".repeat(64)]);
});

test("serializes operations, validates IDs and enforces service owner access", async () => {
	const f = fixture();
	let release!: () => void;
	vi.mocked(f.client.prune).mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	const op = f.service.cleanup(actor);
	expect(() => f.service.cleanup(actor)).toThrow("docker-busy");
	expect(() => f.service.cleanup(actor, "short")).toThrow("invalid-request");
	expect(() => f.service.cleanup({ username: "guest" })).toThrow("Access denied");
	await vi.waitFor(() => expect(release).toBeDefined());
	release();
	await f.finish(op.id);
	expect(f.service.cleanup(actor).id).not.toBe(op.id);
});

test("Config pruning leaves running containers untouched and requires a separate volume action", async () => {
	const f = fixture();
	const pruned = await f.finish(f.service.cleanup(actor, "prune").id);
	expect(pruned.remaining?.containers).toEqual([targetId]);
	expect(f.client.prune).toHaveBeenCalledExactlyOnceWith(false);
	expect(f.calls).toEqual(["prune"]);
	await f.finish(f.service.cleanup(actor, "prune-volumes").id);
	expect(f.calls).toEqual(["prune", "volumes"]);
	expect(f.client.remove).not.toHaveBeenCalled();
});

test("Docker outage and stale statistics leave the overview usable", async () => {
	const f = fixture();
	await expect(f.service.overview(actor)).resolves.toMatchObject({ available: true, statisticsStale: false });
	vi.mocked(f.client.stats).mockRejectedValue(new Error("timeout"));
	await expect(f.service.overview(actor)).resolves.toMatchObject({ available: true, statisticsStale: true });
	vi.mocked(f.client.containers).mockRejectedValue(new Error("secret"));
	await expect(f.service.overview(actor)).resolves.toMatchObject({ available: false, containers: [] });
	await expect(f.service.overview({ username: "guest" })).rejects.toThrow("Access denied");
});

test("manual reset is unavailable without a supervisor channel", () => {
	const f = fixture();
	expect(f.service.resetSupported()).toBe(false);
	expect(() => f.service.reset(actor)).toThrow("docker-unavailable");
});

test("manual reset reports phases, reclaimed bytes, and releases the shared reservation", async () => {
	const channel = channelFixture();
	const f = fixture({ channel: channel.channel });
	expect(f.service.resetSupported()).toBe(true);
	const operation = f.service.reset(actor);
	expect(operation.target).toBe("reset");
	expect(operation.status).toBe("running");
	expect(() => f.service.reset(actor)).toThrow("docker-reset-in-progress");
	expect(() => f.service.cleanup(actor)).toThrow("docker-busy");
	expect(channel.isPending()).toBe(true);
	channel.progress("stop");
	channel.progress("wipe");
	channel.progress("restart");
	expect(f.service.operation(actor, operation.id).progress).toBe("Restarting the nested Docker daemon");
	channel.settle(3072);
	const completed = await f.finish(operation.id);
	expect(completed.status).toBe("completed");
	expect(completed.reclaimedBytes).toBe(3072);
	expect(completed.failures).toEqual([]);
	expect(channel.requests).toHaveLength(1);
	// The reservation is released, so the next manual reset is admitted.
	const retry = f.service.reset(actor);
	channel.settle(0);
	expect((await f.finish(retry.id)).reclaimedBytes).toBe(0);
	expect(channel.requests).toHaveLength(2);
});

test("manual reset rejects busy pipelines without contacting the channel", () => {
	const channel = channelFixture();
	const f = fixture({ channel: channel.channel, storageBusy: () => true });
	expect(() => f.service.reset(actor)).toThrow("docker-reset-pipeline-busy");
	expect(channel.requests).toHaveLength(0);
	expect(channel.isPending()).toBe(false);
});

test("reset failure publishes a safe partial result and releases the reservation", async () => {
	const channel = channelFixture();
	const f = fixture({ channel: channel.channel });
	const operation = f.service.reset(actor);
	channel.fail(new DockerResetFailedError("wipe", "secret internal detail"));
	const failed = await f.finish(operation.id);
	expect(failed.status).toBe("partial");
	expect(failed.failures).toEqual(["Docker reset failed while removing nested storage"]);
	expect(JSON.stringify(failed)).not.toContain("secret");
	// A failed reset releases the reservation, so the next attempt is admitted.
	const retry = f.service.reset(actor);
	expect(channel.requests).toHaveLength(2);
	channel.settle(null);
	const settled = await f.finish(retry.id);
	expect(settled.status).toBe("completed");
	expect(settled.reclaimedBytes).toBeNull();
});

test("ticket reset shares the reservation, propagates failures, and stays out of operation history", async () => {
	const channel = channelFixture();
	const f = fixture({ channel: channel.channel });
	const ticket = f.service.ticketReset("TASK-1");
	expect(() => f.service.reset(actor)).toThrow("docker-reset-in-progress");
	expect(() => f.service.cleanup(actor)).toThrow("docker-busy");
	channel.settle(1024);
	expect(await ticket).toEqual({ reclaimedBytes: 1024 });
	expect(channel.requests).toEqual(["TASK-1"]);
	// The Done queue keeps its retry semantics: a failure propagates and the next request is admitted.
	const failing = f.service.ticketReset("TASK-2");
	channel.fail(new Error("channel lost"));
	await expect(failing).rejects.toThrow("channel lost");
	const retried = f.service.ticketReset("TASK-2");
	channel.settle(null);
	expect(await retried).toEqual({ reclaimedBytes: null });
	// Automatic resets never enter the manual operation history.
	expect((await f.service.overview(actor)).operation).toBeNull();
	expect(() => f.service.operation(actor, randomUUID())).toThrow("docker-operation-not-found");
	// After a ticket reset the manual action is still admitted and releases its reservation.
	const operation = f.service.reset(actor);
	channel.settle(0);
	expect((await f.finish(operation.id)).status).toBe("completed");
});

test("cleanup and manual reset exclude each other in both directions", async () => {
	const channel = channelFixture();
	const f = fixture({ channel: channel.channel });
	let release!: () => void;
	vi.mocked(f.client.prune).mockImplementation(
		() =>
			new Promise<void>((resolve) => {
				release = resolve;
			}),
	);
	const cleanup = f.service.cleanup(actor, "prune");
	expect(() => f.service.reset(actor)).toThrow("docker-busy");
	expect(() => f.service.cleanup(actor)).toThrow("docker-busy");
	expect(channel.requests).toHaveLength(0);
	await vi.waitFor(() => expect(release).toBeDefined());
	release();
	await f.finish(cleanup.id);
	// The cleanup slot is released, so the reset is admitted and blocks a follow-up cleanup.
	const operation = f.service.reset(actor);
	expect(() => f.service.cleanup(actor)).toThrow("docker-busy");
	channel.settle(null);
	await f.finish(operation.id);
	expect(() => f.service.cleanup(actor)).not.toThrow();
});

test("a settled reset clears cached Docker inspection and statistics", async () => {
	const channel = channelFixture();
	const f = fixture({ channel: channel.channel });
	await expect(f.service.overview(actor)).resolves.toMatchObject({ statisticsStale: false });
	expect((await f.service.overview(actor)).statisticsAt).not.toBeNull();
	const operation = f.service.reset(actor);
	channel.settle(null);
	await f.finish(operation.id);
	// The cached statistics were dropped with the replaced daemon, so a failed inventory reports null.
	vi.mocked(f.client.containers).mockRejectedValue(new Error("daemon restarting"));
	expect((await f.service.overview(actor)).statisticsAt).toBeNull();
});

test("non-owner callers cannot request a manual reset", () => {
	const channel = channelFixture();
	const f = fixture({ channel: channel.channel });
	expect(() => f.service.reset({ username: "guest" })).toThrow("Access denied");
	expect(channel.requests).toHaveLength(0);
});

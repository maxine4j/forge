import { expect, test, vi } from "vitest";

import {
	dockerDataRoot,
	dockerDataRootUsage,
	DockerRuntimeState,
	mountPoints,
	type IDockerRuntimeFiles,
} from "./docker-runtime-state.ts";

interface FakeEntry {
	blocks?: number;
	ino?: number;
	dev?: number;
	symlink?: boolean;
	directory?: boolean;
}
/** Filesystem standing in for the injected adapter: metadata by path and optional read failures. */
const fakeFiles = (
	entries: Record<string, FakeEntry>,
	failures: { read?: string; stat?: string } = {},
): IDockerRuntimeFiles => ({
	rm: vi.fn(async () => {}),
	lstat: async (path) => {
		if (failures.stat === path) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		const entry = entries[path];
		if (!entry) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return {
			blocks: entry.blocks ?? 0,
			ino: entry.ino ?? 0,
			dev: entry.dev ?? 1,
			isSymbolicLink: () => entry.symlink ?? false,
			isDirectory: () => entry.directory ?? false,
		};
	},
	readdir: async (path) => {
		if (failures.read === path) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
		return Object.keys(entries)
			.filter((name) => name.startsWith(`${path}/`) && !name.slice(path.length + 1).includes("/"))
			.map((name) => name.slice(path.length + 1));
	},
});

test("each startup removes only disposable daemon roots, socket and pidfile", async () => {
	const rm = vi.fn(async () => {});
	const state = new DockerRuntimeState({ ...fakeFiles({}), rm });
	await state.reset();
	await state.reset();
	expect(rm.mock.calls).toEqual([
		...Array.from({ length: 2 }, () => [
			["/var/lib/forge-dind/docker", { recursive: true, force: true }],
			["/run/forge-docker", { recursive: true, force: true }],
			["/run/forge-docker.pid", { recursive: true, force: true }],
			["/run/forge/docker.sock", { recursive: true, force: true }],
		]).flat(),
	]);
});

test("the mount table parser reads the mount point column and decodes the kernel's octal escapes", () => {
	const table = [
		"22 1 252:0 / /var/lib/forge-dind rw - ext4 /dev/root rw",
		"23 1 0:5 / /run/forge\\040docker rw - tmpfs tmpfs rw",
		"24 1 0:6 / /run/forge\\011docker rw - tmpfs tmpfs rw",
		"25 1 0:7 / /run/forge\\101docker rw - tmpfs tmpfs rw",
		"",
		"26 0 8:1 / /data rw - ext4 /dev/sda rw",
	].join("\n");
	expect(mountPoints(table)).toEqual([
		"/var/lib/forge-dind",
		"/run/forge docker",
		"/run/forge\tdocker",
		"/run/forgeAdocker",
		"/data",
	]);
	expect(mountPoints("")).toEqual([]);
});

test("the data-root measurement sums allocated blocks, counts hard links once and ignores foreign entries", async () => {
	const files = fakeFiles({
		[dockerDataRoot]: { directory: true, ino: 1 },
		[`${dockerDataRoot}/overlay2`]: { directory: true, ino: 2 },
		[`${dockerDataRoot}/overlay2/layers.img`]: { blocks: 16, ino: 3 },
		[`${dockerDataRoot}/overlay2/hard-link.img`]: { blocks: 8, ino: 4 },
		[`${dockerDataRoot}/overlay2/alias.img`]: { blocks: 8, ino: 4 },
		[`${dockerDataRoot}/overlay2/link.img`]: { symlink: true, blocks: 8, ino: 5 },
		[`${dockerDataRoot}/overlay2/foreign.img`]: { blocks: 64, ino: 6, dev: 2 },
		[`${dockerDataRoot}/overlay2/mounted`]: { directory: true, ino: 7, dev: 3 },
		[`${dockerDataRoot}/overlay2/mounted/hidden.img`]: { blocks: 64, ino: 8, dev: 3 },
	});
	expect(await dockerDataRootUsage(files)).toBe((16 + 8) * 512);
});

test("a missing data root measures zero while an unreadable or unsafe root is unavailable", async () => {
	expect(await dockerDataRootUsage(fakeFiles({}))).toBe(0);
	expect(await dockerDataRootUsage(fakeFiles({}, { stat: dockerDataRoot }))).toBeNull();
	expect(await dockerDataRootUsage(fakeFiles({ [dockerDataRoot]: { symlink: true, directory: true } }))).toBeNull();
	expect(await dockerDataRootUsage(fakeFiles({ [dockerDataRoot]: {} }))).toBeNull();
	expect(
		await dockerDataRootUsage(
			fakeFiles(
				{ [dockerDataRoot]: { directory: true }, [`${dockerDataRoot}/overlay2/x.img`]: { blocks: 8, ino: 1 } },
				{ read: dockerDataRoot },
			),
		),
	).toBeNull();
	expect(
		await dockerDataRootUsage(
			fakeFiles(
				{
					[dockerDataRoot]: { directory: true, ino: 1 },
					[`${dockerDataRoot}/overlay2`]: { directory: true, ino: 2 },
					[`${dockerDataRoot}/overlay2/unreadable.img`]: { blocks: 8, ino: 3 },
				},
				{ stat: `${dockerDataRoot}/overlay2/unreadable.img` },
			),
		),
	).toBeNull();
});

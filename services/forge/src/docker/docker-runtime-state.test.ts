import { expect, test, vi } from "vitest";

import { DockerRuntimeState, mountPoints } from "./docker-runtime-state.ts";

test("each startup removes only disposable daemon roots, socket and pidfile", async () => {
	const rm = vi.fn(async () => {});
	const state = new DockerRuntimeState({ rm });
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

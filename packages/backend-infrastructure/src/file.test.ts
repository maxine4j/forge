import { execFileSync } from "node:child_process";
import fs, { mkdtemp, readFile as nodeReadFile, readdir, rm, stat, chmod, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, expect, test } from "vitest";

import {
	atomicWriteFile,
	createAtomicFileWriter,
	createFileIfMissing,
	readFile,
	readFileBytes,
	writeFile,
} from "./file.ts";

const directories: string[] = [];
const directory = async () => {
	const path = await mkdtemp(join(tmpdir(), "paas-file-"));
	directories.push(path);
	return path;
};
afterEach(async () => {
	await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

test("only missing files are absent; other read failures propagate", async () => {
	const root = await directory();
	expect(await readFile(join(root, "missing"))).toBeUndefined();
	await expect(readFile(root)).rejects.toMatchObject({ code: "EISDIR" });
});

test.skipIf(process.getuid?.() === 0)("permission failures remain errors", async () => {
	const path = join(await directory(), "private");
	await writeFile(path, "secret");
	await chmod(path, 0);
	await expect(readFile(path)).rejects.toMatchObject({ code: "EACCES" });
});

test("binary reads preserve bytes", async () => {
	const path = join(await directory(), "asset");
	await writeFile(path, new Uint8Array([0, 255, 128]));
	expect(await readFileBytes(path)).toEqual(Buffer.from([0, 255, 128]));
});

test("atomic concurrent writes leave a complete restricted file and no temporary files", async () => {
	const root = await directory();
	const path = join(root, "state.yaml");
	const values = ["first".repeat(1000), "second".repeat(1000)];
	await Promise.all(values.map((value) => atomicWriteFile(path, value, { mode: 0o600 })));
	expect(values).toContain(await nodeReadFile(path, "utf8"));
	expect((await stat(path)).mode & 0o777).toBe(0o600);
	expect(await readdir(root)).toEqual(["state.yaml"]);
});

test("atomic writes can publish an exact mode under a restrictive umask", async () => {
	const root = await directory();
	const exact = join(root, "exact");
	const masked = join(root, "masked");
	execFileSync(process.execPath, [
		"--input-type=module",
		"--eval",
		`import { atomicWriteFile } from ${JSON.stringify(new URL("./file.ts", import.meta.url).href)};
		process.umask(0o077);
		await atomicWriteFile(process.argv[1], "exact", { mode: 0o644, exactMode: true });
		await atomicWriteFile(process.argv[2], "masked", { mode: 0o644 });`,
		exact,
		masked,
	]);
	expect((await stat(exact)).mode & 0o777).toBe(0o644);
	expect((await stat(masked)).mode & 0o777).toBe(0o600);
});

test("atomic failures clean temporary files and preserve the destination", async () => {
	const root = await directory();
	const path = join(root, "existing-directory");
	await mkdir(path);
	await expect(atomicWriteFile(path, "replacement")).rejects.toThrow();
	expect((await stat(path)).isDirectory()).toBe(true);
	expect(await readdir(root)).toEqual(["existing-directory"]);
});

test("atomic publication succeeds if private staging cleanup fails after rename", async () => {
	const path = join(await directory(), "existing");
	await writeFile(path, "previous");
	const writer = createAtomicFileWriter({
		...fs,
		rename: async (temporary, target) => {
			expect((await stat(dirname(String(temporary)))).mode & 0o077).toBe(0);
			expect((await stat(temporary)).mode & 0o777).toBe(0o644);
			expect(await nodeReadFile(target, "utf8")).toBe("previous");
			await fs.rename(temporary, target);
		},
		rm: async () => {
			throw new Error("cleanup failed");
		},
	});
	await writer(path, "replacement", { mode: 0o644, exactMode: true });
	expect(await nodeReadFile(path, "utf8")).toBe("replacement");
});

test("exclusive creation has one winner and preserves existing content", async () => {
	const path = join(await directory(), "seed");
	const results = await Promise.all([createFileIfMissing(path, "one"), createFileIfMissing(path, "two")]);
	expect(results.filter(Boolean)).toHaveLength(1);
	expect(await nodeReadFile(path, "utf8")).toBe(results[0] ? "one" : "two");
	expect((await stat(path)).mode & 0o777).toBe(0o600);
	await expect(createFileIfMissing(join(path, "invalid"), "value")).rejects.toMatchObject({ code: "ENOTDIR" });
});

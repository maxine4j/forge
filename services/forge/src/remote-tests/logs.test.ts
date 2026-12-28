import { expect, test, vi } from "vitest";

import type { AccountProcessSpec } from "../accounts/types.ts";
import { RemoteTestLogs } from "./logs.ts";

const jobId = "job-123";
const frame = "forge-remote-test/job-123";
const timestamp = "2026-12-28T12:34:56.1234567Z ";
const repository = "owner/repo";
const githubJobId = 456;

function fixture(
	chunks: string[],
	{ code = 0, diagnostics = [], stalled = false }: { code?: number; diagnostics?: string[]; stalled?: boolean } = {},
) {
	const done = stalled ? new Promise<number>(() => {}) : Promise.resolve(code);
	const stop = vi.fn(() => Promise.resolve());
	const spawn = vi.fn((spec: AccountProcessSpec) => {
		for (const chunk of chunks) spec.onOutput(chunk);
		for (const chunk of diagnostics) spec.onStderr?.(chunk);
		return { done, stop, write: vi.fn() };
	});
	const sleep = vi.fn(
		(_delay: number, signal?: AbortSignal) =>
			new Promise<void>((resolve, reject) => {
				if (stalled) resolve();
				else signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			}),
	);
	const logs = new RemoteTestLogs({ spawn }, sleep);
	return { read: () => logs.read(repository, githubJobId, jobId), spawn, stop, sleep };
}

test("strips runner framing and keeps literal annotations, timestamps and markers from the command", async () => {
	const lines = [
		"##[group]Run wrapper",
		"frame='" + frame + "'",
		frame + " output before start",
		frame + " begin",
		frame + " output stdout",
		"##[warning]runner annotation",
		frame + " output ::error::stderr",
		frame + " output " + timestamp + "test timestamp",
		frame + " output " + frame + " exit 0",
		frame + " output " + frame + " begin",
		frame + " output ",
		frame + " exit 23",
		"##[error]Process completed with exit code 23.",
		frame + " output after exit",
	];
	const stream = lines.map((line) => timestamp + line + "\r\n").join("");
	const chunks = stream.match(/.{1,11}|[\r\n]/gu) ?? [];
	const { read, spawn, stop, sleep } = fixture(chunks);
	await expect(read()).resolves.toEqual({
		exitCode: 23,
		output: "stdout\n::error::stderr\n" + timestamp + "test timestamp\n" + frame + " exit 0\n" + frame + " begin\n",
		truncated: false,
		detail: null,
	});
	expect(spawn).toHaveBeenCalledWith(
		expect.objectContaining({
			program: "github",
			arguments: ["api", "--hostname", "github.com", "repos/owner/repo/actions/jobs/456/logs"],
		}),
	);
	expect(sleep).toHaveBeenCalledWith(15_000, expect.any(AbortSignal));
	expect(stop).toHaveBeenCalledOnce();
});

test("preserves partial output including the last fragment when the command never records its exit", async () => {
	const { read } = fixture([frame + " begin\n" + frame + " output line one\n" + frame + " output last frag", "ment"]);
	await expect(read()).resolves.toEqual({
		exitCode: null,
		output: "line one\nlast fragment",
		truncated: false,
		detail: expect.stringContaining("exit code was not recorded"),
	});
});

test("reports runner setup failure separately when the command frame never starts", async () => {
	const { read } = fixture([timestamp + "##[error]checkout failed\n"]);
	await expect(read()).resolves.toEqual({
		exitCode: null,
		output: "",
		truncated: false,
		detail: expect.stringContaining("Check runner setup and checkout"),
	});
});

test.each([404, 410, 403])("reports HTTP %i without exposing CLI diagnostics", async (status) => {
	const { read } = fixture(["unframed response"], {
		code: 1,
		diagnostics: ["gh: confidential diagnostic (HT", "TP " + status + ")\n"],
	});
	const result = await read();
	expect(result).toEqual({
		exitCode: null,
		output: "",
		truncated: false,
		detail: expect.stringContaining(status === 403 ? "linked account" : "missing or expired"),
	});
	expect(result.detail).not.toContain("confidential");
});

test("stops gh at the deadline and preserves received command output", async () => {
	const { read, stop } = fixture([frame + " begin\n" + frame + " output some output\n"], { stalled: true });
	await expect(read()).resolves.toEqual({
		exitCode: null,
		output: "some output\n",
		truncated: false,
		detail: expect.stringContaining("timed out"),
	});
	expect(stop).toHaveBeenCalledOnce();
});

test("retains a byte-bounded UTF-8 tail of an oversized line and reads the later exit code", async () => {
	const { read } = fixture([
		frame + " begin\n" + frame + " output ",
		"old".repeat(200_000),
		"😀".repeat(16_384),
		"!\n" + frame + " exit 23\n",
	]);
	await expect(read()).resolves.toEqual({
		exitCode: 23,
		output: "😀".repeat(16_383) + "!",
		truncated: true,
		detail: null,
	});
});

test("does not count the wrapper's newline against an exact 64 KiB of output", async () => {
	const output = "line\n".repeat(13_107) + "!";
	const stream =
		frame
		+ " begin\n"
		+ output
			.split("\n")
			.map((line) => frame + " output " + line + "\n")
			.join("")
		+ frame
		+ " exit 0\n";
	await expect(fixture([stream]).read()).resolves.toEqual({ exitCode: 0, output, truncated: false, detail: null });
});

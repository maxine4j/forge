import type { ISleep } from "@forge/backend-infrastructure/sleep";
import { ciProviderSchema } from "@forge/contracts/settings";

import type { IAccountProcess } from "../accounts/account-process.ts";
import { remoteTestLogFrame } from "./workflow.ts";

const OUTPUT_LIMIT = 64 * 1024;
const RUNNER_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z /u;

export interface RemoteTestLogResult {
	exitCode: number | null;
	output: string;
	truncated: boolean;
	detail: string | null;
}

class OutputTail {
	// Keep space for the wrapper's final newline and batch compaction across short log lines.
	private readonly bytes = Buffer.alloc(2 * (OUTPUT_LIMIT + 1));
	private length = 0;

	append(text: string): void {
		const next = Buffer.from(text).subarray(-this.bytes.length);
		if (this.length + next.length > this.bytes.length) {
			const keep = Math.min(OUTPUT_LIMIT + 1, this.bytes.length - next.length);
			this.bytes.copyWithin(0, this.length - keep, this.length);
			this.length = keep;
		}
		next.copy(this.bytes, this.length);
		this.length += next.length;
	}

	read(removeSeparator: boolean): Pick<RemoteTestLogResult, "output" | "truncated"> {
		const end = this.length - (removeSeparator && this.bytes[this.length - 1] === 10 ? 1 : 0);
		let start = Math.max(0, end - OUTPUT_LIMIT);
		// Skip a UTF-8 code point split at the start of the retained tail.
		while (start < end && (this.bytes.readUint8(start) & 0xc0) === 0x80) start++;
		return { output: this.bytes.toString("utf8", start, end), truncated: end > OUTPUT_LIMIT };
	}
}

class LogFrames {
	private readonly tail = new OutputTail();
	private readonly prefix: string;
	private line = "";
	started = false;
	exitCode: number | null = null;

	constructor(private readonly frame: string) {
		this.prefix = frame + " output ";
	}

	push(chunk: string): void {
		let start = 0;
		while (start < chunk.length && this.exitCode === null) {
			const newline = chunk.indexOf("\n", start);
			this.line += chunk.slice(start, newline === -1 ? chunk.length : newline);
			const head = this.prefix.length + 128;
			if (this.line.length > head + 2 * OUTPUT_LIMIT) {
				// Preserve the framing and enough of any oversized line to fill the output tail.
				this.line = this.line.slice(0, head) + this.line.slice(-2 * OUTPUT_LIMIT);
			}
			if (newline === -1) return;
			this.consume(true);
			this.line = "";
			start = newline + 1;
		}
	}

	private consume(terminated: boolean): void {
		const line = this.line.replace(RUNNER_TIMESTAMP, "").replace(/\r$/u, "");
		if (!this.started) {
			this.started = terminated && line === this.frame + " begin";
		} else if (line.startsWith(this.prefix)) {
			this.tail.append(line.slice(this.prefix.length) + (terminated ? "\n" : ""));
		} else if (terminated && line.startsWith(this.frame + " exit ")) {
			const value = line.slice(this.frame.length + " exit ".length);
			if (/^\d{1,3}$/u.test(value) && Number(value) <= 255) this.exitCode = Number(value);
		}
	}

	result(detail: string | null): RemoteTestLogResult {
		if (this.exitCode === null && this.line) this.consume(false);
		return {
			...this.tail.read(this.exitCode !== null),
			exitCode: this.exitCode,
			detail,
		};
	}
}

export class RemoteTestLogs {
	constructor(
		private readonly processes: Pick<IAccountProcess, "spawn">,
		private readonly sleep: ISleep,
	) {}

	/** Reads logs for a matched GitHub job. The caller authorizes access to the Forge job. */
	async read(repository: string, githubJobId: number, jobId: string): Promise<RemoteTestLogResult> {
		const frames = new LogFrames(remoteTestLogFrame(jobId));
		const target = ciProviderSchema.parse({ kind: "github-actions", repository });
		if (target.kind !== "github-actions" || !Number.isSafeInteger(githubJobId) || githubJobId <= 0) {
			throw new Error("Invalid remote test log target.");
		}
		const timer = new AbortController();
		let accepting = true;
		let missing = false;
		let stderrTail = "";
		let code: number | null | undefined;
		try {
			const handle = this.processes.spawn({
				program: "github",
				arguments: [
					"api",
					"--hostname",
					"github.com",
					"repos/" + target.repository + "/actions/jobs/" + githubJobId + "/logs",
				],
				expectedExitCodes: [1, 4],
				onOutput: (chunk) => {
					if (accepting) frames.push(chunk);
				},
				onStderr: (chunk) => {
					if (!accepting || missing) return;
					const diagnostic = stderrTail + chunk;
					missing = /\bHTTP (?:404|410)\b/u.test(diagnostic);
					stderrTail = diagnostic.slice(-16);
				},
			});
			try {
				code = await Promise.race([handle.done, this.sleep(15_000, timer.signal).then(() => null)]);
			} finally {
				accepting = false;
				timer.abort();
				await handle.stop();
			}
		} catch {
			// Process and transport diagnostics stay inside the linked-account adapter.
		}
		if (code === null) return frames.result("Fetching GitHub Actions logs timed out. Retry log lookup.");
		if (code !== 0) {
			return frames.result(
				missing
					? "GitHub Actions logs are missing or expired."
					: "GitHub Actions logs could not be downloaded. Check the linked account's Actions access and retry.",
			);
		}
		if (!frames.started) {
			return frames.result(
				"No command output frame was recorded. Check runner setup and checkout in GitHub Actions.",
			);
		}
		return frames.result(
			frames.exitCode === null
				? "The command's exit code was not recorded. Check the GitHub Actions job conclusion."
				: null,
		);
	}
}

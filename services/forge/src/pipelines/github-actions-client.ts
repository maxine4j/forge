import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { ZodType } from "zod";

import type { IAccountProcess } from "../accounts/account-process.ts";
import { GithubReadError, PipelineError } from "./errors.ts";
import type { IGithubActionsAccess } from "./github-actions-access.ts";

export interface IGithubActionsClient extends IGithubActionsAccess {
	read<T>(path: string, schema: ZodType<T>, signal: AbortSignal): Promise<T>;
	jobLog(repository: string, jobId: number, signal: AbortSignal): Promise<string>;
}

export class GithubActionsClient implements IGithubActionsClient {
	private nextRequestAt = 0;

	constructor(
		private readonly processes: Pick<IAccountProcess, "spawn">,
		private readonly request: typeof fetch,
		private readonly sleep: ISleep,
		private readonly now: () => Date,
		private readonly timeoutMs = 15_000,
	) {}

	async check(repository: string): Promise<void> {
		for (const [path, detail] of [
			[`repos/${repository}`, "The linked GitHub account could not read the configured repository."],
			[
				`repos/${repository}/actions/runs?per_page=1`,
				"The linked GitHub account could not read Actions runs in the configured repository.",
			],
		] as const) {
			try {
				await this.bounded(new AbortController().signal, async (signal) => {
					const response = await this.api(path, signal);
					if (!response.ok) throw new GithubReadError();
					await response.body?.cancel();
				});
			} catch {
				throw new PipelineError("github-actions-unavailable", detail);
			}
		}
	}

	read<T>(path: string, schema: ZodType<T>, signal: AbortSignal): Promise<T> {
		return this.bounded(signal, async (requestSignal) => {
			const response = await this.api(path, requestSignal);
			if (!response.ok) throw new GithubReadError();
			const payload = await this.body(response, 8 * 1024 * 1024);
			try {
				return schema.parse(JSON.parse(payload));
			} catch {
				throw new GithubReadError();
			}
		});
	}

	jobLog(repository: string, jobId: number, signal: AbortSignal): Promise<string> {
		return this.bounded(signal, async (requestSignal) => {
			const response = await this.api(`repos/${repository}/actions/jobs/${jobId}/logs`, requestSignal);
			if (response.status !== 302) throw new GithubReadError();
			const url = new URL(response.headers.get("location") ?? "");
			if (url.protocol !== "https:" || url.username || url.password) throw new GithubReadError();
			const download = await this.request(url, {
				signal: requestSignal,
				redirect: "error",
				credentials: "omit",
			});
			if (!download.ok) throw new GithubReadError();
			// The store applies the final text and line limits, including the truncation marker.
			return this.body(download, 512 * 1024 + 4, true);
		});
	}

	private async bounded<T>(parent: AbortSignal, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const timer = new AbortController();
		const timeout = new AbortController();
		void this.sleep(this.timeoutMs, timer.signal).then(
			() => timeout.abort(),
			() => {},
		);
		try {
			return await operation(AbortSignal.any([parent, timeout.signal]));
		} catch (error) {
			throw error instanceof GithubReadError ? error : new GithubReadError(true);
		} finally {
			timer.abort();
			timeout.abort();
		}
	}

	private async token(signal: AbortSignal): Promise<string> {
		signal.throwIfAborted();
		let output = "";
		const handle = this.processes.spawn({
			program: "github",
			arguments: ["auth", "token", "--hostname", "github.com"],
			expectedExitCodes: [1, 4],
			outputLimit: 4096,
			onOutput: (chunk) => {
				output += chunk;
			},
		});
		const stop = () => void handle.stop();
		signal.addEventListener("abort", stop, { once: true });
		try {
			const code = await handle.done;
			signal.throwIfAborted();
			const token = output.trim();
			if (code !== 0 || !/^[!-~]+$/u.test(token)) throw new GithubReadError();
			return token;
		} finally {
			signal.removeEventListener("abort", stop);
			await handle.stop();
		}
	}

	private async api(path: string, signal: AbortSignal): Promise<Response> {
		const now = this.now().getTime();
		if (this.nextRequestAt > now) throw new GithubReadError(true, this.nextRequestAt - now);
		const token = await this.token(signal);
		const response = await this.request(`https://api.github.com/${path}`, {
			headers: {
				Authorization: `Bearer ${token}`,
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
			},
			redirect: "manual",
			signal,
		});
		const receivedAt = this.now().getTime();
		const retry = response.headers.get("retry-after");
		const reset =
			response.headers.get("x-ratelimit-remaining") === "0"
				? Number(response.headers.get("x-ratelimit-reset")) * 1000
				: 0;
		const retryAt =
			retry === null ? 0 : /^\d+$/u.test(retry) ? receivedAt + Number(retry) * 1000 : Date.parse(retry);
		const limited =
			response.status === 429
			|| (response.status === 403
				&& (retry !== null
					|| response.headers.get("x-ratelimit-remaining") === "0"
					|| /(?:secondary rate limit|rate limit exceeded)/iu.test(await this.body(response, 8192, true))));
		this.nextRequestAt = Math.max(
			reset || 0,
			retryAt || 0,
			limited ? receivedAt + (retryAt > receivedAt || reset > receivedAt ? 0 : 60_000) : 0,
		);
		if (!response.ok) {
			if (!response.bodyUsed) await response.body?.cancel();
			if (response.status !== 302)
				throw new GithubReadError(
					limited || response.status >= 500 || response.status === 408,
					Math.max(0, this.nextRequestAt - receivedAt),
				);
		}
		return response;
	}

	private async body(response: Response, limit: number, truncate = false): Promise<string> {
		const reader = response.body?.getReader();
		if (!reader) return "";
		const decoder = new TextDecoder();
		let result = "";
		let remaining = limit;
		try {
			for (;;) {
				const { done, value } = await reader.read();
				if (done) return result + decoder.decode();
				if (value.length > remaining) {
					if (!truncate) throw new GithubReadError();
					return result + decoder.decode(value.subarray(0, remaining));
				}
				result += decoder.decode(value, { stream: true });
				remaining -= value.length;
			}
		} finally {
			await reader.cancel();
		}
	}
}

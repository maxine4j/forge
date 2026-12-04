import type { ISleep } from "@forge/backend-infrastructure/sleep";

import type { IAccountProcess } from "../accounts/account-process.ts";
import { PipelineError } from "./errors.ts";

export interface IGithubActionsAccess {
	check(repository: string): Promise<void>;
}

export class GithubActionsAccess implements IGithubActionsAccess {
	constructor(
		private readonly processes: Pick<IAccountProcess, "spawn">,
		private readonly sleep: ISleep,
		private readonly deadlineMs = 15_000,
	) {}

	async check(repository: string): Promise<void> {
		const endpoint = `repos/${repository}`;
		await this.read(endpoint, "The linked GitHub account could not read the configured repository.");
		await this.read(
			`${endpoint}/actions/runs?per_page=1`,
			"The linked GitHub account could not read Actions runs in the configured repository.",
		);
	}

	private async read(endpoint: string, failure: string): Promise<void> {
		try {
			const handle = this.processes.spawn({
				program: "github",
				arguments: ["api", "--hostname", "github.com", "--method", "GET", "--silent", endpoint],
				expectedExitCodes: [1, 4],
				outputLimit: 65_536,
				onOutput: () => {},
			});
			const timer = new AbortController();
			try {
				const code = await Promise.race([
					handle.done,
					this.sleep(this.deadlineMs, timer.signal).then(() => -1),
				]);
				if (code !== 0) throw new Error("GitHub API request failed");
			} finally {
				timer.abort();
				await handle.stop();
			}
		} catch {
			throw new PipelineError("github-actions-unavailable", failure);
		}
	}
}

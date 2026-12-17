import type { AtomicFileWriter } from "@forge/backend-infrastructure/file";
import type { GitIdentity } from "@forge/contracts/settings";

export interface IGitSystemConfig {
	/** Atomically replaces the included file. A failed write leaves the previous identity in effect. */
	publish(identity: GitIdentity | undefined): Promise<void>;
}

export class GitSystemConfig implements IGitSystemConfig {
	constructor(
		private readonly path: string,
		private readonly write: AtomicFileWriter,
	) {}

	async publish(identity: GitIdentity | undefined): Promise<void> {
		const data = identity
			? `[user]\n\tname = ${this.quote(identity.name)}\n\temail = ${this.quote(identity.email)}\n`
			: "";
		await this.write(this.path, data, { mode: 0o644, exactMode: true });
	}

	private quote(value: string): string {
		return `"${value.replace(/[\\"]/gu, "\\$&")}"`;
	}
}

export class PipelineError extends Error {
	constructor(
		readonly code:
			| "pipeline-invalid"
			| "pipeline-busy"
			| "pipeline-not-found"
			| "pipeline-unavailable"
			| "github-actions-unavailable"
			| "docker-unavailable",
		readonly detail?: string,
	) {
		super(code);
	}
}

export class GithubReadError extends Error {
	constructor(
		readonly transient = false,
		readonly retryAfterMs = 0,
	) {
		super("GitHub Actions request failed");
	}
}

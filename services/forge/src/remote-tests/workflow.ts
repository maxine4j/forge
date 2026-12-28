import { stringifyYaml } from "@forge/backend-infrastructure/yaml";

import type { RemoteTestOverlayFile } from "./snapshot.ts";

export function remoteTestLogFrame(jobId: string): string {
	if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/u.test(jobId)) throw new Error("Invalid remote test job ID.");
	return `forge-remote-test/${jobId}`;
}

export function renderRemoteTestWorkflow(jobId: string, command: string): RemoteTestOverlayFile {
	const frame = remoteTestLogFrame(jobId);
	if (!command.trim() || Buffer.byteLength(command) > 8192) {
		throw new Error("Remote test command must be nonblank and at most 8 KiB.");
	}
	const encoded = Buffer.from(command).toString("base64");
	// GitHub prints the step source before running it. Only the actual wrapper emits full frame lines.
	const run = `frame='${frame}'
read -r stop_token < /proc/sys/kernel/random/uuid
printf '::stop-commands::%s\\n' "$stop_token"
printf '%s begin\\n' "$frame"
set +e
{
  bash <(printf '%s' '${encoded}' | base64 --decode)
  command_status=$?
  printf '\\n'
  exit "$command_status"
} 2>&1 | sed -u "s|^|$frame output |"
statuses=("\${PIPESTATUS[@]}")
printf '::%s::\\n' "$stop_token"
if (( statuses[1] != 0 )); then
  exit 1
fi
printf '%s exit %s\\n' "$frame" "\${statuses[0]}"
exit "\${statuses[0]}"
`;
	return {
		path: `.github/workflows/forge-remote-tests-${jobId}.yml`,
		content: stringifyYaml({
			name: "Forge remote test",
			on: { push: { branches: [`forge-remote-tests/${jobId}`] } },
			permissions: { contents: "read" },
			jobs: {
				"remote-test": {
					"runs-on": "ubuntu-24.04",
					"timeout-minutes": 45,
					steps: [
						{
							uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
							with: { "persist-credentials": false },
						},
						{ name: "Run command", shell: "bash", run },
					],
				},
			},
		}),
	};
}

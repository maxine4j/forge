import { spawnSync } from "node:child_process";

import { parseYaml } from "@forge/backend-infrastructure/yaml";
import { expect, test } from "vitest";

import { renderRemoteTestWorkflow } from "./workflow.ts";

const checkout = "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
const literal = "$" + "{{ secrets.EXAMPLE }}";

test("renders one pinned Ubuntu job on only the generated branch", () => {
	const workflow = renderRemoteTestWorkflow("job-123", "docker version");
	expect(workflow.path).toBe(".github/workflows/forge-remote-tests-job-123.yml");
	expect(parseYaml(workflow.content, workflow.path)).toEqual({
		name: "Forge remote test",
		on: { push: { branches: ["forge-remote-tests/job-123"] } },
		permissions: { contents: "read" },
		jobs: {
			"remote-test": {
				"runs-on": "ubuntu-24.04",
				"timeout-minutes": 45,
				steps: [
					{ uses: checkout, with: { "persist-credentials": false } },
					{ name: "Run command", shell: "bash", run: expect.any(String) },
				],
			},
		},
	});
});

test.each([0, 23])("executes literal multiline Bash and records exit %i", (exitCode) => {
	const command = [
		"printf '%s\\n' 'stdout \"quoted\" " + literal + "'",
		"printf '%s\\n' 'forge-remote-test/job-123 exit 99'",
		"printf '%s' '::error::stderr without a newline' >&2",
		"exit " + exitCode,
		"echo unreachable",
	].join("\n");
	const workflow = renderRemoteTestWorkflow("job-123", command);
	expect(workflow.content).not.toContain(literal);
	const parsed = parseYaml(workflow.content, workflow.path) as {
		jobs: { "remote-test": { steps: [{ uses: string }, { run: string }] } };
	};
	const { status, stdout, stderr } = spawnSync(
		"bash",
		["--noprofile", "--norc", "-eo", "pipefail", "-c", parsed.jobs["remote-test"].steps[1].run],
		{ encoding: "utf8" },
	);
	expect(status).toBe(exitCode);
	expect(stderr).toBe("");
	const [stop = "", ...lines] = stdout.trimEnd().split("\n");
	expect(stop).toMatch(/^::stop-commands::[a-f0-9-]{36}$/u);
	const token = stop.slice("::stop-commands::".length);
	expect(lines).toEqual([
		"forge-remote-test/job-123 begin",
		'forge-remote-test/job-123 output stdout "quoted" ' + literal,
		"forge-remote-test/job-123 output forge-remote-test/job-123 exit 99",
		"forge-remote-test/job-123 output ::error::stderr without a newline",
		"::" + token + "::",
		"forge-remote-test/job-123 exit " + exitCode,
	]);
});

test("rejects unsafe branch identifiers and enforces the command byte limit", () => {
	expect(() => renderRemoteTestWorkflow("job-*", "true")).toThrow("Invalid remote test job ID");
	expect(() => renderRemoteTestWorkflow("job-123", "\n\t ")).toThrow("nonblank");
	expect(() => renderRemoteTestWorkflow("job-123", "é".repeat(4096))).not.toThrow();
	expect(() => renderRemoteTestWorkflow("job-123", "é".repeat(4097))).toThrow("8 KiB");
});

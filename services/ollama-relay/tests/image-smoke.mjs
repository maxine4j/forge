import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";

import { sleep } from "@forge/backend-infrastructure/sleep";

const image = "forge-ollama-relay:dev";
const name = `forge-relay-smoke-${randomUUID()}`;
const token = "fixture-ollama-relay-token-1234567890";
const docker = (...args) =>
	execFileSync("docker", args, { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] }).trim();
const node = (...args) => docker("exec", name, "node", ...args);
const evaluate = (code) => node("--input-type=module", "-e", code);

try {
	docker(
		"run",
		"--detach",
		"--platform",
		"linux/amd64",
		"--network",
		"none",
		"--cpus",
		"0.5",
		"--memory",
		"192m",
		"--name",
		name,
		"-e",
		`OLLAMA_RELAY_TOKEN=${token}`,
		image,
	);
	assert.equal(docker("exec", name, "id", "-u"), "1000");
	const deadline = Date.now() + 10_000;
	while (true) {
		try {
			assert.equal(evaluate("console.log((await fetch('http://127.0.0.1:8080/health')).status)"), "200");
			break;
		} catch (error) {
			if (Date.now() >= deadline) throw error;
			await sleep(100);
		}
	}
	const workerSession = fileURLToPath(new URL("../../ollama-client/dist/worker-session.js", import.meta.url));
	docker("cp", workerSession, `${name}:/app/dist/worker-session.js`);
	docker("exec", "--user", "root", name, "chmod", "0644", "/app/dist/worker-session.js");
	evaluate(`
		import assert from "node:assert/strict";
		import { once } from "node:events";
		import { readFileSync } from "node:fs";
		import WebSocket from "ws";
		import { WorkerSession } from "./dist/worker-session.js";
		const request = (port, body = '{"stream":true}', path = "/smoke-cpu/openai/v1/responses") => fetch(\`http://127.0.0.1:\${port}\${path}\`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body,
			signal: AbortSignal.timeout(10000),
		});
		assert.equal((await request(8080)).status, 404);
		assert.equal((await request(8081)).status, 404);
		assert.equal((await fetch('http://127.0.0.1:8081/v1/models')).status, 404);
		assert.equal((await fetch('http://127.0.0.1:8080/providers')).status, 404);
		const relayBuild = JSON.parse(readFileSync("./dist/build-info.json", "utf8"));
		const expectedSha = ${JSON.stringify(process.env.EXPECTED_RELAY_BUILD_SHA ?? null)};
		if (expectedSha) assert.equal(relayBuild.commitSha, expectedSha);
		assert.deepEqual(await (await fetch('http://127.0.0.1:8081/providers')).json(), { relayBuild, providers: [] });
		const named = new WebSocket("ws://127.0.0.1:8080/pair", { headers: { Authorization: "Bearer " + process.env.OLLAMA_RELAY_TOKEN, "X-Forge-Worker-Id": "smoke-gpu" } });
		await once(named, "open");
		named.send(JSON.stringify({ type: "telemetry", ready: true, contextWindow: 32768, concurrency: 1, hostMemory: null, loadedModels: null, gpus: [] }));
		const deadline = Date.now() + 5000;
		while (true) {
			const inventory = await (await fetch('http://127.0.0.1:8081/providers')).json();
			if (inventory.providers[0]?.contextWindow === 32768) {
				assert.deepEqual(inventory.providers, [{ workerId: "smoke-gpu", contextWindow: 32768, concurrency: 1 }]);
				break;
			}
			if (Date.now() >= deadline) throw new Error("Named telemetry did not arrive");
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
		const rejected = (headers) => new Promise((resolve, reject) => {
			const socket = new WebSocket("ws://127.0.0.1:8080/pair", { headers });
			socket.once("unexpected-response", (_request, response) => { response.resume(); resolve(response); });
			socket.once("error", reject);
		});
		for (let i = 0; i < 5; i++) assert.equal((await rejected({ "X-Forwarded-For": "192.0.2.1" })).statusCode, 401);
		const blocked = await rejected({ "X-Forwarded-For": "192.0.2.1", Authorization: "Bearer " + process.env.OLLAMA_RELAY_TOKEN });
		assert.equal(blocked.statusCode, 429);
		assert.ok(Number(blocked.headers["retry-after"]) > 0);
		assert.equal((await rejected({ Authorization: "Bearer " + process.env.OLLAMA_RELAY_TOKEN, "X-Forwarded-For": "203.0.113.9" })).statusCode, 400);
		const worker = new WebSocket("ws://127.0.0.1:8080/pair", {
			headers: { Authorization: "Bearer " + process.env.OLLAMA_RELAY_TOKEN, "X-Forge-Worker-Id": "smoke-cpu" },
		});
		const body = 'data: {"type":"response.completed"}\\n\\n';
		const limit = 16 * 1024 * 1024;
		const large = '{"input":"' + "a".repeat(limit - 12) + '"}';
		const bothStarted = Promise.withResolvers();
		const release = Promise.withResolvers();
		let largeRequests = 0;
		const fixture = {
			infer: async (input) => {
				if (input.length === limit) {
					if (++largeRequests === 2) bothStarted.resolve();
					await release.promise;
					return new Response(String(input.length));
				}
				assert.equal(input.toString(), '{"stream":true}');
				return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
			},
		};
		new WorkerSession(worker, fixture);
		new WorkerSession(named, fixture);
		try {
			await once(worker, "open");
			const response = await request(8081);
			assert.equal(response.status, 200);
			assert.equal(response.headers.get("content-type"), "text/event-stream");
			assert.equal(await response.text(), body);
			assert.equal(Buffer.byteLength(large), limit);
			// Both workers hold their full request bodies against the shared byte budget.
			const accepted = Promise.all([request(8081, large), request(8081, large, "/smoke-gpu/openai/v1/responses")]);
			await Promise.race([bothStarted.promise, accepted.then(() => assert.fail("Large requests settled before release"))]);
			const rejectedUpload = await request(8081);
			assert.equal(rejectedUpload.status, 429);
			assert.equal((await rejectedUpload.json()).error.message, "Inference request byte budget exceeded");
			release.resolve();
			for (const result of await accepted) {
				assert.equal(result.status, 200);
				assert.equal(await result.text(), String(limit));
			}
		} finally {
			release.resolve();
			worker.terminate();
			named.terminate();
		}
	`);
	docker("stop", "--time", "5", name);
	assert.equal(docker("inspect", "--format", "{{.State.ExitCode}}", name), "0");
} finally {
	docker("rm", "--force", name);
}

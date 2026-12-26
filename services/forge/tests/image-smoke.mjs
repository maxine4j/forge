import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { mkdir, writeFile } from "@forge/backend-infrastructure/file";

import { pipelineSmoke } from "./pipeline-image-smoke.mjs";

// Tests only: inspect the real, built container through Docker, without publishing HTTP ports.
const image = process.env.FORGE_IMAGE ?? "forge:dev";
const name = `forge-smoke-${randomUUID()}`;
const volume = `${name}-data`;
const dindVolume = `${name}-dind`;
const hostSentinel = `${name}-host-sentinel`;
const docker = (...args) =>
	execFileSync(
		"docker",
		args[0] === "exec"
			? ["exec", "--user", "agent", ...args.slice(1)]
			: args[0] === "run"
				? ["run", "--privileged", ...args.slice(1)]
				: args,
		{ encoding: "utf8", timeout: 180_000, stdio: ["ignore", "pipe", "pipe"] },
	).trim();
const execute = (code) => docker("exec", name, "node", "--input-type=module", "-e", code);
const request = (path, options = {}) =>
	JSON.parse(
		execute(
			`const r = await fetch(${JSON.stringify(`http://127.0.0.1:8080${path}`)}, ${JSON.stringify(options)}); console.log(JSON.stringify({status:r.status, type:r.headers.get('content-type'), csp:r.headers.get('content-security-policy'), cache:r.headers.get('cache-control'), body:await r.text()}));`,
		),
	);
const headers = { "x-webauth-user": "owner", origin: "https://forge.example.test", "content-type": "application/json" };
const waitFor = async (probe) => {
	const deadline = Date.now() + 30_000;
	let error;
	while (Date.now() < deadline) {
		try {
			return await probe();
		} catch (cause) {
			error = cause;
			await pause(100);
		}
	}
	throw error;
};
const env = ["-e", "FORGE_OWNER=owner", "-e", "FORGE_ORIGIN=https://forge.example.test"];

function startSmokeContainer() {
	const imagePath = JSON.parse(docker("image", "inspect", "--format", "{{json .Config.Env}}", image)).find((entry) =>
		entry.startsWith("PATH="),
	);
	assert.ok(imagePath, "Image must define PATH");
	docker(
		"run",
		"-d",
		"--name",
		name,
		"--mount",
		`type=volume,source=${volume},target=/data`,
		"--mount",
		`type=volume,source=${dindVolume},target=/var/lib/forge-dind`,
		"--mount",
		`type=bind,source=${fileURLToPath(new URL("fixtures/image-bin/gh", import.meta.url))},target=/forge-smoke-bin/gh,readonly`,
		...env,
		"-e",
		`PATH=/forge-smoke-bin:${imagePath.slice("PATH=".length)}`,
		image,
	);
}

async function previewSmoke(projectId) {
	const fixture = spawn(
		"docker",
		[
			"exec",
			"-i",
			"--user",
			"agent",
			name,
			"node",
			"--input-type=module",
			"-e",
			`
			import { createServer } from 'node:http';
			const update = Promise.withResolvers();
			let sequence = 0;
			const server = createServer(async (request, response) => {
				switch (request.url) {
					case '/page':
						response.writeHead(200, {'content-type': 'text/html'}).end(
							'<!doctype html><body style="background:red"><script>' +
							'fetch("/update").then(() => { document.body.style.background = "blue"; });' +
							'</script>',
						);
						return;
					case '/update':
						await update.promise;
						response.writeHead(204).end();
						return;
					case '/advance':
						update.resolve();
						response.writeHead(204).end();
						return;
					case '/v1/models':
						response.writeHead(200, {'content-type': 'application/json'}).end(
							JSON.stringify({data: [{id: 'fixture'}]}),
						);
						return;
					case '/v1/responses':
						break;
					default:
						response.writeHead(404).end();
						return;
				}
				let body = '';
				for await (const chunk of request.setEncoding('utf8')) body += chunk;
				const id = 'fixture-' + ++sequence;
				const input = JSON.parse(body);
				const item = input.input.some((entry) => entry.call_id === 'preview-smoke')
					? {
						id: 'msg-' + id,
						type: 'message',
						role: 'assistant',
						content: [{type: 'output_text', text: 'Preview requested'}],
					}
					: {
						id: 'fc-' + id,
						type: 'function_call',
						namespace: 'mcp__forge_web_preview',
						name: 'open_web_page',
						call_id: 'preview-smoke',
						arguments: JSON.stringify({url: 'http://127.0.0.1:' + server.address().port + '/page'}),
						status: 'completed',
					};
				response.writeHead(200, {'content-type': 'text/event-stream'});
				for (const event of [
					{type: 'response.created', response: {id}},
					{type: 'response.output_item.done', output_index: 0, item},
					{type: 'response.completed', response: {
						id, status: 'completed', output: [item],
						usage: {input_tokens: 1, output_tokens: 1, total_tokens: 2},
					}},
				]) response.write('event: ' + event.type + '\\ndata: ' + JSON.stringify(event) + '\\n\\n');
				response.end();
			});
			server.listen(0, '127.0.0.1', () => console.log(server.address().port));
			process.stdin.resume();
			process.stdin.once('end', () => {
				server.close();
				server.closeAllConnections();
			});
		`,
		],
		{ stdio: ["pipe", "pipe", "inherit"] },
	);
	const closed = once(fixture, "close");
	const signal = AbortSignal.timeout(45_000);
	const lines = createInterface({ input: fixture.stdout, signal });
	try {
		const port = Number((await lines[Symbol.asyncIterator]().next()).value);
		assert.ok(Number.isInteger(port) && port > 0, "Preview fixture did not start");
		const ip = docker("inspect", "--format", "{{.NetworkSettings.Networks.bridge.IPAddress}}", name);
		assert.ok(ip, "Forge must be reachable on the Docker host's bridge");
		await assert.rejects(fetch(`http://${ip}:${port}/page`, { signal: AbortSignal.timeout(2_000) }));
		const forge = `http://${ip}:8080`;
		const api = async (path, body) => {
			const response = await fetch(forge + path, {
				headers,
				signal,
				...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
			});
			const payload = await response.json();
			assert.equal(response.status, body ? 201 : 200, JSON.stringify(payload));
			return payload;
		};
		const provider = await api("/api/model-providers", {
			name: "Preview smoke fixture",
			kind: "ollama",
			endpoint: `http://127.0.0.1:${port}/v1`,
		});
		const chat = await api(`/api/projects/${projectId}/chats`, {
			text: "Show the image smoke fixture.",
			providerId: provider.id,
			model: "fixture",
		});
		const agentPath = `/api/agents/${chat.thread.id}`;
		await waitFor(async () =>
			assert.deepEqual((await api(agentPath)).preview, { revision: 1, status: "requested" }),
		);
		const preview = `${agentPath}/preview/1`;
		for (const path of ["/view", "/frames"]) {
			const denied = await fetch(forge + preview + path, { signal });
			assert.equal(denied.status, 403);
			await denied.body?.cancel();
		}
		const viewer = await fetch(forge + preview + "/view", { headers, signal });
		assert.equal(viewer.status, 200);
		assert.match(viewer.headers.get("content-security-policy"), /sandbox allow-same-origin/u);
		const html = await viewer.text();
		const imageSource = /<img src="([^"]+)"/u.exec(html)?.[1];
		assert.equal(imageSource, "frames");
		assert.doesNotMatch(html, /127\.0\.0\.1|background:red/u);
		const stream = await fetch(new URL(imageSource, viewer.url), { headers, signal });
		assert.equal(stream.status, 200);
		assert.match(stream.headers.get("content-type"), /^multipart\/x-mixed-replace; boundary=forge-preview-frame$/u);
		const reader = stream.body.getReader();
		try {
			let pending = Buffer.alloc(0);
			const readFrame = async () => {
				while (true) {
					const headerEnd = pending.indexOf("\r\n\r\n");
					if (headerEnd !== -1) {
						const header = pending.subarray(0, headerEnd).toString();
						assert.match(header, /^--forge-preview-frame\r\nContent-Type: image\/jpeg\r\n/u);
						const length = Number(/Content-Length: (\d+)$/u.exec(header)?.[1]);
						assert.ok(Number.isInteger(length) && length > 4);
						const end = headerEnd + 4 + length;
						if (pending.length >= end + 2) {
							const jpeg = pending.subarray(headerEnd + 4, end);
							assert.equal(jpeg.readUInt16BE(0), 0xffd8);
							assert.equal(jpeg.readUInt16BE(length - 2), 0xffd9);
							assert.equal(pending.subarray(end, end + 2).toString(), "\r\n");
							pending = pending.subarray(end + 2);
							return jpeg;
						}
					}
					const chunk = await reader.read();
					if (chunk.done) {
						const { preview } = await api(agentPath);
						assert.fail(
							`Preview stream ended before a complete frame (status: ${preview?.status ?? "missing"})`,
						);
					}
					pending = Buffer.concat([pending, chunk.value]);
				}
			};
			const first = await readFrame();
			const processes = docker("exec", name, "ps", "-eo", "pid,uid,args");
			const chromium = processes
				.split("\n")
				.filter((line) => /^\s*\d+\s+1000\s+\/opt\/forge-playwright\//u.test(line));
			assert.ok(chromium.length > 0, "Expected the bundled Chromium running as agent");
			assert.match(chromium.join("\n"), /--no-sandbox/u);

			assert.equal(execute(`console.log((await fetch('http://127.0.0.1:${port}/advance')).status)`), "204");
			let changed = false;
			for (let i = 0; i < 10 && !changed; i++) changed = !first.equals(await readFrame());
			assert.ok(changed, "Expected the fixture's script to change the streamed JPEG");
			assert.deepEqual((await api(agentPath)).preview, { revision: 1, status: "streaming" });
		} finally {
			await reader.cancel();
		}
	} finally {
		lines.close();
		fixture.stdin.end();
		await closed;
	}
}

let normalLogs = "";
try {
	docker("volume", "create", volume);
	docker("volume", "create", dindVolume);
	docker("volume", "create", hostSentinel);
	const hostVolume = docker("volume", "inspect", hostSentinel);
	startSmokeContainer();
	await waitFor(() => assert.equal(request("/health").status, 200));
	const inspect = JSON.parse(docker("inspect", name))[0];
	assert.equal(inspect.Config.User, "root");
	assert.match(
		docker("exec", name, "ps", "-eo", "uid,args"),
		/1000\s+.*node (?:\/app\/services\/forge\/)?dist\/main\.js --container-git-config\s*$/m,
	);
	assert.equal(inspect.HostConfig.Privileged, true);
	assert.ok(!inspect.Config.Volumes || Object.keys(inspect.Config.Volumes).length === 0);
	assert.equal(docker("exec", name, "id", "-un"), "agent");
	for (const command of ["git", "gh", "python3", "go", "uv", "tini", "bash"])
		assert.ok(docker("exec", name, "/bin/bash", "-c", `command -v ${command}`));
	assert.match(docker("exec", name, "codex", "--version"), /0\.171\.0/);
	assert.equal(
		execute(`
		import assert from 'node:assert/strict';
		import { Client } from '@modelcontextprotocol/sdk/client/index.js';
		import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
		const transport = new StdioClientTransport({command:process.execPath,args:['/app/services/forge/dist/typescript-lsp/main.js','/opt/forge-lsp-fixture'],cwd:'/opt/forge-lsp-fixture'});
		const client = new Client({name:'forge-image-smoke',version:'1'});
		try {
			await client.connect(transport);
			assert.equal((await client.listTools()).tools.length,6);
			const hover = await client.callTool({name:'hover',arguments:{path:'index.ts',line:0,character:14}});
			assert.ok(!hover.isError,JSON.stringify(hover));
			assert.match(JSON.stringify(hover),/string/);
			const diagnostics = await client.callTool({name:'diagnostics',arguments:{path:'index.ts'}});
			assert.ok(!diagnostics.isError,JSON.stringify(diagnostics));
			assert.deepEqual(diagnostics.structuredContent.result,[]);
			console.log('typescript-lsp-ok');
		} finally { await client.close(); }
	`),
		"typescript-lsp-ok",
	);
	assert.equal(Object.keys(inspect.HostConfig.PortBindings ?? {}).length, 0);
	const nested = (...args) => docker("exec", name, "docker", "--host", "unix:///run/forge/docker.sock", ...args);
	const checkNestedStorage = () =>
		assert.equal(
			nested("info", "--format", "{{.Driver}} {{.DockerRootDir}}"),
			"overlay2 /var/lib/forge-dind/docker",
		);
	await waitFor(checkNestedStorage);
	assert.ok(inspect.Mounts.some((mount) => mount.Name === dindVolume && mount.Destination === "/var/lib/forge-dind"));
	assert.match(nested("compose", "version", "--short"), /2\.39\.4/);
	assert.match(nested("buildx", "version"), /v0\.28\.0/);
	assert.ok(!inspect.Mounts.some((mount) => mount.Destination.includes("docker.sock")));
	assert.equal(docker("exec", name, "stat", "-c", "%G %a", "/run/forge/docker.sock"), "agent 660");
	assert.doesNotMatch(docker("exec", name, "ps", "-eo", "args"), /--host[= ]tcp:/);
	const clean = async (path) => {
		const response = request(path, { method: "POST", headers });
		assert.equal(response.status, 202);
		const id = JSON.parse(response.body).id;
		await waitFor(() => {
			const operation = JSON.parse(request(`/api/board/docker/operations/${id}`, { headers }).body);
			assert.notEqual(operation.status, "running");
			assert.equal(operation.status, "completed", JSON.stringify(operation));
			return operation;
		});
	};
	// A real BuildKit build, Compose networking, and an actual worktree-shaped bind mount.
	execute(
		"import {mkdir,writeFile} from '@forge/backend-infrastructure/file'; await mkdir('/data/worktrees/docker-smoke',{recursive:true}); await writeFile('/data/worktrees/docker-smoke/Dockerfile','FROM busybox:1.37.0\\nRUN echo built > /built\\nCMD [\"sleep\",\"300\"]\\n'); await writeFile('/data/worktrees/docker-smoke/compose.yaml','services:\\n  first:\\n    image: forge-smoke:latest\\n    volumes:\\n      - shared:/shared\\n      - /data/worktrees/docker-smoke:/source\\n  second:\\n    image: forge-smoke:latest\\n    volumes:\\n      - shared:/shared\\nvolumes:\\n  shared: {}\\n');",
	);
	nested("build", "-t", "forge-smoke:latest", "/data/worktrees/docker-smoke");
	nested("tag", "forge-smoke:latest", "forge-smoke:second");
	const compose = (...args) =>
		nested("compose", "-p", "forge-smoke", "-f", "/data/worktrees/docker-smoke/compose.yaml", ...args);
	compose("up", "-d");
	const first = compose("ps", "-q", "first");
	const second = compose("ps", "-q", "second");
	assert.equal(nested("exec", first, "cat", "/built"), "built");
	assert.match(nested("exec", first, "cat", "/source/Dockerfile"), /FROM busybox/);
	assert.match(nested("exec", first, "ping", "-c", "1", "second"), /1 packets received/);
	await waitFor(() => {
		const state = JSON.parse(request("/api/board/docker", { headers }).body);
		assert.equal(state.available, true);
		assert.equal(state.containers.length, 2);
		assert.ok(state.containers.every((container) => container.stats && container.stats.processes !== "0"));
	});
	await clean(`/api/board/docker/containers/${first}/cleanup`);
	assert.equal(nested("inspect", "--format", "{{.State.Running}}", second), "true");
	assert.ok(nested("volume", "ls", "-q").includes("forge-smoke_shared"));
	assert.ok(nested("image", "ls", "--format", "{{.Repository}}:{{.Tag}}").includes("forge-smoke:second"));
	await clean(`/api/board/docker/containers/${second}/cleanup`);
	assert.ok(!nested("image", "ls", "--format", "{{.Repository}}").includes("forge-smoke"));
	nested("volume", "create", "unused-named");
	nested("create", "--name", "stopped-smoke", "busybox:1.37.0");
	await clean("/api/board/docker/cleanup");
	assert.equal(nested("ps", "-aq"), "");
	assert.equal(nested("volume", "ls", "-q"), "");
	assert.equal(nested("image", "ls", "-aq"), "");
	assert.match(
		execute(
			"import {readFile} from '@forge/backend-infrastructure/file'; console.log(await readFile('/data/worktrees/docker-smoke/Dockerfile'));",
		),
		/FROM busybox/,
	);
	const settings = {
		localCurrency: "AUD",
		monthlyPlanLocal: 30,
		planningInstructions: "Include rollout steps.",
		implementationInstructions: "Run focused tests.",
		reviewInstructions: "Flag blocking findings.",
		gitName: "Forge Test Developer",
		gitEmail: "forge@example.test",
	};
	const expectedSettings = { ...settings, ciProvider: { kind: "local-act" } };
	const assertGitIdentity = () => {
		for (const user of ["agent", "root"]) {
			assert.equal(
				docker("exec", "-u", user, name, "git", "config", "--system", "--includes", "--get", "user.name"),
				settings.gitName,
			);
			assert.match(
				docker(
					"exec",
					"-u",
					user,
					"-e",
					"HOME=/tmp/forge-test-home",
					name,
					"git",
					"var",
					"GIT_COMMITTER_IDENT",
				),
				/^Forge Test Developer <forge@example\.test> /u,
			);
		}
		assert.match(
			docker("exec", "-e", "HOME=/data", name, "git", "var", "GIT_AUTHOR_IDENT"),
			/^Forge Test Developer <forge@example\.test> /u,
		);
	};
	const savedSettings = request("/api/settings", { method: "PUT", headers, body: JSON.stringify(settings) });
	assert.equal(savedSettings.status, 200);
	assert.deepEqual(JSON.parse(savedSettings.body), expectedSettings);
	assertGitIdentity();
	// Match Codex's sanitized HOME/PATH and the reported Bash login-shell command.
	execute(
		"import {mkdir,writeFile} from '@forge/backend-infrastructure/file'; await mkdir('/tmp/forge-nvm-probe'); await writeFile('/tmp/forge-nvm-probe/.nvmrc','24.22.0\\n');",
	);
	assert.equal(
		docker(
			"exec",
			"-w",
			"/tmp/forge-nvm-probe",
			"-e",
			"HOME=/data",
			"-e",
			"PATH=/usr/local/bin:/usr/bin:/bin",
			name,
			"/bin/bash",
			"-lc",
			"nvm use >/dev/null && pwd",
		),
		"/tmp/forge-nvm-probe",
	);
	assert.equal(
		docker(
			"exec",
			"-w",
			"/tmp/forge-nvm-probe",
			"-e",
			"HOME=/data",
			name,
			"/bin/bash",
			"-lc",
			"nvm use >/dev/null && node --version && nvm --version",
		),
		"v24.22.0\n0.40.8",
	);
	assert.equal(request("/").status, 403);
	const html = request("/", { headers });
	assert.equal(html.type, "text/html; charset=utf-8");
	assert.equal(html.cache, "no-store");
	assert.match(html.csp, /default-src 'self'; img-src 'self' data:; style-src-elem 'self' 'unsafe-inline';/u);
	assert.match(html.csp, /frame-ancestors 'none'/u);
	assert.doesNotMatch(html.csp, /unsafe-eval|script-src[^;]*unsafe-inline/u);
	const asset = html.body.match(/src="(\/assets\/[^" ]+\.js)"/u)?.[1];
	assert.ok(asset);
	const bundle = request(asset, { headers });
	assert.equal(bundle.cache, "private, max-age=31536000, immutable");
	const about = request("/api/settings/about", { headers });
	assert.equal(about.status, 200);
	assert.equal(about.cache, "no-store");
	const build = JSON.parse(docker("exec", name, "cat", "/app/services/forge/dist/build-info.json"));
	assert.deepEqual(JSON.parse(about.body), {
		backend: build,
		relay: { status: "unconfigured", build: null, clients: [] },
	});
	assert.equal(build.codexCliVersion, "0.171.0");
	if (process.env.EXPECTED_FORGE_BUILD_SHA) assert.equal(build.commitSha, process.env.EXPECTED_FORGE_BUILD_SHA);
	if (build.commitSha)
		assert.ok(
			docker(
				"exec",
				name,
				"grep",
				"-rl",
				build.commitSha,
				"--include=*.js",
				"/app/services/forge-web/dist/assets",
			).length > 0,
		);
	assert.equal(request("/api/missing", { headers }).status, 404);
	assert.equal(
		request("/api/projects", {
			method: "POST",
			headers: { ...headers, origin: "https://other.test" },
			body: '{"name":"Denied"}',
		}).status,
		403,
	);
	const created = request("/api/projects", { method: "POST", headers, body: '{"name":"Persistent project"}' });
	assert.equal(created.status, 201);
	const project = JSON.parse(created.body);
	assert.equal(project.status, "ready");
	await pipelineSmoke({ docker, name, request, execute, headers, nested });
	await clean("/api/board/docker/cleanup");
	assert.deepEqual(JSON.parse(request("/api/model-providers", { headers }).body), []);
	const providerResponse = request("/api/model-providers", {
		method: "POST",
		headers,
		body: JSON.stringify({
			name: "Persistent Ollama",
			kind: "ollama",
			endpoint: "http://ollama.invalid/v1",
			comparisonModel: "gpt-5.4",
		}),
	});
	assert.equal(providerResponse.status, 201);
	const provider = JSON.parse(providerResponse.body);
	assert.deepEqual(JSON.parse(request("/api/task-agents", { headers }).body), []);
	const agentResponse = request("/api/task-agents", {
		method: "POST",
		headers,
		body: JSON.stringify({
			name: "Persistent agent",
			models: [{ providerId: provider.id, model: "local:latest" }],
		}),
	});
	assert.equal(agentResponse.status, 201);
	const agent = JSON.parse(agentResponse.body);
	assert.equal(agent.models[0].providerId, provider.id);
	assert.equal(agent.retired, false);
	const projectGit = (...args) =>
		docker("exec", name, "git", "--git-dir", `/data/repositories/${project.id}.git`, ...args);
	// New repositories start empty. Seed main before creating the review worktree.
	const emptyTree = projectGit("hash-object", "-t", "tree", "-w", "/dev/null");
	const initialCommit = projectGit("commit-tree", emptyTree, "-m", "Initial smoke commit");
	projectGit("update-ref", "refs/heads/main", initialCommit);
	assert.equal(
		projectGit("log", "-1", "--format=%an|%ae|%cn|%ce"),
		`${settings.gitName}|${settings.gitEmail}|${settings.gitName}|${settings.gitEmail}`,
	);
	assert.equal(request(`/api/projects/${project.id}/agents`, { headers }).status, 404);
	const createdEpic = request("/api/epics", {
		method: "POST",
		headers,
		body: JSON.stringify({ title: "Persistent epic", projectId: project.id }),
	});
	assert.equal(createdEpic.status, 201);
	const epic = JSON.parse(createdEpic.body);
	assert.equal(epic.id, "EPIC-1");
	assert.equal(epic.projectId, project.id);
	assert.equal(epic.complete, false);
	const createdTicket = request("/api/tickets", {
		method: "POST",
		headers,
		body: JSON.stringify({
			title: "Persistent ticket",
			description: "Simple scope",
			projectId: project.id,
			epicId: epic.id,
			executionSettings: { plannerAgentId: agent.id, implementerAgentId: agent.id },
		}),
	});
	assert.equal(createdTicket.status, 201);
	assert.equal(request(`/api/model-providers/${provider.id}`, { method: "DELETE", headers }).status, 204);
	assert.equal(request(`/api/task-agents/${agent.id}`, { method: "DELETE", headers }).status, 204);
	const ticket = JSON.parse(createdTicket.body);
	assert.equal(ticket.id, "TASK-1");
	assert.equal(ticket.projectId, project.id);
	assert.equal(ticket.status, "backlog");
	assert.equal(ticket.epicId, epic.id);
	assert.equal(JSON.parse(request(`/api/epics/${epic.id}`, { headers }).body).children[0].id, ticket.id);
	assert.equal(
		request(`/api/tickets/${ticket.id}/move`, { method: "POST", headers, body: JSON.stringify({ status: "done" }) })
			.status,
		409,
	);
	const workspaceResponse = request(`/api/projects/${project.id}/workspaces`, {
		method: "POST",
		headers,
		body: '{"name":"Terminal smoke"}',
	});
	assert.equal(workspaceResponse.status, 201);
	const workspace = JSON.parse(workspaceResponse.body);
	const file = request(`/api/workspaces/${workspace.id}/file`, {
		method: "POST",
		headers,
		body: JSON.stringify({ path: "review.ts", content: "export const reviewed = true;\n" }),
	});
	assert.equal(file.status, 201);
	assert.equal(
		request(`/api/workspaces/${workspace.id}/stage`, {
			method: "POST",
			headers,
			body: JSON.stringify({ paths: ["review.ts"] }),
		}).status,
		200,
	);
	const committed = request(`/api/workspaces/${workspace.id}/commit`, {
		method: "POST",
		headers,
		body: JSON.stringify({ message: "Add review file", expectedHead: workspace.head }),
	});
	assert.equal(committed.status, 200);
	const previewResponse = request(`/api/workspaces/${workspace.id}/pull-request-revision`, { headers });
	assert.equal(previewResponse.status, 200);
	const preview = JSON.parse(previewResponse.body);
	assert.equal(preview.hasChanges, true);
	const expected = { expectedHead: preview.revision.head, expectedBase: preview.revision.baseSha };
	const createdPr = request(`/api/projects/${project.id}/pull-requests`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			workspaceId: workspace.id,
			title: "Production review",
			body: "Image smoke",
			...expected,
		}),
	});
	assert.equal(createdPr.status, 201);
	const pr = JSON.parse(createdPr.body);
	const prDiff = request(`/api/pull-requests/${pr.id}/diff`, { headers });
	assert.equal(prDiff.status, 200);
	assert.match(JSON.parse(prDiff.body).diff.patch, /\+export const reviewed = true/u);
	const reviewed = request(`/api/pull-requests/${pr.id}/reviews`, {
		method: "POST",
		headers,
		body: JSON.stringify({ ...expected, decision: "approve", body: "Verified image" }),
	});
	assert.equal(reviewed.status, 200);
	assert.equal(JSON.parse(reviewed.body).approval, "approved");
	for (const status of ["closed", "open"])
		assert.equal(
			JSON.parse(
				request(`/api/pull-requests/${pr.id}`, {
					method: "PATCH",
					headers,
					body: JSON.stringify({ ...expected, status }),
				}).body,
			).status,
			status,
		);
	const terminalResponse = request(`/api/workspaces/${workspace.id}/terminal`, {
		method: "POST",
		headers,
		body: '{"cols":80,"rows":24}',
	});
	assert.equal(terminalResponse.status, 201);
	const terminal = JSON.parse(terminalResponse.body);
	assert.equal(terminal.status, "running");
	// Real production glibc addon, nonroot PTY and authenticated upgrade. Leave the shell
	// alive after detaching to exercise application shutdown below.
	const terminalProbe = [
		"printf 'PTY:%s USER:%s BASH:%s GIT:%s <%s>'",
		'ok "$(id -un)" "$BASH_VERSION"',
		'"$(git config --get user.name)" "$(git config --get user.email)"\r',
	].join(" ");
	assert.equal(
		execute(`
		import WebSocket from 'ws';
		const client = new WebSocket('ws://127.0.0.1:8080/api/terminals/${terminal.id}/socket?after=0', {headers:${JSON.stringify(headers)}});
		let output = '';
		await new Promise((resolve,reject) => {
			const timeout = setTimeout(()=>reject(Error('terminal smoke timed out')),5000);
			client.on('error',reject);
			client.on('message',bytes=>{
				const frame=JSON.parse(bytes.toString());
				if(frame.type==='status' && frame.session.status==='running') client.send(JSON.stringify({type:'input',data:${JSON.stringify(terminalProbe)}}));
				if(frame.type==='output') output+=frame.data;
				if(/PTY:ok USER:agent BASH:\\d+\\.\\d+/.test(output) && output.includes(${JSON.stringify(`GIT:${settings.gitName} <${settings.gitEmail}>`)})) { clearTimeout(timeout); client.terminate(); resolve(); }
			});
		});
		console.log('pty-ok');
	`),
		"pty-ok",
	);
	// Real Codex protocol and a controlled signed-out GitHub response.
	const accounts = JSON.parse(request("/api/accounts", { headers }).body);
	assert.equal(accounts.codex.connection, "available");
	assert.equal(accounts.github.connection, "available");
	assert.equal(accounts.github.account, undefined);
	assert.equal(accounts.codex.account, undefined);
	assert.match(docker("exec", name, "./node_modules/.bin/codex", "--version"), /0\.171\.0/);
	assert.match(docker("exec", name, "gh", "auth", "login", "--help"), /--insecure-storage/);
	execute(
		`import {stat,writeFile} from '@forge/backend-infrastructure/file'; for (const path of ['/data','/data/codex','/data/github']) { const s=await stat(path); if ((s.mode & 511)!==448 || s.uid!==1000) throw Error('unsafe data permissions'); } await writeFile('/data/codex/persistence-probe','test-only',{mode:384});`,
	);
	const orphan = execute(
		`import {spawn} from 'node:child_process'; const child=spawn(process.execPath,['-e','setTimeout(()=>{},100)'],{detached:true,stdio:'ignore'}); child.unref(); console.log(child.pid);`,
	);
	await waitFor(() =>
		assert.equal(
			execute(
				`import {lstat} from '@forge/backend-infrastructure/file'; console.log(await lstat('/proc/${orphan}').then(()=>false,()=>true));`,
			),
			"true",
		),
	);
	// Seed Docker state for this restart after the pipeline recovery probe has finished.
	nested("volume", "create", "restart-disposable");
	nested("run", "-d", "--name", "restart-workload", "busybox:1.37.0", "sleep", "300");
	docker("stop", "--time", "10", name);
	assert.equal(JSON.parse(docker("inspect", name))[0].State.ExitCode, 0);
	assert.doesNotMatch(docker("logs", name), /exited unsuccessfully|Forge shutting down|Codex disconnected/);
	docker("start", name);
	await waitFor(() => assert.equal(request("/health").status, 200));
	await waitFor(checkNestedStorage);
	assert.equal(nested("volume", "ls", "-q"), "");
	assert.equal(nested("ps", "-aq"), "");
	assert.equal(nested("image", "ls", "-aq"), "");
	assert.equal(docker("volume", "inspect", hostSentinel), hostVolume);
	assert.equal(JSON.parse(request(`/api/terminals/${terminal.id}`, { headers }).body).status, "closed");
	assert.equal(JSON.parse(request("/api/projects", { headers }).body)[0].id, project.id);
	assert.deepEqual(JSON.parse(request("/api/task-agents", { headers }).body), [{ ...agent, retired: true }]);
	assert.deepEqual(JSON.parse(request("/api/model-providers", { headers }).body), []);
	const persistedTicket = JSON.parse(request(`/api/tickets/${ticket.id}`, { headers }).body);
	assert.equal(persistedTicket.status, "backlog");
	assert.equal(persistedTicket.epicId, epic.id);
	assert.equal(persistedTicket.projectId, project.id);
	assert.deepEqual(persistedTicket.executionSettings, {
		plannerAgentId: agent.id,
		implementerAgentId: agent.id,
		permissions: "full-access",
	});
	const persistedEpic = JSON.parse(request(`/api/epics/${epic.id}`, { headers }).body);
	assert.equal(persistedEpic.total, 1);
	assert.equal(persistedEpic.projectId, project.id);
	const persistedPr = request(`/api/pull-requests/${pr.id}`, { headers });
	assert.equal(persistedPr.status, 200);
	assert.equal(JSON.parse(persistedPr.body).approval, "approved");
	assert.equal(JSON.parse(persistedPr.body).discussion[0].body, "Verified image");
	assert.equal(
		execute(
			`import {readFile} from '@forge/backend-infrastructure/file'; console.log(await readFile('/data/codex/persistence-probe'));`,
		),
		"test-only",
	);
	// A broken provider home cannot withhold project HTTP, and repair recovers without another restart.
	docker("stop", "--time", "10", name);
	docker(
		"run",
		"--rm",
		"--user",
		"agent",
		"--mount",
		`type=volume,source=${volume},target=/data`,
		image,
		"node",
		"--input-type=module",
		"-e",
		"import {rename,writeFile} from '@forge/backend-infrastructure/file';await rename('/data/github','/data/github-backup');await writeFile('/data/github','test-only broken home');",
	);
	normalLogs = docker("logs", name);
	docker("rm", name);
	startSmokeContainer();
	await waitFor(() => assert.equal(request("/health").status, 200));
	assert.deepEqual(JSON.parse(request("/api/settings", { headers }).body), expectedSettings);
	assert.equal(
		execute(
			"import {readFile} from '@forge/backend-infrastructure/file'; console.log(await readFile('/data/codex/persistence-probe'));",
		),
		"test-only",
	);
	await waitFor(() => assert.equal(nested("ps", "-aq"), ""));
	assert.equal(nested("image", "ls", "-aq"), "");
	assert.equal(request("/health").status, 200);
	assertGitIdentity();
	assert.equal(JSON.parse(request("/api/projects", { headers }).body)[0].id, project.id);
	assert.equal(JSON.parse(request("/api/accounts", { headers }).body).github.connection, "unavailable");
	execute(
		"import {rm,rename} from '@forge/backend-infrastructure/file';await rm('/data/github');await rename('/data/github-backup','/data/github');",
	);
	assert.equal(JSON.parse(request("/api/accounts", { headers }).body).github.connection, "available");
	await previewSmoke(project.id);
	// The confirmed Settings → Disk usage reset performs the same guarded full nested reset as a
	// ticket reaching Done. Seed an image, a running container, a data-bearing volume and build
	// cache, then verify the measured reclaim, the replaced daemon and complete removal.
	const settingsResetDaemonId = nested("info", "--format", "{{.ID}}");
	assert.equal(
		execute(
			"import {writeFile} from '@forge/backend-infrastructure/file'; await writeFile('/data/settings-reset-sentinel.txt','keep me byte-for-byte\\n');",
		),
		"",
	);
	nested("volume", "create", "settings-reset-volume");
	nested(
		"run",
		"--rm",
		"-v",
		"settings-reset-volume:/payload",
		"busybox:1.37.0",
		"sh",
		"-c",
		"dd if=/dev/zero of=/payload/fixture.bin bs=1048576 count=32",
	);
	nested("run", "-d", "--name", "settings-reset-workload", "busybox:1.37.0", "sleep", "300");
	nested("build", "-t", "settings-reset:cache", "/data/worktrees/docker-smoke");
	const settingsResetResponse = request("/api/settings/disk-usage/docker-reset", {
		method: "POST",
		headers,
		body: "{}",
	});
	assert.equal(settingsResetResponse.status, 202);
	const settingsResetOperation = JSON.parse(settingsResetResponse.body);
	assert.equal(settingsResetOperation.target, "reset");
	assert.equal(settingsResetOperation.status, "running");
	// The supervisor stops the retired daemon, wipes the nested storage and readiness-checks the
	// replacement; allow generous time for that cycle under load.
	let settingsReset;
	const settingsResetDeadline = Date.now() + 180_000;
	while (!settingsReset && Date.now() < settingsResetDeadline) {
		try {
			const current = JSON.parse(
				request(`/api/board/docker/operations/${settingsResetOperation.id}`, { headers }).body,
			);
			if (current.status !== "running") {
				assert.equal(current.status, "completed", JSON.stringify(current));
				settingsReset = current;
			}
		} catch {
			// Tolerate transient request failures while the nested daemon cycles; the deadline decides.
		}
		if (!settingsReset) await pause(250);
	}
	assert.ok(settingsReset, "the settings reset operation must settle");
	assert.deepEqual(settingsReset.failures, []);
	assert.ok(settingsReset.reclaimedBytes > 0, "the reset must report measured reclaimed bytes");
	// The replacement daemon accepts commands, every seeded nested resource is gone, and Forge,
	// /data and the host Docker sentinel survive.
	assert.notEqual(nested("info", "--format", "{{.ID}}"), settingsResetDaemonId);
	checkNestedStorage();
	assert.equal(request("/health").status, 200);
	assert.equal(JSON.parse(request("/api/board/docker", { headers }).body).available, true);
	assert.equal(nested("ps", "-aq"), "");
	assert.equal(nested("volume", "ls", "-q"), "");
	assert.equal(nested("image", "ls", "-aq"), "");
	assert.equal(nested("run", "--rm", "busybox:1.37.0", "echo", "reset-complete"), "reset-complete");
	assert.equal(
		execute(
			"import {readFile} from '@forge/backend-infrastructure/file'; console.log(await readFile('/data/settings-reset-sentinel.txt'));",
		),
		"keep me byte-for-byte",
	);
	assert.equal(
		execute(
			"import {readFile} from '@forge/backend-infrastructure/file'; console.log(await readFile('/data/codex/persistence-probe'));",
		),
		"test-only",
	);
	assert.equal(docker("volume", "inspect", hostSentinel), hostVolume);
	// A committed Done transition resets the shared nested daemon: the previous daemon is
	// replaced, every seeded workload disappears and Forge stays healthy throughout.
	const doneResetDaemonId = nested("info", "--format", "{{.ID}}");
	assert.equal(
		execute(
			"import {writeFile} from '@forge/backend-infrastructure/file'; await writeFile('/data/done-reset-sentinel.txt','keep me byte-for-byte\\n');",
		),
		"",
	);
	nested("volume", "create", "done-reset-volume");
	nested("network", "create", "done-reset-network");
	nested("run", "-d", "--name", "done-reset-workload", "busybox:1.37.0", "sleep", "300");
	assert.equal(nested("exec", "done-reset-workload", "true"), "");
	const doneResetTicket = JSON.parse(
		request("/api/tickets", {
			method: "POST",
			headers,
			body: JSON.stringify({
				title: "Done reset ticket",
				description: "Merge resets nested Docker",
				projectId: project.id,
			}),
		}).body,
	);
	assert.match(doneResetTicket.id, /^TASK-\d+$/u);
	const doneResetWorkspace = JSON.parse(
		request(`/api/projects/${project.id}/workspaces`, {
			method: "POST",
			headers,
			body: `{"name":"${doneResetTicket.id}"}`,
		}).body,
	);
	assert.equal(
		request(`/api/workspaces/${doneResetWorkspace.id}/file`, {
			method: "POST",
			headers,
			body: JSON.stringify({ path: "merged.ts", content: "export const merged = true;\n" }),
		}).status,
		201,
	);
	assert.equal(
		request(`/api/workspaces/${doneResetWorkspace.id}/stage`, {
			method: "POST",
			headers,
			body: JSON.stringify({ paths: ["merged.ts"] }),
		}).status,
		200,
	);
	assert.equal(
		request(`/api/workspaces/${doneResetWorkspace.id}/commit`, {
			method: "POST",
			headers,
			body: JSON.stringify({ message: "Done reset commit", expectedHead: doneResetWorkspace.head }),
		}).status,
		200,
	);
	// Seed the workflow in progress through the real store, mirroring the scheduler's write.
	assert.equal(
		execute(`
		import {Worker} from 'node:worker_threads';
		import {SqliteDatabase} from '/app/services/forge/dist/database/sqlite-database.js';
		import {TicketWorkflowStore} from '/app/services/forge/dist/tickets/ticket-workflow-store.js';
		const db = new SqliteDatabase('/data/forge.sqlite', (url, path) => new Worker(url, { workerData: { path }, execArgv: [] }));
		await db.initialize();
		const store = new TicketWorkflowStore(db);
		await store.save(
			{ ticketId: ${JSON.stringify(doneResetTicket.id)}, phase: "implementation", state: "uncertain", mergeAttempts: 0, workspaceId: ${JSON.stringify(doneResetWorkspace.id)} },
			{ status: "in-progress" },
		);
		await db.close();
	`),
		"",
	);
	const doneResetMerge = request(`/api/tickets/${doneResetTicket.id}/merge-into-main`, {
		method: "POST",
		headers,
		body: "{}",
	});
	assert.equal(doneResetMerge.status, 200);
	assert.equal(JSON.parse(doneResetMerge.body).workflow.state, "idle");
	assert.equal(JSON.parse(request(`/api/tickets/${doneResetTicket.id}`, { headers }).body).status, "done");
	// The committed transition replaces the daemon while Forge keeps serving.
	await waitFor(() => assert.notEqual(nested("info", "--format", "{{.ID}}"), doneResetDaemonId));
	checkNestedStorage();
	assert.equal(request("/health").status, 200);
	assert.equal(JSON.parse(request("/api/board/docker", { headers }).body).available, true);
	assert.equal(nested("ps", "-aq"), "");
	assert.equal(nested("volume", "ls", "-q"), "");
	assert.equal(nested("network", "ls", "--format", "{{.Name}}").split("\n").includes("done-reset-network"), false);
	assert.equal(nested("image", "ls", "-aq"), "");
	// The replacement daemon accepts new work while /data and host Docker resources survive.
	assert.equal(nested("run", "--rm", "busybox:1.37.0", "echo", "reset-complete"), "reset-complete");
	assert.equal(
		execute(
			"import {readFile} from '@forge/backend-infrastructure/file'; console.log(await readFile('/data/done-reset-sentinel.txt'));",
		),
		"keep me byte-for-byte",
	);
	assert.equal(
		execute(
			"import {readFile} from '@forge/backend-infrastructure/file'; console.log(await readFile('/data/codex/persistence-probe'));",
		),
		"test-only",
	);
	assert.equal(JSON.parse(request("/api/accounts", { headers }).body).github.connection, "available");
	assert.equal(docker("volume", "inspect", hostSentinel), hostVolume);
	assert.ok(docker("image", "inspect", "--format", "{{.Id}}", image));
	docker("exec", "-u", "root", name, "pkill", "-TERM", "-x", "dockerd");
	await waitFor(() => assert.equal(JSON.parse(request("/api/board/docker", { headers }).body).available, false));
	assert.equal(request("/api/board/settings", { headers }).status, 200);
	assert.equal(request("/health").status, 200);
	// Real HTTP/SQLite/lifecycle with a controlled remote-Git CLI peer; no external import or TLS bypass.
	docker("stop", "--time", "10", name);
	normalLogs += `\n${docker("logs", name)}`;
	docker("rm", name);
	docker(
		"run",
		"-d",
		"--user",
		"agent",
		"--name",
		name,
		"--mount",
		`type=volume,source=${volume},target=/data`,
		"--mount",
		`type=bind,source=${fileURLToPath(new URL("fixtures", import.meta.url))},target=/fixtures,readonly`,
		...env,
		"-e",
		"FORGE_IMPORT_HOSTS=example.com",
		image,
		"node",
		"/fixtures/import-bootstrap.mjs",
	);
	await waitFor(() => assert.equal(request("/health").status, 200));
	const pendingRequest = spawn(
		"docker",
		[
			"exec",
			name,
			"node",
			"--input-type=module",
			"-e",
			`const r=await fetch('http://127.0.0.1:8080/api/projects',${JSON.stringify({ method: "POST", headers, body: JSON.stringify({ name: "Cancelled import", source: "https://example.com/repository.git" }) })}); console.log(r.status);`,
		],
		{ stdio: "ignore" },
	);
	const requestClosed = once(pendingRequest, "close");
	await waitFor(() =>
		assert.equal(
			execute(
				"import {readFile} from '@forge/backend-infrastructure/file';if(!await readFile('/data/slow-git.json'))process.exit(1);console.log('ready');",
			),
			"ready",
		),
	);
	docker("stop", "--time", "10", name);
	await requestClosed;
	assert.equal(JSON.parse(docker("inspect", name))[0].State.ExitCode, 0);
	docker("start", name);
	await waitFor(() => assert.equal(request("/health").status, 200));
	assert.equal(
		JSON.parse(request("/api/projects", { headers }).body).find((item) => item.name === "Cancelled import").status,
		"failed",
	);
	docker(
		"run",
		"--rm",
		"--user",
		"agent",
		...env,
		image,
		"node",
		"--input-type=module",
		"-e",
		"import {start} from './dist/start.js';import {Lifecycle} from './dist/http/lifecycle.js';const lifecycle=new Lifecycle();const started=start(lifecycle);await lifecycle.shutdown();await started;",
	);
	// Fail after opening SQLite to prove partial-startup cleanup exits promptly.
	assert.throws(
		() => docker("run", "--rm", ...env, "--mount", "type=tmpfs,target=/app/services/forge-web/dist", image),
		(error) => error.status === 1,
	);
	// A real bind error follows the same fatal cleanup path.
	assert.throws(
		() =>
			docker(
				"run",
				"--rm",
				"--user",
				"agent",
				...env,
				image,
				"node",
				"--input-type=module",
				"-e",
				"import {createServer} from 'node:http';const server=createServer();server.listen(8080,'0.0.0.0',()=>import('./dist/main.js'));",
			),
		(error) => error.status === 1,
	);
	console.log(
		"Forge image smoke passed: private HTTP boundary, assets, Git/SQLite persistence, restricted nonroot data, nvm login-shell execution, real Codex account protocol, sandboxed web preview, gh flags, tini orphan reaping, confirmed settings and ticket Done nested resets, graceful signal and partial/fatal startup.",
	);
} catch (error) {
	console.error(docker("logs", name));
	throw error;
} finally {
	try {
		const directory = fileURLToPath(new URL("../../../artifacts/forge", import.meta.url));
		await mkdir(directory, { recursive: true });
		const architecture = docker("image", "inspect", "--format", "{{.Architecture}}", image);
		await writeFile(
			`${directory}/image-${architecture}.log`,
			`${docker("image", "inspect", "--format", "{{.Id}}", image)}\n${normalLogs}\n${docker("logs", name)}\n${docker("inspect", name)}`,
		);
	} finally {
		try {
			docker("rm", "-f", name);
		} finally {
			docker("volume", "rm", volume, dindVolume, hostSentinel);
		}
	}
}

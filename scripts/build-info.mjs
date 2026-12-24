import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);

function buildCommit() {
	const normalize = (value) => (/^[a-f\d]{40}$/i.test(value ?? "") ? value.toLowerCase() : null);
	const supplied = normalize(process.env.BUILD_SHA);
	if (supplied) return supplied;
	try {
		const cwd = fileURLToPath(root).replace(/\/$/, "");
		const git = (...args) =>
			execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
		if (git("rev-parse", "--show-toplevel") === cwd) return normalize(git("rev-parse", "HEAD"));
	} catch {
		// Source archives and Docker build contexts can omit Git.
	}
	return null;
}

export function buildInfo(service) {
	const directory = new URL(`services/${service}/`, root);
	const manifest = JSON.parse(readFileSync(new URL("package.json", directory), "utf8"));
	return {
		commitSha: buildCommit(),
		packageVersion: manifest.version,
		...(service === "forge" ? { codexCliVersion: manifest.dependencies["@openai/codex"] } : {}),
	};
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	const service = process.argv[2];
	writeFileSync(new URL(`services/${service}/dist/build-info.json`, root), JSON.stringify(buildInfo(service)) + "\n");
}

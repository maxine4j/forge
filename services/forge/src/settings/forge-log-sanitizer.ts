import { stripVTControlCharacters } from "node:util";

import type { ProcessLogLine } from "@forge/backend-infrastructure/logger";

const redacted = "[REDACTED]";
const omitted = "[Private diagnostic omitted]";
const privateKeyStart = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i;
const privateKeyEnd = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/i;
const sensitiveKey =
	/authorization|cookie|password|passwd|passphrase|token|apikey|secret|privatekey|credential|usercode|signature|^(?:auth|pwd)$/i;
const urlCredentials = /\b([a-z][a-z\d+.-]*:\/\/)([^/\s"'<>]+)@/gi;
const authorization = /\b(?:Bearer|Basic)\s+([^\s,;"'<>]+)/gi;
const assignments =
	/((?<![\w.-])(?:[\w.-]*(?:password|passwd|passphrase|token|secret|credential|api[-_ ]?key|private[-_ ]?key|user[-_ ]?code|signature)[\w.-]*|pwd)(?:"|')?(?:\s*[:=]\s*|\s+))("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&"'<>]+)/gi;

function sanitizeText(text: string): string {
	return stripVTControlCharacters(text)
		.replace(
			/-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----|$)/gi,
			redacted,
		)
		.replace(urlCredentials, "$1[REDACTED]@")
		.replace(authorization, redacted)
		.replace(
			/(["']?(?:proxy[-_ ]?authorization|authorization|set[-_ ]?cookie|cookie)["']?\s*[:=]\s*)[^\r\n]*/gi,
			"$1[REDACTED]",
		)
		.replace(assignments, "$1[REDACTED]")
		.replace(/\b(?:github_pat_[\w]+|gh[pousr]_[\w]+|sk-[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, redacted);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const isSensitive = (key: string) => sensitiveKey.test(key.replace(/[^a-z]/gi, ""));

function collectSecrets(value: unknown, secrets: Set<string>, sensitive = false): void {
	if (typeof value === "string") {
		if (sensitive && value) {
			secrets.add(value);
			for (const [, part] of value.matchAll(/[=]([^\s;,]+)/g)) if (part) secrets.add(part);
		}
		for (const [, secret] of value.matchAll(authorization)) if (secret) secrets.add(secret);
		for (const [, label, secret] of value.matchAll(assignments)) {
			if (label && secret && /[:=]\s*$|^--/.test(label)) secrets.add(secret.replace(/^["']|["']$/g, ""));
		}
		for (const [, , userinfo] of value.matchAll(urlCredentials)) {
			if (!userinfo) continue;
			for (const part of userinfo.split(":")) {
				if (!part) continue;
				secrets.add(part);
				try {
					secrets.add(decodeURIComponent(part));
				} catch {
					// A malformed escape still has a literal form to redact.
				}
			}
		}
	} else if (Array.isArray(value)) {
		for (const item of value) collectSecrets(item, secrets, sensitive);
	} else if (isRecord(value)) {
		for (const [key, item] of Object.entries(value)) collectSecrets(item, secrets, sensitive || isSensitive(key));
	}
}

function redactValue(value: unknown, scrub: (text: string) => string): unknown {
	if (typeof value === "string") return scrub(value);
	if (Array.isArray(value)) return value.map((item) => redactValue(item, scrub));
	if (!isRecord(value)) return value;
	return Object.fromEntries(
		Object.entries(value).map(([key, item]) => [
			scrub(key),
			isSensitive(key) ? redacted : redactValue(item, scrub),
		]),
	);
}

/** One sanitizer per viewing lifetime. Only multiline private-key state is retained. */
export class ForgeLogSanitizer {
	private readonly privateKeys = new Set<ProcessLogLine["source"]>();

	sanitize({ source, line }: ProcessLogLine): string {
		const text = stripVTControlCharacters(line);
		if (this.privateKeys.has(source) || (privateKeyStart.test(text) && !privateKeyEnd.test(text))) {
			if (privateKeyEnd.test(text)) this.privateKeys.delete(source);
			else this.privateKeys.add(source);
			return omitted;
		}
		if (/First copy your one-time code:/i.test(text)) return omitted;

		let data: unknown;
		try {
			data = JSON.parse(text) as unknown;
		} catch {
			return sanitizeText(text);
		}
		try {
			const secrets = new Set<string>();
			collectSecrets(data, secrets);
			const literals = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length);
			const pattern = literals.length
				? new RegExp(literals.map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g")
				: undefined;
			const scrub = (value: string) => {
				const clean = sanitizeText(value);
				return pattern ? clean.replace(pattern, redacted) : clean;
			};
			if (isRecord(data)) {
				// These emitters can wrap CLI output or private provider request data.
				const privateDiagnostic = [
					"AccountProcess",
					"GithubAccountClient",
					"CodexAccountClient",
					"CodexConnection",
					"WebPushSender",
				].includes(String(data["component"]));
				for (const key of ["err", "error", "failure"]) {
					if (data[key] === undefined) continue;
					const diagnostic = JSON.stringify(data[key]);
					if (
						privateDiagnostic
						|| (data["component"] === "HttpApplication" && isRecord(data[key]) && "body" in data[key])
						|| /GitHub CLI diagnostics|Git command failed|GitError|GitOutputOverflowError|CodexRpcError|AccountProcessError/.test(
							diagnostic,
						)
					)
						data[key] = omitted;
				}
			}
			return JSON.stringify(redactValue(data, scrub));
		} catch {
			return omitted;
		}
	}
}

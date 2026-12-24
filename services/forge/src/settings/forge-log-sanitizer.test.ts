import { expect, test } from "vitest";

import { ForgeLogSanitizer } from "./forge-log-sanitizer.ts";

test("redacts credential fields and copies of their values inside messages and nested stacks", () => {
	const sanitizer = new ForgeLogSanitizer();
	const line = sanitizer.sanitize({
		source: "stdout",
		line: JSON.stringify({
			level: 50,
			msg: "Could not authenticate password-value",
			headers: { authorization: "Bearer bearer-value", cookie: "id=session-value" },
			connection: { password: "password-value", apiKey: "api-value", refresh_token: "refresh-value" },
			err: { cause: { stack: "Error: session-value bearer-value api-value refresh-value\n    at handler" } },
		}),
	});
	for (const value of ["password-value", "bearer-value", "session-value", "api-value", "refresh-value"])
		expect(line).not.toContain(value);
	expect(JSON.parse(line)).toMatchObject({
		level: 50,
		msg: "Could not authenticate [REDACTED]",
		headers: { cookie: "[REDACTED]", authorization: "[REDACTED]" },
		err: { cause: { stack: expect.stringContaining("\n    at handler") } },
	});
});

test("scrubs free-text credentials and drops private key blocks or raw CLI diagnostics", () => {
	const sanitizer = new ForgeLogSanitizer();
	const write = (line: string) => sanitizer.sanitize({ source: "stderr", line });
	expect(write("remote https://some-user:url-value@example.test/path?token=query-value&mode=read")).toBe(
		"remote https://[REDACTED]@example.test/path?token=[REDACTED]&mode=read",
	);
	for (const line of [
		"Authorization: Basic dGVzdA==",
		"Set-Cookie: first=one; second=two",
		"child --api-key 'key with spaces'",
		'{"password":"broken-json-secret"',
		"remote said ghp_mock123456789",
	]) {
		expect(write(line)).toContain("[REDACTED]");
		expect(write(line)).not.toMatch(/dGVzdA|first=one|second=two|key with spaces|broken-json-secret|ghp_mock/);
	}
	expect(write("-----BEGIN OPENSSH PRIVATE KEY-----")).toContain("omitted");
	expect(sanitizer.sanitize({ source: "stdout", line: "independent" })).toBe("independent");
	expect(write("base64fixture")).toContain("omitted");
	expect(write("-----END OPENSSH PRIVATE KEY-----")).toContain("omitted");
	expect(write("after key")).toBe("after key");
	expect(
		write(
			JSON.stringify({
				msg: "Safe context",
				privateKey: "-----BEGIN PRIVATE KEY-----\nopaque fixture\n-----END PRIVATE KEY-----",
			}),
		),
	).toBe('{"msg":"Safe context","privateKey":"[REDACTED]"}');
	for (const error of [
		{ msg: "Request completed", err: { cause: { message: "Git command failed", stack: "raw-secret" } } },
		{ msg: "Could not verify GitHub account", component: "GithubAccountClient", err: { message: "raw-secret" } },
	]) {
		const sanitized = write(JSON.stringify(error));
		expect(sanitized).not.toContain("raw-secret");
		expect(sanitized).toContain(error.msg);
	}
});

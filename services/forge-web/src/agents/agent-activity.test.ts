import { describe, expect, it } from "vitest";

import { parseJsonObject } from "./agent-activity";

describe("JSON chat payloads", () => {
	it("preserves bare and fenced payloads", () => {
		const payload = '{\n  "n": 1e2\n}';
		expect(parseJsonObject(` ${payload} `)?.payload).toBe(payload);
		expect(parseJsonObject(`\n\`\`\`json\n${payload}\n\`\`\`\n`)?.payload).toBe(payload);
	});
	it.each(["{", "[]", "null", "42", '"x"', "{} trailing prose"])("rejects %s", (text) => {
		expect(parseJsonObject(text)).toBeUndefined();
	});
	it("keeps an earlier fenced block as prose", () => {
		expect(parseJsonObject("```json\n{}\n```\n```json\n{}\n```")?.prose).toBe("```json\n{}\n```");
	});
	it("keeps free text above the final object as prose", () => {
		expect(parseJsonObject('Here is the report:\n{"status":"complete"}')).toEqual({
			value: { status: "complete" },
			payload: '{"status":"complete"}',
			prose: "Here is the report:",
		});
	});
	it("reads a fenced object below free text and drops the fence opener", () => {
		expect(parseJsonObject('Notes\r\n```json\r\n{"ok":true}\r\n```\r\n')?.prose).toBe("Notes");
	});
	it("reads the final report independently of quotes and braces in the preceding Markdown", () => {
		const prose = 'Checked the literal `"`.';
		const payload = '{"status":"complete","summary":"Handled the literal }."}';
		expect(parseJsonObject(`${prose}\r\n  ${payload}\r\n  `)).toEqual({
			prose,
			payload,
			value: { status: "complete", summary: "Handled the literal }." },
		});
	});
	it("survives unbalanced braces and quotes in the prose above", () => {
		expect(parseJsonObject('Use {placeholder} config:\n{"a":{"b":[1,2]}}')?.value).toEqual({ a: { b: [1, 2] } });
		expect(parseJsonObject('He said "unfinished\n{"a":1}')?.value).toEqual({ a: 1 });
		expect(parseJsonObject('{"note":"brace { in a string"}')?.value).toEqual({ note: "brace { in a string" });
	});
	it("uses the last object when several end the reply", () => {
		const parsed = parseJsonObject('{"first":1}\n{"second":2}');
		expect(parsed?.value).toEqual({ second: 2 });
		expect(parsed?.prose).toBe('{"first":1}');
	});
	it("omits prose when the object is the only content", () => {
		expect(parseJsonObject('{"ok":true}')).toEqual({ value: { ok: true }, payload: '{"ok":true}' });
	});
	it("retains nested values and escaped text without changing the copy payload", () => {
		const payload = '{"nested":{"items":[null,true,0,"<script>"]},"escaped":"a\\nb"}';
		expect(parseJsonObject(payload)).toEqual({
			value: { nested: { items: [null, true, 0, "<script>"] }, escaped: "a\nb" },
			payload,
		});
	});

	it("accepts CRLF fenced objects and rejects truncated fenced JSON", () => {
		expect(parseJsonObject('```json\r\n{"ok":true}\r\n```')?.value).toEqual({ ok: true });
		expect(parseJsonObject('```json\n{"ok":true')).toBeUndefined();
	});
});

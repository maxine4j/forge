import { describe, expect, it } from "vitest";

import {
	capHandoffText,
	completionReportRequirements,
	parseCompletionReport,
	reportDiagnosticLimit,
	validateCompletionReport,
} from "./completion-report.ts";

describe("parseCompletionReport", () => {
	it("accepts and trims valid reports", () => {
		expect(parseCompletionReport('{"status":"complete"}')).toEqual({ status: "complete" });
		expect(parseCompletionReport('{"status":"complete","summary":" done "}')).toEqual({
			status: "complete",
			summary: "done",
		});
		expect(parseCompletionReport('{"status":"incomplete","remaining":" tests "}')).toEqual({
			status: "incomplete",
			remaining: "tests",
		});
	});
	it("accepts a standalone report on the last nonblank line after prose", () => {
		expect(parseCompletionReport('Finished the checks.\r\n{"status":"complete"}\r\n  ')).toEqual({
			status: "complete",
		});
		expect(parseCompletionReport('Tests remain.\n{"status":"incomplete","remaining":"tests"}')).toEqual({
			status: "incomplete",
			remaining: "tests",
		});
	});
	it("accepts a single JSON-fenced report as the entire reply", () => {
		expect(
			parseCompletionReport(
				'```json\r\n{\r\n  "status":"handoff",\r\n  "handover":"Located the tests"\r\n}\r\n```',
			),
		).toEqual({
			status: "handoff",
			handover: "Located the tests",
		});
	});
	it("rejects prose, invalid fields and blank or oversized text", () => {
		for (const answer of [
			"not complete",
			'{"status":"complete"',
			'{"status":"complete"} {"status":"complete"}',
			'Done: {"status":"complete"}',
			'{"status":"complete"}\nTrailing prose',
			'Work is done.\n{"status":"complete","extra":true}',
			'[{"status":"complete"}]',
			"null",
			'Example:\n```json\n{"status":"complete"}\n```',
			'```json\n{"status":"complete","extra":true}\n```',
			'{"status":"complete","remaining":"tests"}',
			'{"status":"incomplete"}',
			'{"status":"incomplete","remaining":" "}',
			'{"status":"complete","extra":true}',
			'{"status":"complete","summary":false}',
			'{"status":"complete","summary":" "}',
			'{"status":"incomplete","remaining":3}',
			JSON.stringify({ status: "complete", summary: "x".repeat(2001) }),
		])
			expect(parseCompletionReport(answer)).toBeUndefined();
	});
	it.each([
		["handover", "handover"],
		["handover", "handoff"],
		["handoff", "handover"],
		["handoff", "handoff"],
	])("accepts status %s with the %s field for ordinary and emergency reports", (status, field) => {
		const answer = JSON.stringify({ status, [field]: " notes " });
		for (const emergency of [false, true]) {
			expect(parseCompletionReport(answer, completionReportRequirements(false, emergency))).toEqual({
				status: "handoff",
				handover: "notes",
			});
		}
	});
	it("rejects invalid handover fields", () => {
		for (const invalid of [
			'{"status":"complete","handover":"notes"}',
			'{"status":"complete","handoff":"notes"}',
			'{"status":"incomplete","remaining":"tests","handoff":"notes"}',
			'{"status":"handoff","handover":"notes","summary":"extra"}',
			'{"status":"handover","handover":"notes","handoff":"other notes"}',
			'{"status":"handover","handoff":" "}',
			'{"status":"handover","handoff":null}',
			'{"status":"handoff","handover":" "}',
			'{"status":"handoff","handover":null}',
			'{"status":"handoff"}',
		])
			expect(parseCompletionReport(invalid)).toBeUndefined();
	});
	it("requires and bounds a nonfinal completion summary", () => {
		const requirements = completionReportRequirements(true);
		for (const invalid of [
			'{"status":"complete"}',
			'{"status":"complete","summary":" "}',
			'{"status":"complete","summary":1}',
		])
			expect(parseCompletionReport(invalid, requirements)).toBeUndefined();
		expect(
			parseCompletionReport(JSON.stringify({ status: "complete", summary: "x".repeat(8100) }), requirements),
		).toEqual({ status: "complete", summary: "x".repeat(8000) });
	});
	it("bounds handoff text deterministically without splitting surrogate pairs", () => {
		const short = "x".repeat(7999);
		const limit = "x".repeat(8000);
		expect(capHandoffText(`  ${short}  `)).toBe(short);
		expect(capHandoffText(limit)).toBe(limit);
		expect(capHandoffText(`${limit}extra`)).toBe(limit);
		expect(capHandoffText(`${short} extra`)).toBe(short);
		expect(capHandoffText(`${short}😀`)).toBe(short);
		expect(capHandoffText(`${short.slice(1)}😀extra`)).toBe(`${short.slice(1)}😀`);
	});
});

describe("validateCompletionReport", () => {
	it("returns the parsed report for every accepted format", () => {
		const requirements = completionReportRequirements();
		expect(validateCompletionReport('{"status":"complete"}', requirements)).toEqual({
			valid: true,
			report: { status: "complete" },
		});
		expect(validateCompletionReport(' prose\r\n{"status":"complete"}\r\n  ', requirements)).toEqual({
			valid: true,
			report: { status: "complete" },
		});
		expect(validateCompletionReport('```json\n{"status":"complete"}\n```', requirements)).toEqual({
			valid: true,
			report: { status: "complete" },
		});
	});
	it("reports a missing report when the reply is blank", () => {
		for (const answer of ["", "   ", "\n\n"])
			expect(validateCompletionReport(answer)).toEqual({
				valid: false,
				messages: ["The completion report is missing."],
			});
	});
	it("requires a single JSON object", () => {
		for (const answer of ["[]", "null", "42", '"complete"'])
			expect(validateCompletionReport(answer)).toEqual({
				valid: false,
				messages: ["The completion report must be a single JSON object."],
			});
	});
	it("names the missing status field", () => {
		expect(validateCompletionReport('{"summary":"done"}')).toEqual({
			valid: false,
			messages: ["The completion report is missing the required status field."],
		});
	});
	it("lists the allowed outcomes for a disallowed status", () => {
		expect(validateCompletionReport('{"status":"unknown"}')).toEqual({
			valid: false,
			messages: ["The status field must be one of: complete, incomplete, handover."],
		});
		// An emergency handover may not report incomplete.
		expect(
			validateCompletionReport(
				'{"status":"incomplete","remaining":"tests"}',
				completionReportRequirements(false, true),
			),
		).toEqual({
			valid: false,
			messages: ["The status field must be one of: complete, handover."],
		});
	});
	it("names disallowed fields for the chosen outcome", () => {
		expect(validateCompletionReport('{"status":"complete","remaining":"tests"}')).toEqual({
			valid: false,
			messages: ["The completion report contains fields that are not allowed for this outcome."],
		});
		expect(validateCompletionReport('{"status":"handoff","handover":"notes","summary":"extra"}')).toEqual({
			valid: false,
			messages: ["The completion report contains fields that are not allowed for this outcome."],
		});
	});
	it("names each missing, mistyped, blank or overlong field", () => {
		// A nonfinal completion summary is required and bounded.
		expect(validateCompletionReport('{"status":"complete"}', completionReportRequirements(true))).toEqual({
			valid: false,
			messages: ["The summary field is required for this outcome."],
		});
		expect(validateCompletionReport(JSON.stringify({ status: "complete", summary: "x".repeat(2001) }))).toEqual({
			valid: false,
			messages: ["The summary field must be at most 2,000 characters."],
		});
		expect(validateCompletionReport('{"status":"incomplete"}')).toEqual({
			valid: false,
			messages: ["The remaining field is required for this outcome."],
		});
		for (const [answer, message] of [
			['{"status":"incomplete","remaining":3}', "The remaining field must be text."],
			['{"status":"incomplete","remaining":" "}', "The remaining field must be nonblank text."],
			['{"status":"handoff","handover":"  "}', "The handover field must be nonblank text."],
			['{"status":"handoff"}', "The handover field is required for this outcome."],
		] as const)
			expect(validateCompletionReport(answer)).toEqual({ valid: false, messages: [message] });
	});
	it("prefers schema errors from a parsed candidate over syntax errors", () => {
		const validation = validateCompletionReport('{not json\n{"status":"incomplete"}');
		expect(validation).toEqual({ valid: false, messages: ["The remaining field is required for this outcome."] });
	});
	it("bounds diagnostics and never echoes reply contents", () => {
		const answer = JSON.stringify({
			status: "TOPSECRET",
			summary: "TOPSECRET",
			remaining: "TOPSECRET",
			handover: "TOPSECRET",
			notes: "TOPSECRET",
		});
		const validation = validateCompletionReport(answer);
		expect(validation.valid).toBe(false);
		if (!validation.valid) {
			expect(validation.messages.length).toBeLessThanOrEqual(reportDiagnosticLimit);
			for (const message of validation.messages) expect(message).not.toContain("TOPSECRET");
		}
	});
});

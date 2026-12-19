export type CompletionReport =
	| { status: "complete"; summary?: string }
	| { status: "incomplete"; summary?: string; remaining: string }
	| { status: "handoff"; handover: string };

/** The parsed report or the bounded, actionable rules the reply violated. */
export type CompletionReportValidation =
	| { valid: true; report: CompletionReport }
	| { valid: false; messages: string[] };

export const reportTextLimit = 2000;
export const handoffRequestTokens = 1500;
const handoffCodeUnitLimit = 2000 * 4;
export const reportDiagnosticLimit = 8;

export function capHandoffText(input: string): string {
	const trimmed = input.trim();
	const before = trimmed.charCodeAt(handoffCodeUnitLimit - 1);
	const after = trimmed.charCodeAt(handoffCodeUnitLimit);
	const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
	return trimmed.slice(0, handoffCodeUnitLimit - Number(splitsPair)).trimEnd();
}

type ReportField = { name: "summary" | "remaining" | "handover"; required: boolean; bounded?: boolean };

export function completionReportRequirements(hasNextSubtask = false, emergency = false) {
	const complete: ReportField[] = [{ name: "summary", required: hasNextSubtask, bounded: hasNextSubtask }];
	const incomplete: ReportField[] = [
		{ name: "remaining", required: true },
		{ name: "summary", required: false },
	];
	const handover: ReportField[] = [{ name: "handover", required: true, bounded: true }];
	return { complete, incomplete: emergency ? undefined : incomplete, handover };
}

type CompletionRequirements = ReturnType<typeof completionReportRequirements>;

/** Accept one JSON report, a fenced JSON reply, or a report on the final nonblank line. */
export function parseCompletionReport(
	answer: string,
	requirements: CompletionRequirements = completionReportRequirements(),
): CompletionReport | undefined {
	const validation = validateCompletionReport(answer, requirements);
	return validation.valid ? validation.report : undefined;
}

/** Validate a reply and report which known rules it violated, without echoing its contents. */
export function validateCompletionReport(
	answer: string,
	requirements: CompletionRequirements = completionReportRequirements(),
): CompletionReportValidation {
	const text = answer.trim();
	const fence = /^```json[ \t]*\r?\n([\s\S]+)\r?\n```$/.exec(text);
	const candidates = fence ? [fence[1]!] : text ? [text, ...lastLineCandidates(text)] : [];
	let schemaFailure: string[] | undefined;
	let parsedNonObject = false;
	for (const candidate of candidates) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(candidate);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			parsedNonObject = true;
			continue;
		}
		const validation = validateReportObject(parsed as Record<string, unknown>, requirements);
		if (validation.valid) return validation;
		schemaFailure ??= validation.messages;
	}
	if (schemaFailure) return { valid: false, messages: schemaFailure };
	if (parsedNonObject) return { valid: false, messages: ["The completion report must be a single JSON object."] };
	if (!text) return { valid: false, messages: ["The completion report is missing."] };
	return {
		valid: false,
		messages: ["The reply does not end with a valid JSON completion report."],
	};
}

function lastLineCandidates(text: string): string[] {
	const lastLine = text.lastIndexOf("\n");
	const line = lastLine >= 0 ? text.slice(lastLine + 1) : undefined;
	return line !== undefined && line !== text ? [line] : [];
}

function validateReportObject(
	value: Record<string, unknown>,
	requirements: CompletionRequirements,
): CompletionReportValidation {
	const allowed = (Object.keys(requirements) as (keyof CompletionRequirements)[]).filter(
		(status) => requirements[status],
	);
	const status = value["status"] === "handoff" ? "handover" : value["status"];
	if (!("status" in value))
		return { valid: false, messages: ["The completion report is missing the required status field."] };
	const outcome = allowed.find((candidate) => candidate === status);
	if (!outcome) return { valid: false, messages: [`The status field must be one of: ${allowed.join(", ")}.`] };
	const fields = requirements[outcome]!;
	if (outcome === "handover" && !("handover" in value) && "handoff" in value) {
		const { handoff, ...rest } = value;
		value = { ...rest, handover: handoff };
	}
	const messages: string[] = [];
	const unknown = Object.keys(value).some((key) => key !== "status" && !fields.some(({ name }) => name === key));
	if (unknown) messages.push("The completion report contains fields that are not allowed for this outcome.");
	const validated: Partial<Record<ReportField["name"], string>> = {};
	for (const { name, required, bounded } of fields) {
		if (!(name in value)) {
			if (required) messages.push(`The ${name} field is required for this outcome.`);
			continue;
		}
		const input = value[name];
		if (typeof input !== "string") {
			messages.push(`The ${name} field must be text.`);
			continue;
		}
		const trimmed = bounded ? capHandoffText(input) : input.trim();
		if (!trimmed) {
			messages.push(`The ${name} field must be nonblank text.`);
			continue;
		}
		if (!bounded && trimmed.length > reportTextLimit) {
			messages.push(`The ${name} field must be at most ${reportTextLimit.toLocaleString("en-US")} characters.`);
			continue;
		}
		validated[name] = trimmed;
	}
	if (messages.length) return { valid: false, messages: messages.slice(0, reportDiagnosticLimit) };
	const { summary, remaining, handover } = validated;
	if (status === "handover" && handover) return { valid: true, report: { status: "handoff", handover } };
	if (status === "incomplete" && remaining)
		return { valid: true, report: { status, remaining, ...(summary && { summary }) } };
	if (status === "complete") return { valid: true, report: { status, ...(summary && { summary }) } };
	return { valid: false, messages: ["The completion report is invalid."] };
}

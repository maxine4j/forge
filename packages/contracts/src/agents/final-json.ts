export type FinalJsonObject = { value: Record<string, unknown>; payload: string; prose?: string };

/** Read a bare JSON object, a whole JSON fence, or JSON on the final nonblank line. */
export function readFinalJson(text: string): FinalJsonObject | "non-object" | undefined {
	const reply = text.trim();
	if (!reply) return undefined;
	const fence = /^```json[ \t]*\r?\n([\s\S]+)\r?\n```$/.exec(reply);
	const lastLine = reply.lastIndexOf("\n");
	const candidates: { payload: string; prose?: string }[] = [{ payload: fence?.[1] ?? reply }];
	if (!fence && lastLine >= 0) {
		candidates.push({ payload: reply.slice(lastLine + 1), prose: reply.slice(0, lastLine).trimEnd() });
	}
	let parsedNonObject = false;
	for (const { payload, prose } of candidates) {
		let value: unknown;
		try {
			value = JSON.parse(payload);
		} catch {
			continue;
		}
		if (value !== null && typeof value === "object" && !Array.isArray(value)) {
			return {
				value: value as Record<string, unknown>,
				payload: payload.trim(),
				...(prose && { prose }),
			};
		}
		parsedNonObject = true;
	}
	return parsedNonObject ? "non-object" : undefined;
}

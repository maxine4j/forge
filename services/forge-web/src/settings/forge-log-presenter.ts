const pinoLevels = new Map<unknown, string>([
	[10, "trace"],
	[20, "debug"],
	[30, "info"],
	[40, "warn"],
	[50, "error"],
	[60, "fatal"],
]);
const labels = new Set(pinoLevels.values());
const diagnosticKeys = new Set(["err", "error", "failure", "cause", "errors", "aggregateErrors", "stack"]);

const record = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);
const field = (value: unknown): string | undefined =>
	(typeof value === "string" && value.length) || typeof value === "number" ? String(value) : undefined;
const pretty = (value: unknown): string => JSON.stringify(value, undefined, 2);

function extractDiagnostics(value: unknown, diagnostics: string[], path = ""): unknown {
	if (Array.isArray(value))
		return value.map((item, index) => extractDiagnostics(item, diagnostics, path + "[" + index + "]"));
	if (!record(value)) return value;
	const context = [];
	for (const [key, item] of Object.entries(value)) {
		const name = path ? path + "." + key : key;
		if (key === "stack" && typeof item === "string") {
			// Pino also appends cause stacks to the outer stack.
			const stack =
				record(value["cause"]) && typeof value["cause"]["stack"] === "string"
					? item.split(/\ncaused by:/i, 1)[0]
					: item;
			diagnostics.push(name + "\n" + stack);
		} else if (diagnosticKeys.has(key)) {
			if (item === null || item === undefined) continue;
			const nested: string[] = [];
			const clean = extractDiagnostics(item, nested, name);
			const detail = typeof clean === "string" ? clean : pretty(clean);
			diagnostics.push([detail === "{}" ? name : name + "\n" + detail, ...nested].join("\n\n"));
		} else {
			context.push([key, extractDiagnostics(item, diagnostics, name)]);
		}
	}
	return Object.fromEntries(context);
}

export function presentForgeLog(line: string) {
	const plain = {
		level: "unknown",
		message: line,
		time: undefined,
		request: undefined,
		status: undefined,
		context: line,
		diagnostics: "",
	};
	try {
		const value: unknown = JSON.parse(line);
		if (!record(value)) return plain;
		const { level, time, timestamp, msg, message, method, path, status, ...fields } = value;
		const label = (pinoLevels.get(level) ?? field(level)?.toLowerCase())?.replace(/^warning$/, "warn");
		const diagnostics: string[] = [];
		const requestMethod = field(method);
		const requestPath = field(path);
		const request =
			requestMethod && requestPath ? requestMethod + " " + requestPath : (requestMethod ?? requestPath);
		const context = pretty(extractDiagnostics(fields, diagnostics));
		return {
			level: label && labels.has(label) ? label : "unknown",
			message: field(msg) ?? field(message) ?? "Structured log",
			time: field(time) ?? field(timestamp),
			request,
			status: field(status),
			context,
			diagnostics: diagnostics.join("\n\n"),
		};
	} catch {
		return plain;
	}
}

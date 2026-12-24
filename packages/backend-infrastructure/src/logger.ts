import { AsyncLocalStorage } from "node:async_hooks";

import pino, { type DestinationStream, type Logger, type LoggerOptions } from "pino";

const context = new AsyncLocalStorage<{ task: string; taskId: string }>();
const serializeError = (error: unknown): unknown =>
	error instanceof Error
		? { ...pino.stdSerializers.errWithCause(error), stack: pino.stdSerializers.err(error).stack }
		: error;
const options: LoggerOptions = {
	timestamp: pino.stdTimeFunctions.isoTime,
	mixin: () => ({ ...context.getStore() }),
	serializers: { err: serializeError, error: serializeError, failure: serializeError },
};

/** All backend loggers share automatic async task context. */
export const logger = pino(options, process.stdout);
export const createLogger = (component: string, destination?: DestinationStream): Logger =>
	(destination ? pino(options, destination) : logger).child({ component });
export const withLogContext = <T>(fields: { task: string; taskId: string }, run: () => T): T =>
	context.run(fields, run);

export interface ProcessLogLine {
	source: "stdout" | "stderr";
	line: string;
}

export interface IProcessLogs {
	subscribe(listener: (entry: ProcessLogLine) => void): () => void;
}

const maximumLineBytes = 16 * 1024;
type Writer = Pick<NodeJS.WriteStream, "write">;

function tapWriter(writer: Writer, publish: (line: string) => void): () => void {
	const original = writer.write;
	// One extra byte allows CRLF after a line at the size limit.
	const partial = Buffer.alloc(maximumLineBytes + 1);
	let length = 0;
	let oversized = false;
	let attached = true;
	writer.write = function (this: Writer, ...args: Parameters<Writer["write"]>) {
		const result = Reflect.apply(original, this, args) as boolean;
		try {
			const [chunk, encoding] = args;
			const bytes =
				typeof chunk === "string"
					? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8")
					: Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
			let offset = 0;
			while (attached && offset < bytes.length) {
				const newline = bytes.indexOf(10, offset);
				const end = newline === -1 ? bytes.length : newline;
				oversized ||= length + end - offset > partial.length;
				if (!oversized) {
					bytes.copy(partial, length, offset, end);
					length += end - offset;
				}
				if (newline === -1) break;
				const lineLength = length - (length > 0 && partial[length - 1] === 13 ? 1 : 0);
				const line =
					oversized || lineLength > maximumLineBytes
						? "[Log line omitted: exceeds 16 KiB]"
						: partial.toString("utf8", 0, lineLength);
				length = 0;
				oversized = false;
				offset = end + 1;
				publish(line);
			}
		} catch {
			// Capturing a diagnostic must never change the runtime write.
		}
		return result;
	} as Writer["write"];
	return () => {
		attached = false;
		writer.write = original;
	};
}

/** Observes process writes only for the lifetime of the current subscribers. */
export function createProcessLogs(writers: Record<ProcessLogLine["source"], Writer>): IProcessLogs {
	const listeners = new Set<(entry: ProcessLogLine) => void>();
	let detach: (() => void)[] = [];
	let publishing = false;
	return {
		subscribe(listener) {
			const receive = (entry: ProcessLogLine) => listener(entry);
			if (!listeners.size) {
				detach = (["stdout", "stderr"] as const).map((source) =>
					tapWriter(writers[source], (line) => {
						if (publishing) return;
						publishing = true;
						try {
							for (const notify of [...listeners]) {
								try {
									notify({ source, line });
								} catch {
									// One viewer must not interrupt the others.
								}
							}
						} finally {
							publishing = false;
						}
					}),
				);
			}
			listeners.add(receive);
			return () => {
				if (!listeners.delete(receive) || listeners.size) return;
				for (const restore of detach) restore();
				detach = [];
			};
		},
	};
}

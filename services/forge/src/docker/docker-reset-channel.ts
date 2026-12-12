import { z } from "zod";

const ticketIdSchema = z.string().min(1).max(64);
const requestIdSchema = z.string().min(1).max(64);
const phaseSchema = z.enum(["stop", "wipe", "restart"]);
export type DockerResetPhase = z.infer<typeof phaseSchema>;
const messageSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("docker-reset"), requestId: requestIdSchema, ticketId: ticketIdSchema }),
	z.object({ type: z.literal("docker-reset-progress"), requestId: requestIdSchema, phase: phaseSchema }),
	z.object({
		type: z.literal("docker-reset-complete"),
		requestId: requestIdSchema,
		ticketId: ticketIdSchema,
		reclaimedBytes: z.number().int().nonnegative().nullable(),
	}),
	z.object({
		type: z.literal("docker-reset-failed"),
		requestId: requestIdSchema,
		ticketId: ticketIdSchema,
		phase: phaseSchema,
	}),
]);
export type DockerResetMessage = z.infer<typeof messageSchema>;

/** Only validated reset messages cross the private parent-child channel. */
export const parseResetMessage = (value: unknown): DockerResetMessage | undefined => {
	const parsed = messageSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
};

/** The measured outcome of one reset; null bytes mean the measurement was unavailable. */
export interface DockerResetOutcome {
	reclaimedBytes: number | null;
}
/** Sanitized reset failure; the raw diagnostic stays in the supervisor log. */
export class DockerResetFailedError extends Error {
	constructor(
		readonly phase: DockerResetPhase,
		message: string,
	) {
		super(message);
		this.name = "DockerResetFailedError";
	}
}
export interface IDockerResetChannel {
	/** Requests one nested daemon reset; settles only on a terminal message for that request. */
	reset(ticketId: string, progress?: (message: DockerResetPhase) => void): Promise<DockerResetOutcome>;
	/** Stops using the channel; retained database entries replay on the next start. */
	close(): void;
}

/**
 * Application side of the channel: one outstanding request, correlated by its request ID and
 * settled only by a terminal message. Send failure, channel loss and close release the request.
 */
export const applicationResetChannel = (
	send: (message: DockerResetMessage) => boolean,
	receive: (handler: (message: DockerResetMessage) => void) => () => void,
	lost: (handler: () => void) => () => void = () => () => {},
): IDockerResetChannel => {
	let pending:
		| {
				requestId: string;
				resolve(outcome: DockerResetOutcome): void;
				reject(error: Error): void;
				progress?: (message: DockerResetPhase) => void;
		  }
		| undefined;
	let requests = 0;
	const abandon = (error: Error): void => {
		const waiting = pending;
		pending = undefined;
		waiting?.reject(error);
	};
	/** A closed private channel reports false or throws; either way no request is outstanding. */
	const deliver = (message: DockerResetMessage): boolean => {
		try {
			return send(message);
		} catch {
			return false;
		}
	};
	const detach = receive((message) => {
		const waiting = pending;
		if (!waiting || waiting.requestId !== message.requestId) return;
		// Requests travel to the supervisor, never back over this channel.
		if (message.type === "docker-reset") return;
		if (message.type === "docker-reset-progress") {
			waiting.progress?.(message.phase);
			return;
		}
		pending = undefined;
		if (message.type === "docker-reset-complete") waiting.resolve({ reclaimedBytes: message.reclaimedBytes });
		else waiting.reject(new DockerResetFailedError(message.phase, "Docker reset failed"));
	});
	const detachLost = lost(() => abandon(new Error("Docker reset channel lost")));
	return {
		reset: (ticketId, progress) =>
			new Promise<DockerResetOutcome>((resolve, reject) => {
				if (pending) return reject(new Error("Docker reset already in flight"));
				const id = `reset-${++requests}`;
				pending = { requestId: id, resolve, reject, progress };
				if (!deliver({ type: "docker-reset", requestId: id, ticketId }))
					abandon(new Error("Docker reset channel unavailable"));
			}),
		close: () => {
			detach();
			detachLost();
			abandon(new Error("Docker reset channel closed"));
		},
	};
};

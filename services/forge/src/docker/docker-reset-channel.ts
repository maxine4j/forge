import { z } from "zod";

const ticketId = z.string().min(1).max(64);
const messageSchema = z.discriminatedUnion("type", [
	z.object({ type: z.literal("docker-reset"), ticketId }),
	z.object({ type: z.literal("docker-reset-complete"), ticketId }),
	z.object({ type: z.literal("docker-reset-failed"), ticketId }),
]);
export type DockerResetMessage = z.infer<typeof messageSchema>;

/** Only validated reset messages cross the private parent-child channel. */
export const parseResetMessage = (value: unknown): DockerResetMessage | undefined => {
	const parsed = messageSchema.safeParse(value);
	return parsed.success ? parsed.data : undefined;
};

export interface IDockerResetChannel {
	/** Requests one nested daemon reset; resolves only after the supervisor acknowledges the replacement. */
	reset(ticketId: string): Promise<void>;
	/** Stops using the channel; retained database entries replay on the next start. */
	close(): void;
}

/** Application side of the channel: one outstanding request, resolved or rejected by its acknowledgement. */
export const applicationResetChannel = (
	send: (message: DockerResetMessage) => void,
	receive: (handler: (message: DockerResetMessage) => void) => () => void,
): IDockerResetChannel => {
	let pending: { ticketId: string; resolve(): void; reject(error: Error): void } | undefined;
	const detach = receive((message) => {
		const waiting = pending;
		if (!waiting || waiting.ticketId !== message.ticketId) return;
		pending = undefined;
		if (message.type === "docker-reset-complete") waiting.resolve();
		else waiting.reject(new Error("Docker reset failed"));
	});
	return {
		reset: (ticketId) =>
			new Promise<void>((resolve, reject) => {
				if (pending) return reject(new Error("Docker reset already in flight"));
				pending = { ticketId, resolve, reject };
				send({ type: "docker-reset", ticketId });
			}),
		close: () => {
			detach();
			const waiting = pending;
			pending = undefined;
			waiting?.reject(new Error("Docker reset channel closed"));
		},
	};
};

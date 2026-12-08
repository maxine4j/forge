import type { ITicketStore } from "./ticket-store.ts";

/** Board-wide cap on non-archived In progress tickets, read live so it cannot drift from BoardSettings. */
export interface IBoardConcurrency {
	limit(): number;
	mayAdmitTicket(): Promise<boolean>;
}

export class BoardConcurrencyService implements IBoardConcurrency {
	constructor(
		private readonly tickets: Pick<ITicketStore, "countInProgress">,
		private readonly readLimit: () => number,
	) {}
	limit(): number {
		const value = this.readLimit();
		return Number.isFinite(value) ? Math.max(1, Math.trunc(value)) : 1;
	}
	async mayAdmitTicket(): Promise<boolean> {
		return (await this.tickets.countInProgress()) < this.limit();
	}
}

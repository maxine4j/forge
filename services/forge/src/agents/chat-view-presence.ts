/** Active leases stop suppressing a completed chat after this long without renewal. */
export const chatViewLeaseLifetimeMs = 15_000;
export interface IChatViewPresence {
	/** Records one browser view's renewal or release. Replayed and delayed revisions are ignored. */
	report(viewId: string, chatId: string, revision: number, active: boolean): void;
	/** True while a non-expired lease covers this chat. */
	active(chatId: string): boolean;
}
/**
 * Process-only registry of browser viewing leases. A released view keeps its bookkeeping for one
 * lease lifetime so a delayed heartbeat cannot undo the release, then it is pruned with expired leases.
 */
export class ChatViewPresence implements IChatViewPresence {
	private readonly views = new Map<
		string,
		{ chatId: string; revision: number; expiresAt: number; active: boolean }
	>();
	constructor(private readonly now: () => number) {}
	report(viewId: string, chatId: string, revision: number, active: boolean): void {
		// Prune first so a fully expired view can start a fresh revision sequence.
		this.prune();
		const current = this.views.get(viewId);
		// Only a newer revision may renew, activate or release a view.
		if (current && revision <= current.revision) return;
		this.views.set(viewId, { chatId, revision, active, expiresAt: this.now() + chatViewLeaseLifetimeMs });
	}
	active(chatId: string): boolean {
		this.prune();
		for (const view of this.views.values()) if (view.active && view.chatId === chatId) return true;
		return false;
	}
	private prune(): void {
		const now = this.now();
		for (const [viewId, view] of this.views) if (view.expiresAt <= now) this.views.delete(viewId);
	}
}

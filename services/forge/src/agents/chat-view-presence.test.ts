import { randomUUID } from "node:crypto";

import { expect, test } from "vitest";

import { ChatViewPresence, chatViewLeaseLifetimeMs } from "./chat-view-presence.ts";

const clock = () => {
	let now = 1_000;
	return { now: () => now, advance: (elapsed: number) => (now += elapsed) };
};
const chatId = randomUUID();
const otherChatId = randomUUID();
const viewId = randomUUID();
const otherViewId = randomUUID();

test("keeps one lease per view, isolates chats and follows a view to another chat", () => {
	const time = clock();
	const presence = new ChatViewPresence(time.now);
	expect(presence.active(chatId)).toBe(false);
	presence.report(viewId, chatId, 0, true);
	expect(presence.active(chatId)).toBe(true);
	expect(presence.active(otherChatId)).toBe(false);
	// A second page viewing the same chat holds its own lease.
	presence.report(otherViewId, chatId, 0, true);
	// Releasing the second page leaves the first page's lease untouched.
	presence.report(otherViewId, chatId, 1, false);
	expect(presence.active(chatId)).toBe(true);
	presence.report(viewId, chatId, 1, false);
	expect(presence.active(chatId)).toBe(false);
	// Switching chats replaces the same view's lease instead of adding one.
	presence.report(viewId, chatId, 2, true);
	presence.report(viewId, otherChatId, 3, true);
	expect(presence.active(chatId)).toBe(false);
	expect(presence.active(otherChatId)).toBe(true);
});

test("expires active leases after the lifetime and treats each newer renewal as fresh", () => {
	const time = clock();
	const presence = new ChatViewPresence(time.now);
	presence.report(viewId, chatId, 0, true);
	time.advance(chatViewLeaseLifetimeMs - 1);
	expect(presence.active(chatId)).toBe(true);
	// A heartbeat just before expiry keeps the chat actively viewed.
	presence.report(viewId, chatId, 1, true);
	expect(presence.active(chatId)).toBe(true);
	time.advance(chatViewLeaseLifetimeMs);
	expect(presence.active(chatId)).toBe(false);
	// The pruned lease is replaced by the next renewal, starting a fresh lifetime.
	presence.report(viewId, chatId, 2, true);
	expect(presence.active(chatId)).toBe(true);
	time.advance(chatViewLeaseLifetimeMs);
	expect(presence.active(chatId)).toBe(false);
});

test("ignores replayed and delayed renewals so a release is not undone", () => {
	const time = clock();
	const presence = new ChatViewPresence(time.now);
	presence.report(viewId, chatId, 0, true);
	presence.report(viewId, chatId, 0, true);
	time.advance(5_000);
	// The release and its delayed heartbeat arrive out of order.
	presence.report(viewId, chatId, 4, false);
	presence.report(viewId, chatId, 3, true);
	expect(presence.active(chatId)).toBe(false);
	// Only a newer revision can renew the view again.
	presence.report(viewId, chatId, 5, true);
	expect(presence.active(chatId)).toBe(true);
});

test("prunes release bookkeeping once its lease lifetime has passed", () => {
	const time = clock();
	const presence = new ChatViewPresence(time.now);
	presence.report(viewId, chatId, 1, false);
	expect(presence.active(chatId)).toBe(false);
	// A replayed release stays ignored while its bookkeeping is retained.
	presence.report(viewId, chatId, 1, true);
	expect(presence.active(chatId)).toBe(false);
	time.advance(chatViewLeaseLifetimeMs);
	// The pruned record lets the view start a fresh sequence.
	presence.report(viewId, chatId, 1, true);
	expect(presence.active(chatId)).toBe(true);
});

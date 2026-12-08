import { expect, test, vi } from "vitest";

import { BoardConcurrencyService } from "./board-concurrency-service.ts";
import type { ITicketStore } from "./ticket-store.ts";

const boardFor = (limit: () => number) => {
	const state = { inProgress: 0 };
	const countInProgress = vi.fn(async () => state.inProgress);
	const tickets = { countInProgress } satisfies Pick<ITicketStore, "countInProgress">;
	return { state, countInProgress, board: new BoardConcurrencyService(tickets, limit) };
};

test("admits tickets below the limit and refuses at or above it", async () => {
	const { state, board } = boardFor(() => 3);
	state.inProgress = 0;
	await expect(board.mayAdmitTicket()).resolves.toBe(true);
	state.inProgress = 2;
	await expect(board.mayAdmitTicket()).resolves.toBe(true);
	state.inProgress = 3;
	await expect(board.mayAdmitTicket()).resolves.toBe(false);
	state.inProgress = 9;
	await expect(board.mayAdmitTicket()).resolves.toBe(false);
});

test("follows limit changes in both directions without caching", async () => {
	let configured = 1;
	const { state, board } = boardFor(() => configured);
	state.inProgress = 1;
	await expect(board.mayAdmitTicket()).resolves.toBe(false);
	configured = 2;
	await expect(board.mayAdmitTicket()).resolves.toBe(true);
	state.inProgress = 2;
	await expect(board.mayAdmitTicket()).resolves.toBe(false);
	configured = 5;
	await expect(board.mayAdmitTicket()).resolves.toBe(true);
});

test("floors a non-positive, fractional or non-finite limit at a workable floor", () => {
	expect(boardFor(() => 0).board.limit()).toBe(1);
	expect(boardFor(() => -4).board.limit()).toBe(1);
	expect(boardFor(() => Number.NaN).board.limit()).toBe(1);
	expect(boardFor(() => Number.POSITIVE_INFINITY).board.limit()).toBe(1);
	expect(boardFor(() => 2.9).board.limit()).toBe(2);
});

test("reflects slots released by archiving or completing work", async () => {
	const { state, board, countInProgress } = boardFor(() => 1);
	state.inProgress = 1;
	await expect(board.mayAdmitTicket()).resolves.toBe(false);
	state.inProgress = 0;
	await expect(board.mayAdmitTicket()).resolves.toBe(true);
	state.inProgress = 1;
	await expect(board.mayAdmitTicket()).resolves.toBe(false);
	expect(countInProgress).toHaveBeenCalledTimes(3);
});

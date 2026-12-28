import { randomUUID } from "node:crypto";

import { createLogger } from "@forge/backend-infrastructure/logger";
import type { ISleep } from "@forge/backend-infrastructure/sleep";
import { previewFeedbackImageLimit, previewFeedbackMaxRegions } from "@forge/contracts/agents";
import { z } from "zod";

import type { IAccountProcess } from "./account-process.ts";
import type { AccountNotification, AccountProcessHandle, IAccountDiagnostics } from "./types.ts";

export class CodexConnectionError extends Error {
	constructor(options?: ErrorOptions) {
		super("Codex connection unavailable", options);
		this.name = "CodexConnectionError";
	}
}
/** The request failed before the transport attempted a write. */
export class CodexRequestNotSent extends CodexConnectionError {}
export class CodexRequestTimeout extends Error {
	constructor() {
		super("Codex request deadline exceeded");
		this.name = "CodexRequestTimeout";
	}
}
/** Private protocol failure; callers must not expose runtime diagnostics. */
export class CodexRpcError extends Error {
	constructor(
		readonly code: number,
		message: string,
		readonly data?: unknown,
	) {
		super(message);
		this.name = "CodexRpcError";
	}
}
export interface ICodexConnection {
	/** Idempotent initialization. Reconnects only when explicitly called; never replays a request. */
	initialize(): Promise<void>;
	/** Explicit user retry/cancel can reset an uncertain connection; never replays old work. */
	restart(): Promise<void>;
	/** Private allowlisted operations only. Throws CodexConnectionError or structured CodexRpcError. */
	request(method: string, params: unknown, execution?: CodexRequestExecution): Promise<unknown>;
	subscribe(listener: AccountNotification): () => void;
	close(): Promise<void>;
}
export interface CodexRequestExecution {
	/** Refuse the request if this process no longer owns the connection. */
	owner?: string;
	/** Persist dispatch intent before the request is written to the selected process. */
	recordOwner?: (owner: string) => Promise<void>;
}
export interface ICodexAgentConnection extends ICodexConnection {
	/** Monotonic identity of the owned process; zero before its first spawn. */
	executionEpoch(): number;
	executionState?(owner?: string): "current" | "terminated" | "unknown";
	/** A handler returns true only after accepting ownership of the request. */
	subscribeRequests(listener: (id: string | number, method: string, params: unknown) => boolean): () => void;
	/** Replies exactly once to a pending server request; reset invalidates outstanding IDs. */
	respond(id: string | number, result: unknown): void;
}
interface PendingRequest {
	resolve: (value: unknown) => void;
	reject: (error: Error) => void;
	timer: AbortController;
}
const initializeSchema = z.object({
	userAgent: z.string().min(1).max(4096),
	codexHome: z.string().min(1).max(4096),
	platformFamily: z.string(),
	platformOs: z.string(),
});
const maximumFrameBytes = 16 * 1024 * 1024;
const jpegDataUrlPrefix = "data:image/jpeg;base64,";
const jpegDataUrl = z
	.string()
	.min(jpegDataUrlPrefix.length + 4)
	.max(jpegDataUrlPrefix.length + 4 * Math.ceil(previewFeedbackImageLimit / 3))
	.pipe(z.templateLiteral([jpegDataUrlPrefix, z.base64()]));
const threadOptions = z.strictObject({
	cwd: z.string().min(1),
	sandbox: z.enum(["danger-full-access", "read-only"]),
	approvalPolicy: z.enum(["on-request", "never"]),
	config: z.record(z.string(), z.unknown()),
	model: z.string().min(1).max(256).optional(),
	modelProvider: z.literal("forge_ollama").optional(),
});
const methods = new Map<string, z.ZodType>([
	["model/list", z.strictObject({ limit: z.literal(100), cursor: z.string().optional() })],
	["skills/list", z.strictObject({ cwds: z.array(z.string().min(1)).length(1) })],
	[
		"fuzzyFileSearch",
		z.strictObject({
			query: z.string().max(500),
			roots: z.array(z.string().min(1)).length(1),
			cancellationToken: z.null(),
		}),
	],
	["account/read", z.strictObject({ refreshToken: z.boolean().optional() })],
	["account/rateLimits/read", z.null()],
	["account/login/start", z.strictObject({ type: z.literal("chatgptDeviceCode") })],
	["account/login/cancel", z.strictObject({ loginId: z.string().min(1).max(256) })],
	["thread/start", threadOptions],
	[
		"thread/resume",
		threadOptions.extend({
			threadId: z.string().min(1),
			excludeTurns: z.literal(true),
		}),
	],
	["thread/read", z.strictObject({ threadId: z.string().min(1), includeTurns: z.boolean() })],
	["thread/compact/start", z.strictObject({ threadId: z.string().min(1) })],
	["thread/unsubscribe", z.strictObject({ threadId: z.string().min(1) })],
	["thread/loaded/list", z.strictObject({ limit: z.literal(100), cursor: z.string().optional() })],
	[
		"mcpServer/tool/call",
		z.strictObject({
			threadId: z.string().min(1),
			server: z.literal("forge_typescript"),
			tool: z.enum(["diagnostics", "hover", "definition", "references", "document_symbols", "workspace_symbols"]),
			arguments: z.record(z.string(), z.unknown()),
		}),
	],
	[
		"thread/turns/list",
		z.strictObject({
			threadId: z.string().min(1),
			limit: z.literal(20),
			sortDirection: z.literal("desc"),
			itemsView: z.literal("notLoaded"),
		}),
	],
	[
		"thread/items/list",
		z.strictObject({
			threadId: z.string().min(1),
			limit: z.literal(20),
			sortDirection: z.literal("desc"),
			cursor: z.string().min(1).optional(),
		}),
	],
	[
		"turn/start",
		z.strictObject({
			threadId: z.string().min(1),
			cwd: z.string().min(1),
			model: z.string().min(1).max(256).optional(),
			effort: z.string().min(1).max(256).nullable().optional(),
			collaborationMode: z
				.strictObject({
					mode: z.literal("plan"),
					settings: z.strictObject({
						model: z.string().min(1).max(256),
						reasoning_effort: z.string().min(1).max(256).nullable().optional(),
						developer_instructions: z.null(),
					}),
				})
				.optional(),
			approvalPolicy: z.enum(["on-request", "never"]).optional(),
			approvalsReviewer: z.enum(["user", "auto_review"]).optional(),
			input: z
				.array(
					z.union([
						z.strictObject({
							type: z.literal("text"),
							text: z.string().min(1).max(64000),
							text_elements: z.array(z.never()),
						}),
						z.strictObject({ type: z.literal("skill"), name: z.string().min(1), path: z.string().min(1) }),
						z.strictObject({ type: z.literal("image"), url: jpegDataUrl }),
					]),
				)
				.min(1)
				.max(101 + 2 * previewFeedbackMaxRegions)
				.refine((input) => {
					const images = input.filter((item) => item.type === "image").length;
					return images <= previewFeedbackMaxRegions && input.length <= 101 + 2 * images;
				}),
		}),
	],
	["turn/interrupt", z.strictObject({ threadId: z.string().min(1), turnId: z.string().min(1) })],
	[
		"turn/steer",
		z.strictObject({
			threadId: z.string().min(1),
			expectedTurnId: z.string().min(1).max(256),
			input: z
				.array(
					z.union([
						z.strictObject({
							type: z.literal("text"),
							text: z.string().min(1).max(8000),
							text_elements: z.array(z.never()),
						}),
						z.strictObject({ type: z.literal("skill"), name: z.string().min(1), path: z.string().min(1) }),
					]),
				)
				.min(1)
				.max(101),
		}),
	],
]);

export class CodexConnection implements ICodexAgentConnection {
	private handle: AccountProcessHandle | undefined;
	private initialization: Promise<void> | undefined;
	private attempt: symbol | undefined;
	private stopping: Promise<void> = Promise.resolve();
	private closed = false;
	private buffer = "";
	private sequence = 0;
	private processEpoch = 0;
	private owner: string | undefined;
	private readonly terminated = new Set<string>();
	private readonly pending = new Map<number, PendingRequest>();
	private readonly expiredQuotaRequests = new Set<number>();
	private readonly listeners = new Set<AccountNotification>();
	private readonly requestListeners = new Set<(id: string | number, method: string, params: unknown) => boolean>();
	private readonly serverRequests = new Set<string | number>();
	constructor(
		private readonly processes: IAccountProcess,
		private readonly sleep: ISleep,
		private readonly deadlineMs: number = 15_000,
		private readonly log: IAccountDiagnostics = createLogger(CodexConnection.name),
		private readonly containerLifetime?: string,
		private readonly generateId: () => string = randomUUID,
	) {}
	executionEpoch(): number {
		return this.processEpoch;
	}
	executionState(owner?: string): "current" | "terminated" | "unknown" {
		if (!owner) return this.containerLifetime ? "terminated" : "unknown";
		if (owner === this.owner) return "current";
		const lifetime = owner.split("/")[0];
		if (this.containerLifetime && lifetime && lifetime !== this.containerLifetime) return "terminated";
		return this.terminated.has(owner) ? "terminated" : "unknown";
	}
	async initialize(): Promise<void> {
		if (this.closed) throw new CodexConnectionError();
		if (!this.initialization) {
			this.attempt = Symbol();
			this.initialization = this.connect(this.attempt);
		}
		return this.initialization;
	}
	async request(method: string, params: unknown, execution?: CodexRequestExecution): Promise<unknown> {
		const schema = methods.get(method);
		if (!schema) throw new Error("Unsupported Codex operation");
		const parsed = schema.safeParse(params);
		if (!parsed.success) throw new Error("Invalid Codex operation input");
		const { handle, owner } = this;
		if (!handle || !owner || !this.initialization) throw new CodexRequestNotSent();
		try {
			await this.initialization;
			if (execution?.owner && execution.owner !== owner) throw new CodexConnectionError();
			if (execution?.recordOwner) await execution.recordOwner(owner);
			if (this.handle !== handle || this.owner !== owner) throw new CodexConnectionError();
		} catch (cause) {
			throw new CodexRequestNotSent({ cause });
		}
		return this.send(method, parsed.data);
	}
	subscribe(listener: AccountNotification): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}
	subscribeRequests(listener: (id: string | number, method: string, params: unknown) => boolean): () => void {
		this.requestListeners.add(listener);
		return () => this.requestListeners.delete(listener);
	}
	respond(id: string | number, result: unknown): void {
		if (!this.handle || !this.serverRequests.delete(id)) throw new CodexConnectionError();
		try {
			this.handle.write(JSON.stringify({ id, result }) + "\n");
		} catch (cause) {
			this.disconnect(cause);
			throw new CodexConnectionError({ cause });
		}
	}
	async restart(): Promise<void> {
		this.disconnect(new Error("Explicit account connection reset"), true);
		await this.stopping;
		await this.initialize();
	}
	async close(): Promise<void> {
		this.closed = true;
		this.disconnect(new Error("Forge shutting down"), true);
		await this.stopping;
	}
	private async connect(attempt: symbol): Promise<void> {
		await this.stopping;
		if (this.attempt !== attempt) throw new CodexConnectionError();
		try {
			await this.processes.initialize();
			if (this.attempt !== attempt) throw new CodexConnectionError();
			const handle = this.processes.spawn({
				program: "codex",
				arguments: [
					"app-server",
					"-c",
					'cli_auth_credentials_store="file"',
					"-c",
					'model_provider="openai"',
					"-c",
					"thread_unload_delay_secs=0",
				],
				onOutput: (chunk) => {
					if (this.handle === handle) this.receive(chunk);
				},
			});
			this.handle = handle;
			this.owner = `${this.containerLifetime ?? ""}/${this.generateId()}`;
			this.processEpoch++;
			this.buffer = "";
			void handle.done.then(
				() => {
					if (this.handle === handle) this.disconnect(new Error("Codex exited"));
				},
				(cause: unknown) => {
					if (this.handle === handle) this.disconnect(cause);
				},
			);
			initializeSchema.parse(
				await this.send("initialize", {
					clientInfo: { name: "forge", version: "0.1.0" },
					capabilities: { experimentalApi: true },
				}),
			);
			if (this.handle !== handle) throw new CodexConnectionError();
			handle.write(JSON.stringify({ method: "initialized" }) + "\n");
		} catch (cause) {
			if (this.attempt === attempt) this.disconnect(cause);
			throw new CodexConnectionError({ cause });
		}
	}
	private send(method: string, params: unknown): Promise<unknown> {
		const handle = this.handle;
		const quotaRead = method === "account/rateLimits/read";
		if (!handle || this.pending.size >= 32 || (quotaRead && this.expiredQuotaRequests.size >= 32))
			return Promise.reject(new CodexRequestNotSent());
		const id = ++this.sequence;
		return new Promise((resolve, reject) => {
			const timer = new AbortController();
			this.pending.set(id, { resolve, reject, timer });
			void this.sleep(this.deadlineMs, timer.signal).then(
				() => {
					if (!this.pending.has(id)) return;
					const cause = new CodexRequestTimeout();
					if (quotaRead) {
						this.pending.delete(id);
						this.expiredQuotaRequests.add(id);
						reject(new CodexConnectionError({ cause }));
					} else this.disconnect(cause);
				},
				() => {},
			);
			try {
				handle.write(JSON.stringify({ id, method, params }) + "\n");
			} catch (cause) {
				this.disconnect(cause);
			}
		});
	}
	private receive(chunk: string): void {
		try {
			this.buffer += chunk;
			let newline: number;
			while ((newline = this.buffer.indexOf("\n")) >= 0) {
				if (Buffer.byteLength(this.buffer.slice(0, newline)) > maximumFrameBytes)
					throw new Error("Codex frame exceeded limit");
				const line = this.buffer.slice(0, newline);
				this.buffer = this.buffer.slice(newline + 1);
				if (line.trim()) this.message(JSON.parse(line));
			}
			if (Buffer.byteLength(this.buffer) > maximumFrameBytes) throw new Error("Codex frame exceeded limit");
		} catch (cause) {
			this.disconnect(cause);
		}
	}
	private message(value: unknown): void {
		const message = z
			.object({
				id: z.union([z.number().int().nonnegative(), z.string()]).optional(),
				method: z.string().max(256).optional(),
				params: z.unknown().optional(),
				result: z.unknown().optional(),
				error: z.object({ code: z.number(), message: z.string(), data: z.unknown().optional() }).optional(),
			})
			.parse(value);
		if (message.method) {
			if (message.id !== undefined) {
				if (this.serverRequests.has(message.id)) throw new Error("Duplicate Codex server request");
				this.serverRequests.add(message.id);
				if (
					[...this.requestListeners].some((listener) =>
						listener(message.id!, message.method!, message.params),
					)
				)
					return;
				this.serverRequests.delete(message.id);
				this.handle?.write(
					JSON.stringify({ id: message.id, error: { code: -32601, message: "Method not supported" } }) + "\n",
				);
			} else {
				if (message.method === "serverRequest/resolved") {
					const resolved = z
						.object({ threadId: z.string(), requestId: z.union([z.string(), z.number()]) })
						.parse(message.params);
					this.serverRequests.delete(resolved.requestId);
				}
				for (const listener of this.listeners) listener(message.method, message.params);
			}
			return;
		}
		if (typeof message.id !== "number") throw new Error("Invalid Codex response envelope");
		if (this.expiredQuotaRequests.delete(message.id)) return;
		const pending = this.pending.get(message.id);
		if (!pending) throw new Error("Unexpected Codex response");
		this.pending.delete(message.id);
		pending.timer.abort();
		if (message.error)
			pending.reject(new CodexRpcError(message.error.code, message.error.message, message.error.data));
		else if ("result" in message) pending.resolve(message.result);
		else {
			pending.reject(new CodexConnectionError());
			throw new Error("Missing Codex result");
		}
	}
	private disconnect(cause: unknown, expected = false): void {
		const { handle, owner } = this;
		this.handle = undefined;
		this.owner = undefined;
		this.attempt = undefined;
		this.initialization = undefined;
		this.buffer = "";
		for (const pending of this.pending.values()) {
			pending.timer.abort();
			pending.reject(new CodexConnectionError({ cause }));
		}
		this.pending.clear();
		this.expiredQuotaRequests.clear();
		this.serverRequests.clear();
		if (handle) {
			if (!expected) this.log.warn({ err: cause }, "Codex disconnected; pending work will not be replayed");
			this.stopping = handle
				.stop()
				.then(() => {
					if (owner && handle.groupExited?.()) this.terminated.add(owner);
				})
				.catch((err: unknown) => {
					this.log.error({ err }, "Codex process cleanup failed");
				});
			if (!this.closed) for (const listener of this.listeners) listener("connection/lost", {});
		}
	}
}

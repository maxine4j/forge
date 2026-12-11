import { sleep } from "@forge/backend-infrastructure/sleep";
import { expect, test, vi } from "vitest";

import { ollamaModelIds, ollamaModelReader } from "./ollama-model-catalog.ts";

const endpoint = "http://localhost/prefix/v1";

test("parses the model list, trimming, dropping empty ids, de-duplicating and sorting", async () => {
	const request = vi.fn<typeof fetch>().mockResolvedValue(
		Response.json({
			model: "ignored",
			data: [
				{ id: "llama3:latest", extra: "ignored" },
				{ id: "  qwen2:7b  " },
				{ id: "" },
				{ id: "llama3:latest" },
				{ id: "mistral:7b" },
			],
		}),
	);
	const models = await ollamaModelReader(request, sleep)(endpoint);
	expect(models).toEqual([
		{ id: "llama3:latest", name: "llama3:latest", isDefault: false },
		{ id: "mistral:7b", name: "mistral:7b", isDefault: false },
		{ id: "qwen2:7b", name: "qwen2:7b", isDefault: false },
	]);
	expect(String(request.mock.calls[0]?.[0])).toBe("http://localhost/prefix/v1/models");
});

test("caps the list at 500 entries", async () => {
	const request = vi.fn<typeof fetch>().mockResolvedValue(
		Response.json({
			data: Array.from({ length: 505 }, (_, index) => ({ id: `model-${String(index).padStart(3, "0")}` })),
		}),
	);
	const models = await ollamaModelReader(request, sleep)(endpoint);
	expect(models).toHaveLength(500);
	expect(models[0]?.id).toBe("model-000");
	expect(models.at(-1)?.id).toBe("model-499");
});

test("rejects a malformed body and never follows redirects", async () => {
	const request = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ data: [{ nope: 1 }] }));
	await expect(ollamaModelReader(request, sleep)(endpoint)).rejects.toThrow();
	request.mockResolvedValue(new Response("not json", { headers: { "content-type": "text/plain" } }));
	await expect(ollamaModelReader(request, sleep)(endpoint)).rejects.toThrow();
	expect(request.mock.calls.every(([, options]) => options?.redirect === "error")).toBe(true);
});

test("rejects a non-OK response", async () => {
	const request = vi.fn<typeof fetch>().mockResolvedValue(new Response("", { status: 404 }));
	await expect(ollamaModelReader(request, sleep)(endpoint)).rejects.toThrow("HTTP 404");
});

test("aborts and rejects when the deadline passes", async () => {
	let expire: () => void = () => {};
	const timer = vi.fn(
		() =>
			new Promise<void>((resolve) => {
				expire = resolve;
			}),
	);
	const request = vi.fn<typeof fetch>(
		(_url, options) =>
			new Promise((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("timeout")));
			}),
	);
	const result = ollamaModelReader(request, timer)(endpoint);
	expect(timer).toHaveBeenCalledWith(5000, expect.any(AbortSignal));
	expire();
	await expect(result).rejects.toThrow("timeout");
});

test("accepts an empty list", () => {
	expect(ollamaModelIds.parse({ data: [] })).toEqual({ data: [] });
});

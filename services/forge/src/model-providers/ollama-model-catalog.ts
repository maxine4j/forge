import type { ISleep } from "@forge/backend-infrastructure/sleep";
import type { AgentOptions } from "@forge/contracts/agents";
import { z } from "zod";

export const ollamaModelIds = z.object({ data: z.array(z.object({ id: z.string() })) });

const maximumModels = 500;

/** Live Ollama catalog: the provider's own `/v1/models` list is the source of truth. */
export function ollamaModelReader(request: typeof fetch, sleep: ISleep) {
	return async (endpoint: string): Promise<AgentOptions["models"]> => {
		const url = new URL(endpoint);
		url.pathname += "/models";
		const deadline = new AbortController();
		const lifetime = new AbortController();
		void sleep(5000, lifetime.signal).then(
			() => deadline.abort(),
			() => {},
		);
		try {
			const response = await request(url, { signal: deadline.signal, redirect: "error" });
			if (!response.ok) {
				await response.body?.cancel();
				throw new Error(`Ollama model list HTTP ${response.status}`);
			}
			const body: unknown = await response.json();
			const ids = new Set<string>(
				ollamaModelIds
					.parse(body)
					.data.map((entry) => entry.id.trim())
					.filter((id) => id),
			);
			return [...ids]
				.sort()
				.slice(0, maximumModels)
				.map((id) => ({ id, name: id, isDefault: false }));
		} finally {
			lifetime.abort();
		}
	};
}

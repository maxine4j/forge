import { buildIdentity, buildVersion } from "@forge/backend-infrastructure/build-info";
import type { AboutSettings } from "@forge/contracts/settings";

import { fetchRelayInventory } from "../model-providers/ollama-relay-poller.ts";

export function createAboutReader(
	metadata: unknown,
	origin: string | undefined,
	fetcher: typeof fetch,
	signal: AbortSignal,
) {
	const backend = {
		...buildIdentity(metadata),
		codexCliVersion: buildVersion((metadata as Partial<AboutSettings["backend"]> | null)?.codexCliVersion),
	};
	return async (): Promise<AboutSettings> => {
		if (!origin) return { backend, relay: { status: "unconfigured", build: null, clients: [] } };
		try {
			const { workers, build } = await fetchRelayInventory(origin, fetcher, signal);
			return {
				backend,
				relay: {
					status: "connected",
					build,
					clients: workers.map(({ provider, commitSha }) => ({ workerId: provider.workerId, commitSha })),
				},
			};
		} catch {
			return { backend, relay: { status: "unavailable", build: null, clients: [] } };
		}
	};
}

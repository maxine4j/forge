import { inferenceProviderSchema, type InferenceProvider } from "@forge/contracts/settings";
import { z } from "zod";

/** Model discovery can run before an Ollama model is selected. */
export type CatalogProvider = InferenceProvider | { kind: "ollama"; endpoint: string; model?: undefined };

/** Internal routing; public records expose only provider identity. */
export const providerSnapshotSchema = z.object({
	providerId: z.uuid().optional(),
	providerName: z.string().optional(),
	configuration: inferenceProviderSchema,
	agentId: z.uuid().optional(),
	model: z.string().optional(),
	reasoningEffort: z.string().optional(),
});
export type ModelProviderSnapshot = z.infer<typeof providerSnapshotSchema>;

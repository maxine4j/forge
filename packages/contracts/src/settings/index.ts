import { z } from "zod";

export * from "./disk-usage.ts";

const commitShaSchema = z
	.string()
	.regex(/^[a-f\d]{40}$/)
	.nullable();
const buildShape = { commitSha: commitShaSchema, packageVersion: z.string().nullable() };

export const aboutSettingsSchema = z.object({
	backend: z.object({ ...buildShape, codexCliVersion: z.string().nullable() }),
	relay: z.object({
		status: z.enum(["connected", "unconfigured", "unavailable"]),
		build: z.object(buildShape).nullable(),
		clients: z.array(z.object({ workerId: z.string(), commitSha: commitShaSchema })),
	}),
});
export type AboutSettings = z.infer<typeof aboutSettingsSchema>;

const instructions = z
	.string()
	.max(4000)
	.refine((value) => !value.includes("\0"));
// Older stored records predate a field; absent values read back as the empty instruction.
const legacyInstructions = instructions.default("");

const ollamaEndpoint = z
	.string()
	.trim()
	.max(2048)
	.refine((value) => {
		const authority = /^https?:\/\/([^/\\?#]+)/i.exec(value)?.at(1);
		if (!authority || authority.includes("@") || /[\s\p{Cc}\\?#]/u.test(value)) return false;
		const url = URL.parse(value);
		return !!url && !url.username && !url.password;
	}, "Enter an absolute HTTP or HTTPS URL without credentials, a query, or a fragment.");
const ollamaModel = z
	.string()
	.trim()
	.min(1)
	.max(256)
	.regex(/^[^\s\p{Cc}]+$/u);

export const inferenceProviderSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("openai"), compactionThresholdTokens: z.int().positive().optional() }),
	z.strictObject({
		kind: z.literal("ollama"),
		endpoint: ollamaEndpoint,
		model: ollamaModel,
		compactionThresholdTokens: z.int().positive().optional(),
	}),
]);
export type InferenceProvider = z.infer<typeof inferenceProviderSchema>;

const githubRepository = z
	.string()
	.trim()
	.regex(
		/^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?\/(?!\.{1,2}$)[a-z\d._-]{1,100}$/i,
		"Enter a GitHub repository as owner/repository.",
	);

export const ciProviderSchema = z.discriminatedUnion("kind", [
	z.strictObject({ kind: z.literal("local-act") }),
	z.strictObject({ kind: z.literal("github-actions"), repository: githubRepository }),
]);

// Frankfurter fiat currencies supported by Forge's billing selector.
export const billingCurrencies = [
	"AUD",
	"USD",
	"EUR",
	"GBP",
	"CAD",
	"NZD",
	"JPY",
	"CHF",
	"CNY",
	"HKD",
	"SGD",
	"INR",
	"BRL",
	"MXN",
	"ZAR",
	"KRW",
	"SEK",
	"NOK",
	"DKK",
	"PLN",
	"CZK",
	"HUF",
	"RON",
	"TRY",
	"IDR",
	"ILS",
	"MYR",
	"PHP",
	"THB",
	"ISK",
] as const;

export const forgeSettingsSchema = z
	.strictObject({
		localCurrency: z.enum(billingCurrencies),
		monthlyPlanLocal: z.number().nonnegative(),
		planningInstructions: instructions,
		implementationInstructions: instructions,
		reviewInstructions: legacyInstructions,
		ciProvider: ciProviderSchema.default(() => ({ kind: "local-act" as const })),
		gitName: z
			.string()
			.trim()
			.max(120)
			.regex(/^[^\p{Cc}<>]*$/u),
		gitEmail: z
			.string()
			.trim()
			.max(254)
			.regex(/^(?:[^\s\p{Cc}<>@]+@[^\s\p{Cc}<>@]+)?$/u),
	})
	.refine(({ gitName, gitEmail }) => Boolean(gitName) === Boolean(gitEmail), {
		message: "Provide both a Git name and email, or leave both blank.",
	});

export type ForgeSettings = z.infer<typeof forgeSettingsSchema>;

export interface GitIdentity {
	name: string;
	email: string;
}

export const defaultForgeSettings: Readonly<ForgeSettings> = {
	localCurrency: "AUD",
	monthlyPlanLocal: 30,
	planningInstructions: "",
	implementationInstructions: "",
	reviewInstructions: "",
	ciProvider: { kind: "local-act" },
	gitName: "",
	gitEmail: "",
};

import type { FileReader } from "./file.ts";

export interface BuildIdentity {
	commitSha: string | null;
	packageVersion: string | null;
}

export function normalizeCommitSha(value: unknown): string | null {
	return typeof value === "string" && /^[a-f\d]{40}$/i.test(value) ? value.toLowerCase() : null;
}

export function buildIdentity(value: unknown): BuildIdentity {
	const metadata = value as Partial<BuildIdentity> | null | undefined;
	return {
		commitSha: normalizeCommitSha(metadata?.commitSha),
		packageVersion: buildVersion(metadata?.packageVersion),
	};
}

export function buildVersion(value: unknown): string | null {
	return typeof value === "string" && /^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(value) ? value : null;
}

export async function readBuildInfo(path: string, readFile: FileReader): Promise<unknown> {
	try {
		return JSON.parse((await readFile(path)) ?? "null") as unknown;
	} catch {
		return null;
	}
}

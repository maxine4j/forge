import { filePathSchema, type DiffSection, type TicketDiff } from "@forge/contracts";

import { parseUnifiedHunks } from "./commit-reader.ts";
import { DiffSectionBudget } from "./diff-section-budget.ts";
import { GitOutputOverflowError, type IGitBinaryTransport } from "./git-transport.ts";

type DetailedSection = Extract<TicketDiff, { status: "ready" }>["committed"];

export interface IGitDiffClient {
	/** Read-only patch for trusted caller-supplied revisions; 100 files, 1000 lines, 256 KiB.
	 * Invalid paths, output bounds and unavailable patches set truncated; never return raw Git diagnostics. */
	section(path: string, revisions: string[]): Promise<DiffSection>;
	detailed(path: string, revisions: string[]): Promise<DetailedSection>;
}
export class GitDiffClient implements IGitDiffClient {
	constructor(private readonly git: IGitBinaryTransport) {}
	async detailed(path: string, revisions: string[]): Promise<DetailedSection> {
		return (await this.collect(path, revisions)).detailed;
	}
	private async collect(path: string, revisions: string[]): Promise<{ detailed: DetailedSection; patch: string }> {
		const result: Extract<DetailedSection, { status: "available" }> = {
			status: "available",
			files: [],
			truncated: false,
		};
		let combined = "";
		const prefix = [
			"--no-optional-locks",
			"--literal-pathspecs",
			"-C",
			path,
			"diff",
			"--no-color",
			"--no-ext-diff",
			"--no-textconv",
			"--no-renames",
		];
		let tokens: string[];
		try {
			tokens = (await this.git.run([...prefix, "--name-status", "-z", ...revisions, "--"])).split("\0");
		} catch (error) {
			return {
				detailed:
					error instanceof GitOutputOverflowError
						? { ...result, truncated: true }
						: { status: "unavailable" },
				patch: "",
			};
		}
		const budget = new DiffSectionBudget();
		for (let i = 0; i < tokens.length - 1; i += 2) {
			const status = tokens[i];
			const name = tokens[i + 1];
			if (!name || !filePathSchema.safeParse(name).success || !["A", "M", "D", "T", "U"].includes(status ?? "")) {
				result.truncated = true;
				continue;
			}
			if (!budget.takeFile()) {
				result.truncated = true;
				break;
			}
			const file: (typeof result.files)[number] = {
				path: name,
				status: status as "A" | "M" | "D" | "T" | "U",
				preview: { kind: "failed" },
			};
			result.files.push(file);
			try {
				const stat = await this.git.run([...prefix, "--numstat", ...revisions, "--", name]);
				if (stat.startsWith("-\t-\t")) {
					file.preview = { kind: "binary" };
					continue;
				}
				const raw = await this.git.runBytes([...prefix, "--patch", "--unified=3", ...revisions, "--", name]);
				let patch: string;
				try {
					patch = new TextDecoder("utf-8", { fatal: true }).decode(raw);
				} catch {
					file.preview = { kind: "binary" };
					continue;
				}
				const fragment = budget.takePatch(patch && !patch.endsWith("\n") ? `${patch}\n` : patch);
				// The hunk parser counts the final split segment as a line.
				const { hunks } = parseUnifiedHunks(fragment.text.slice(0, -1));
				combined += fragment.text;
				if (fragment.truncated) {
					result.truncated = true;
					file.preview = { kind: "truncated", hunks };
				} else file.preview = hunks.length ? { kind: "text", hunks } : { kind: "empty" };
			} catch (error) {
				if (error instanceof GitOutputOverflowError) {
					result.truncated = true;
					file.preview = { kind: "truncated", hunks: [] };
				}
			}
		}
		return { detailed: result, patch: budget.formatRawPatch(combined) };
	}
	async section(path: string, revisions: string[]): Promise<DiffSection> {
		const { detailed, patch } = await this.collect(path, revisions);
		if (detailed.status === "unavailable") return { files: [], patch: "", truncated: true };
		return {
			files: detailed.files.map((file) => ({ path: file.path, binary: file.preview.kind === "binary" })),
			patch,
			truncated: detailed.truncated || detailed.files.some((file) => file.preview.kind === "failed"),
		};
	}
}

import type { AgentPreview } from "@forge/contracts/agents";

type Preview = Readonly<AgentPreview & { url: string }>;

export class WebPreviewState {
	private readonly previews = new Map<string, Preview>();

	get(chatId: string): Preview | undefined {
		return this.previews.get(chatId);
	}

	view(chatId: string): AgentPreview | undefined {
		const preview = this.get(chatId);
		if (!preview) return undefined;
		return { revision: preview.revision, status: preview.status };
	}

	request(chatId: string, url: string): number {
		const revision = (this.get(chatId)?.revision ?? 0) + 1;
		this.previews.set(chatId, { url, revision, status: "requested" });
		return revision;
	}

	setStatus(chatId: string, revision: number, status: AgentPreview["status"]): boolean {
		const preview = this.get(chatId);
		if (!preview || preview.revision !== revision) return false;
		this.previews.set(chatId, { ...preview, status });
		return true;
	}
}

import { PrivateMcpHttpListener } from "../mcp/private-http-listener.ts";
import type { WebPreviewState } from "./preview-state.ts";
import { webPreviewServer } from "./tools.ts";

export class WebPreviewMcpListener extends PrivateMcpHttpListener {
	constructor(state: WebPreviewState, generateCredential: () => string) {
		super((chatId) => webPreviewServer(state, chatId), generateCredential);
	}
}

import { PrivateMcpHttpListener } from "../mcp/private-http-listener.ts";
import { backlogServer, type BacklogServices } from "./tools.ts";

export class BacklogMcpListener extends PrivateMcpHttpListener {
	constructor(services: BacklogServices, generateCredential: () => string) {
		super((projectId) => backlogServer(services, projectId), generateCredential);
	}
}

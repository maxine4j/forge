export interface ForgeConfiguration {
	owner: string;
	origin: string;
	dataDirectory: string;
	port: number;
	metricsPort?: number | undefined;
	importHosts: string[];
	ollamaRelayOrigin?: string | undefined;
}

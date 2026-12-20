declare module "terminal-kit" {
	export interface Terminal {
		alternateScreenBuffer(enabled: boolean): void;
		hideCursor(hidden: boolean): void;
		clear(): void;
		moveTo(column: number, row: number, format: "%s", text: string): void;
	}

	const terminalKit: {
		createTerminal(options: { generic: string; stdout: { write(text: string): boolean } }): Terminal;
	};
	export default terminalKit;
}

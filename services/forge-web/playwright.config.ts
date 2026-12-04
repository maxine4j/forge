import { randomInt } from "node:crypto";

import { defineConfig } from "@playwright/test";
export default defineConfig({
	testDir: "tests",
	fullyParallel: false,
	use: { viewport: { width: 1280, height: 900 } },
	webServer: {
		command: `pnpm dev --mode test --port ${randomInt(49_152, 65_000)} --no-strictPort`,
		// Playwright uses the captured URL as the default baseURL for its fixtures.
		wait: { stdout: /Local:\s+(?<PLAYWRIGHT_TEST_BASE_URL>http:\/\/127\.0\.0\.1:\d+\/)/ },
	},
	outputDir: "../../artifacts/forge-browser",
	reporter: "list",
});

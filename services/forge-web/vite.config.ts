import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import { buildInfo } from "../../scripts/build-info.mjs";
import { mockApi } from "./dev/mock-api.ts";

export default defineConfig(({ mode }) => ({
	define: { __FORGE_FRONTEND_BUILD__: JSON.stringify(buildInfo("forge-web")) },
	cacheDir: mode === "mock" || mode === "test" ? `node_modules/.vite-${mode}` : "node_modules/.vite",
	plugins: [react(), ...(mode === "mock" ? [mockApi()] : [])],
	optimizeDeps: mode === "mock" ? { include: ["react-markdown"] } : undefined,
	server: { port: 5174, strictPort: true },
}));

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

import { mockApi } from "./dev/mock-api.ts";

export default defineConfig(({ mode }) => ({
	cacheDir: mode === "mock" || mode === "test" ? `node_modules/.vite-${mode}` : "node_modules/.vite",
	plugins: [react(), ...(mode === "mock" ? [mockApi()] : [])],
	optimizeDeps: mode === "mock" ? { include: ["react-markdown"] } : undefined,
	server: { port: 5174, strictPort: true },
}));

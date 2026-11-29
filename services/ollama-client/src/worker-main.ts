#!/usr/bin/env node

import { run } from "@forge/backend-infrastructure/process-main";

import { startWorker } from "./worker-start.ts";

// The installer stamps the downloaded bundle with its source commit.
declare function forgeInstalledClientCommit(): string;

const clientCommit = typeof forgeInstalledClientCommit === "function" ? forgeInstalledClientCommit() : undefined;
run("ollama-relay-worker", (signal) => startWorker(signal, clientCommit));

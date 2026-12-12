# Forge Ollama client

On macOS, have Node.js 24 and `ollama` on your `PATH`. Pull a local Ollama model, then quit the Ollama app or stop its server so the worker can start its own server on port 11434. Get the HTTPS relay URL and pairing token from your [Forge relay deployment](../../docs/development.md#ollama-relay).

From the directory where you want the client and launcher, run:

```bash
curl -fsSL https://raw.githubusercontent.com/maxine4j/forge/main/services/ollama-client/install-ollama-client.sh | bash
```

Edit `run-ollama-client.sh` to set `OLLAMA_RELAY_TOKEN`, the relay URL, a unique worker ID, the context window in tokens, and `num_parallel` (Ollama's `OLLAMA_NUM_PARALLEL`, default 1). Keep the launcher private once it contains your token. Then run:

```bash
./run-ollama-client.sh
```

The worker starts `ollama serve` with `OLLAMA_KEEP_ALIVE=-1`, which disables time-based unloading so reusable context KV cache stays warm across idle periods. Memory or cache capacity pressure is the only automatic eviction trigger during normal operation.

Run the install command again to refresh the bundle from `main` and keep your launcher settings. The download needs no GitHub token and uses no npm configuration.
Restart the worker to load the new bundle. The installer pins the download to the
latest commit on `main` that updated the bundle. The running client reports that
full commit hash to Forge, where the Agents tab shows an abbreviated hash with
the full value on hover. Local builds omit the commit.

On macOS the worker also samples hardware identity, macOS and Ollama versions,
battery state, and system memory. Apple Silicon GPU utilization and combined
CPU, GPU, and ANE power are optional: set `OLLAMA_RELAY_MACOS_POWERMETRICS=1`
in the launcher to enable them. This runs
`/usr/bin/sudo -n /usr/bin/powermetrics -n 1 -i 500 --samplers cpu_power,gpu_power`;
the worker account must be permitted to run that exact command with sudo without
a password. If permission is denied or the hardware does not report the values,
those readings are unavailable and inference continues. The probe is disabled
by default. See [relay telemetry and retention](../../docs/development.md#ollama-relay).

## Rebuild the bundle

From the repository root, run:

```bash
nvm use
pnpm --filter @forge/backend-infrastructure build
pnpm --filter @maxine4j/forge-ollama-client bundle
```

Commit the regenerated `dist/forge-ollama-client.cjs` with changes that affect the worker bundle.

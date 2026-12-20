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

When stdin and stdout are terminals and `TERM` supports interactive output, the
worker shows live resource bars, usage history, relay and inference status,
the configured context window and parallelism, and recent logs. The memory
display identifies the reading as GPU memory or system RAM. Pass `--plain` to
the client to keep structured logs in an interactive terminal. Redirected output
also uses structured logs.

On macOS, the worker runs `nvtop --loop -d 10` when available on `PATH` and
accepts multiline JSON arrays from nvtop 3.x and record-separated versioned JSON
from nvtop 4.x. The interval is one second. The dashboard and relay reports share
the same collector across reconnects. If nvtop is missing, exits, stalls, or has
no usable GPU readings, the worker falls back and inference continues.

To enable fallback GPU utilization and optional combined CPU, GPU, and ANE
power on Apple Silicon, set `OLLAMA_RELAY_MACOS_POWERMETRICS=1` in the launcher.
The account needs passwordless sudo for exactly
`/usr/bin/sudo -n /usr/bin/powermetrics -n 1 -i 500 --samplers cpu_power,gpu_power`.
This probe is off by default and does not report GPU memory. System RAM,
hardware identity, macOS and Ollama versions, and battery state retain their
existing sources.

The GPU source for a sample is `nvtop`, `powermetrics`, `nvidia-smi` on
supported non-macOS hosts, or `unavailable`. Older workers can omit the field,
and older relays can ignore it, so either side can upgrade first. See the
[private relay contract](../../docs/development.md#ollama-relay) and
[owner-only Forge metrics contract](../../docs/foundation.md#relay-provider-metrics).

## Rebuild the bundle

From the repository root, run:

```bash
nvm use
pnpm --filter @forge/backend-infrastructure build
pnpm --filter @maxine4j/forge-ollama-client bundle
```

Commit the regenerated `dist/forge-ollama-client.cjs` with changes that affect the
worker bundle. The bundle includes its Terminal Kit profiles and license notices
and runs on Node.js 24 without adjacent assets or installed packages. See
[standalone bundle verification](../../docs/development.md#ollama-worker-bundle-verification).

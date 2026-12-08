#!/usr/bin/env bash
set -euo pipefail

install_worker() {
    bundle=forge-ollama-client.cjs
    launcher=run-ollama-client.sh
    repo=maxine4j/forge
    bundle_path=services/ollama-client/dist/$bundle

    temp_dir=$(mktemp -d ./.forge-ollama-client.XXXXXX)
    trap 'rm -rf -- "$temp_dir"' EXIT

    commit=$(curl -fsSLG "https://api.github.com/repos/$repo/commits" \
        --data-urlencode 'sha=main' --data-urlencode "path=$bundle_path" --data-urlencode 'per_page=1' |
        node -e 'const [entry] = JSON.parse(require("node:fs").readFileSync(0, "utf8")); process.stdout.write(entry?.sha ?? "");')
    if [[ ! "$commit" =~ ^[0-9a-f]{40}$ ]]; then
        printf 'Could not resolve the Forge Ollama client commit.\n' >&2
        exit 1
    fi
    curl -fsSL "https://raw.githubusercontent.com/$repo/$commit/$bundle_path" -o "$temp_dir/$bundle"
    printf '\nfunction forgeInstalledClientCommit() { return "%s"; }\n' "$commit" >> "$temp_dir/$bundle"
    mv -f -- "$temp_dir/$bundle" "./$bundle"

    if [[ ! -e "$launcher" && ! -L "$launcher" ]]; then
        cat > "$temp_dir/$launcher" <<'LAUNCHER'
#!/usr/bin/env bash
set -eu

export OLLAMA_RELAY_TOKEN="${OLLAMA_RELAY_TOKEN:-}"
relay_url="${FORGE_RELAY_URL:-}"
worker_id="${FORGE_WORKER_ID:-worker-a}"
context_window="${FORGE_CONTEXT_WINDOW:-164000}"
num_parallel="${FORGE_NUM_PARALLEL:-1}"

: "${OLLAMA_RELAY_TOKEN:?Set the Forge relay pairing token in this script}"
: "${relay_url:?Set the Forge relay HTTPS origin in this script}"

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
exec node "$script_dir/forge-ollama-client.cjs" \
    --worker-id "$worker_id" \
    --relay-base-url "$relay_url" \
    --context-window "$context_window" \
    --num-parallel "$num_parallel"
LAUNCHER
        chmod 700 "$temp_dir/$launcher"
        mv -- "$temp_dir/$launcher" "./$launcher"
    fi

    printf 'Edit %s to set the relay token, URL, worker ID, context window, and parallelism. Then run ./%s.\n' "$launcher" "$launcher"
}

install_worker

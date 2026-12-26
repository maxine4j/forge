# Forge development and deployment

## Build identity

Forge and the Ollama relay package `dist/build-info.json` with the commit SHA
and package version. The Forge backend metadata also captures the exact
`@openai/codex` pin from its package manifest. The frontend embeds its own
identity in the JavaScript bundle. Build tooling accepts a full `BUILD_SHA`
or reads the source checkout's HEAD during local builds. The SHA is unknown
when neither is available. Runtime reads the packaged metadata at startup.

CI passes `GITHUB_SHA` to both Dockerfiles. For a direct local Docker build,
pass `--build-arg BUILD_SHA="$(git rev-parse HEAD)"` from the source checkout
because the Docker context excludes `.git`. Use distinct full SHAs for verifying
the Forge and relay images. Set `EXPECTED_FORGE_BUILD_SHA` for `pnpm test:image`
and `EXPECTED_RELAY_BUILD_SHA` for `pnpm test:relay-image` to assert the supplied
values in the served bundle and APIs. See the [About contract](foundation.md#about-settings).

## Ollama relay discovery

Set `FORGE_OLLAMA_RELAY_ORIGIN` to the bare HTTP or HTTPS origin of the private relay listener, without credentials, path, query or fragment. The bundled deployment sets `http://ollama-relay:8081`; leaving the setting unset disables discovery. Forge polls immediately after startup recovery and every 30 seconds after an attempt, with a five-second deadline. The private `GET /providers` endpoint returns connected named workers as `{ providers: [{ workerId, contextWindow, concurrency }] }`, sorted by ID. Capabilities are null until telemetry arrives or when it becomes stale; fresh legacy telemetry defaults concurrency to 1. The public listener does not expose this endpoint.

The private inventory also includes `relayBuild: { commitSha, packageVersion }`
and an optional `clientCommit` on each worker. The last valid telemetry sample
on the current connection supplies the commit even when its resource readings
are stale. A new connection starts with an unknown commit. The About endpoint
reads this inventory on demand with a five-second deadline and redirects
disabled. Legacy inventories still supply worker IDs for About.

Discovery creates an Ollama provider at `<origin>/<workerId>/openai/v1` or updates capabilities on an existing active provider with the same case-insensitive name and normalized endpoint. Matching manual providers retain their IDs and owner settings; conflicts are logged and skipped. Retired records remain in history and a connected worker can receive a new provider ID. Missing workers, invalid responses and older relays returning 404 leave existing providers and last known capabilities intact. See [provider API and fields](foundation.md#model-providers).

With the local Forge and relay images built, `node services/forge/tests/relay-discovery-image-smoke.mjs`
starts both on an isolated Docker network and checks discovery and the About
inventory through the owner API using a named telemetry fixture with a custom
context window and client commit. It also accepts both expected build SHA variables.
After `pnpm build`, `node services/forge/tests/relay-discovery-local-smoke.mjs` exercises the same discovery path with the built services and a temporary SQLite database on the host.

## Development checks

### Phone installation

With Forge reachable through authenticated HTTPS ingress, open it in iPhone Safari
and use Share → Add to Home Screen. In Android Chrome, use the browser menu to
install the app. The installed app may prompt for ingress authentication separately.
See the [installation contract](foundation.md#navigation).

Browser push follows each platform's installation guidance. Chrome on Android
serves Web Push to both the installed app and ordinary tabs once the site is
installed or the user enables notifications; enroll from the Notifications page
after installing. iOS 16.4 or later delivers Web Push only to the Safari-installed
Home Screen app: install with Share → Add to Home Screen, then open Forge from the
Home Screen and enable browser push there. Plain Safari tabs cannot enroll. See the
[browser push contract](tickets.md#browser-push-notifications).

Physical device acceptance remains pending until tested on both devices. Record
device, OS and browser versions, then confirm the Forge name and icon, standalone
launch and authentication if prompted. Verify Tasks opens, navigation and reload
work, and ordinary browser access still works. In the installed Android app,
check the header and ticket composer against the status bar and gesture area,
including opening and closing the keyboard. Chromium automation does not prove
device installation or ingress authentication. Forge requires network access.
Real-device installation, visual presentation of delivered alerts, and background
delivery on physical devices remain unverified.

### Browser push verification

Automated checks use temporary SQLite, controlled clocks, synthetic subscriptions
and an injected `fetch`; they never call a live push provider and never touch
production Forge.

Unit tests cover the pinned `web-push` request output (aes128gcm encryption,
five-minute TTL, VAPID signature keyed by the stored pair), HTTPS VAPID subject
validation, the provider-host endpoint allowlist, response classification
(accepted/expired/failed), the delivery deadline, shutdown cancellation, VAPID key
pair persistence, subscription upserts and isolation, invalid endpoint/key
rejection, startup and enrollment baselines, bounded fan-out, recurrence with a
fresh identity, removal silence, provider-failure retention, expired-subscription
cleanup, queued-send membership rechecks, and the preview copy for every feed
condition including blank chat titles and the exact payload fields.

Integration tests (`services/forge/tests/integration/browser-push.test.ts`) cover
the owner-only public key (hidden for insecure origins), enrollment, status and
removal idempotency, cross-origin and non-owner rejection, VAPID keys and
subscriptions surviving a restart, new bell IDs reaching every enrolled
installation with startup and enrollment baselines, a real ticket plan-review
entry and a standalone chat approval reaching synthetic enrolled installations
with the expected copy and occurrence tags, and in-flight drain on shutdown.

Playwright checks cover the root service worker registering at the site scope,
synthetic push display for rich, legacy, partial and malformed payloads (actual
`showNotification` title/options and the client message, with per-field fallback
to the “Forge”/“New notification in Forge.” defaults), badge and tag
preservation, tap routing to `/notifications` (focus or open, even when the
payload supplies another URL), the manifest
and artwork metadata including the monochrome notification badge, the enable and
disable controls for the current installation, denied-permission and insecure-context
statuses leaving the feed usable, and iOS Add to Home Screen guidance fixtures.
Run them with `pnpm check && pnpm test && pnpm test:integration && pnpm build &&
pnpm test:browser` from the repository root. See
[browser push delivery](architecture.md#browser-push-delivery) for persistence and
egress requirements.

### Chat completion verification

Standalone chat completion notifications are verified entirely locally with
temporary SQLite, controlled clocks and controlled Codex events; no production
access or live push-provider calls are involved.

Unit tests use a fake clock and controlled Codex events to cover presence lease
renewal, expiry, replayed revisions, chat switching and unmount releases
(`chat-view-presence.test.ts`), live completion recording through the agent
service (`agent-service.test.ts`), excerpt normalization for control characters,
whitespace and Unicode truncation, and the additive SQLite migration, turn
deduplication and restart persistence (`notification-store.test.ts`).

Integration tests cover the completion feed over real SQLite and HTTP:
migration from the existing schema, owner and exact-origin enforcement, stable
deduplication per chat and turn, archival, bell invalidation, restart
persistence, and delivery through the existing dispatcher with an injected
sender (`notifications.test.ts`, `browser-push.test.ts`, `tickets.test.ts`).

The disposable SQLite growth fixture in `notifications.test.ts` compares empty
and mixed feeds with 0, 1,000 and 10,000 archived completion decisions. It
captures the metadata SQL, cursor and returned row count at the database
boundary and checks that SQLite uses an ID range search on the
[visible metadata index](architecture.md#notification-metadata).

Playwright checks cover presence reporting on focus, visibility, chat switching
and panel exit, plus bell count, `chat-completed` card copy, chat navigation and
archival (`tasks.spec.ts`). Browser push delivery uses the injected sender and
the existing service-worker tests. Run everything with
`nvm use && pnpm check && pnpm test && pnpm test:integration && pnpm build &&
pnpm test:browser` from the repository root. See
[pending notifications](tickets.md#pending-notifications) and
[notification metadata](architecture.md#notification-metadata).

### TypeScript MCP verification

The production dependency set pins `@modelcontextprotocol/sdk@1.32.2`,
`vscode-jsonrpc@10.0.0`, `vscode-languageserver-protocol@3.18.5` and
`typescript-language-server@6.1.0`. The image ships the compiled
`dist/typescript-lsp/main.js` bridge and those dependencies. Startup performs no
downloads. A separate installed TypeScript 7.0.2 fixture under
`/opt/forge-lsp-fixture` is used by the image smoke; it is outside project resolution
and is never a fallback compiler.

Unit tests cover resolution boundaries, compiler selection, protocol initialization,
document versions, stale diagnostic rejection, unsupported operations, crashes,
timeouts and read-only edit refusal. A test-only alias of the existing TypeScript
dependency pins 6.0.3 for the legacy adapter fixture. Credential-free integration
tests use real native and tsserver-based language servers in two checkouts with
identical source paths and different types, checking hover, references and
diagnostics before/after edits and config
changes. The pinned Codex test uses controlled local inference to persist history,
then repeats MCP isolation across thread resume and app-server restart and verifies
immediate unsubscribe closure without disturbing the other checkout. The integration
config compiles the bridge before its tests, so a manual `pnpm build` is no longer
required. Image smoke connects to
the shipped MCP bridge, lists all six tools and checks real hover/diagnostics.
See [tool contract](agents.md#worktree-typescript-tools),
[cleanup ordering](workspaces.md#language-server-release) and
[architecture](architecture.md#worktree-typescript-intelligence).

### Backlog MCP verification

Run the unit and integration suites below without live provider credentials.
The backlog tests use an SDK client, temporary SQLite, and the existing owner
services to verify persisted writes, project isolation, body and header checks,
workflow serialization, and listener shutdown. The pinned Codex integration
uses local controlled inference for catalog discovery and writes before and
after listener and app-server recovery.

See [agent tools](agents.md#project-backlog-tools),
[backlog write rules](tickets.md#agent-backlog-writes) and
[the private listener](architecture.md#private-backlog-mcp).

### Standalone web preview verification

Run the [development commands](#commands) with the pinned Node version. Install
the pinned Playwright Chromium before running the integration suite, as CI does.
Unit tests cover URL validation, chat-scoped credentials, preview state, route
authorization and bounded streaming. Integration tests exercise the pinned
Codex runtime with controlled local inference and use the packaged Chromium
against local fixtures. The annotation integration sends Chromium captures
through the messages route, chat service and validated Codex connection to a
controlled stdio peer. It covers both attachment-only batches and attachments
with composer text, and checks that invalid feedback stops before dispatch.
Production browser tests cover the native Chats frame
image, successive frames under the production CSP, held replacement streams,
request destinations, pane resizing, chat switching and ticket exclusions.
The production bundle test uses loopback fixtures to verify scaled mouse clicks
that follow links, touch taps that activate controls, and that letterboxed space
and annotation gestures do not send clicks. Route tests cover owner and origin
checks, coordinate validation and stale revisions.
Browser tests also cover phone and tablet preview tabs, viewport capture,
element and rectangle selection, multi-capture review, attachment-only send
with empty composer text, failed-send preservation and retry, per-chat draft
isolation, and the production CSP allowing the frozen data-URL capture image.

Image smoke starts a changing loopback fixture inside the running container and
uses local synthetic inference to request it through the standalone MCP tool.
The smoke client connects from the Docker host to Forge on the container bridge,
checks the owner-authorized viewer and reads successive JPEGs from the stream.
The smoke publishes no ports. It checks that Chromium runs as the service user
without its OS sandbox and uses the browser executable installed at image build
time.

**Renderer sandbox trade-off.** The preview browser launches with the Chromium OS
sandbox disabled (`chromiumSandbox: false` and `--no-sandbox`). Renderer isolation
then rests on the container boundary instead of Chromium's setuid-namespace
sandbox. This is required on hosts that restrict unprivileged user namespaces:
Ubuntu 24.04 sets `kernel.apparmor_restrict_unprivileged_userns=1` by default, and
a sandboxed launch aborts with `FATAL: No usable sandbox!`, so every preview status
settles to `unavailable`. Forge cannot change the host from inside the container,
so the alternative fixes stay host-side and outside our control: raising
`kernel.apparmor_restrict_unprivileged_userns`, loading an AppArmor profile that
grants `userns` to the packaged headless shell, or running Forge with the
restriction lifted. Keep the preview renderer as unprivileged as possible and never
run Forge as root; the renderer restrictions that do not depend on the OS sandbox
(no downloads, popups, permissions, service workers, non-HTTP(S) navigation, no
Forge cookies or host profile) still apply.

See [agent behavior](agents.md#standalone-web-preview-tool) and
[transport and renderer limits](architecture.md#standalone-web-preview).

### Request telemetry verification

`services/forge/src/codex/request-performance.test.ts` covers deterministic request aggregation,
duplicate/reordered exports, delayed token counts, missing timing, retries,
warmups, isolation, contract validation and real SQLite restart recovery.
`telemetry-receiver.test.ts` verifies authentication, paths, size limits and drain.
Credential-free integration tests launch the pinned Codex CLI against controlled
HTTP streaming and WebSocket inference endpoints, asserting runtime transport,
turn identity, output counts (including reasoning once), first-token timing and
saved measurements after reversed duplicate export delivery. The tests require
no provider credentials or additional dependencies.

Browser checks cover ticket planning, implementation and read-only
chat footers, live reset/partial/unavailable states, reopening and mobile tooltip
access. See [the measurement contract](agents.md#latest-turn-inference-performance)
and [private persistence boundary](architecture.md#private-request-telemetry).

### Quota recovery verification

Quota recovery checks use synthetic Codex replies, fake clocks and controlled API
responses. They never access production Forge and require no provider credentials.

Unit tests in `services/forge/src/tickets/` and `services/forge/src/codex/` cover
structured `usageLimitExceeded` detection with the stale-turn guard, the 5-hour and
weekly window identities from reported durations, simultaneous limits, missing
quota data, the 15-minute polling boundary, batched shared account reads,
exactly-once resume, restart recovery and the workflow store's due-wait selection.
Integration tests (`services/forge/tests/integration/ticket-workflow.test.ts` and
`notifications.test.ts`) cover the guarded reassignment route, Ollama-scoped
replacement selection, catalog order including retired and mixed providers, quota
notification copy and CTAs, archive resolution and races between automatic
recovery and reassignment. Browser tests (`services/forge-web/tests/tasks.spec.ts`)
cover the **Pending** board and header rendering, the shared quota details copy,
suppression of the generic failed-turn toast for a managed quota wait, both
notification CTA variants and duplicate-click safety against controlled responses.

Run the full local suite from the repository root before finishing a change here:

```sh
nvm use && pnpm check && pnpm test && pnpm test:integration && pnpm build && pnpm test:browser
```

See [the quota recovery contract](tickets.md#quota-recovery-pending) and
[Codex quota recovery](agents.md#codex-quota-recovery).

### Commands

Live update checks cover the owner and origin handshake, commit coalescing,
rollback silence and browser refresh without periodic board requests.
See [the live updates contract](foundation.md#live-updates).

Run `nvm use` from the repository root before the following commands. The root
scripts use pnpm workspace filters to run tools in each
[service and shared package](architecture.md#expected-source-and-package-structure).

```sh
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm test:integration
pnpm build
pnpm test:browser
pnpm image
pnpm test:image
```

Browser tests use controlled API responses in Chromium, including mobile layout,
account setup states and project recovery controls. They do not claim production
ingress authentication or live login. Install the repository's pinned Chromium
with `pnpm --filter @forge/forge-web exec playwright install chromium` if
needed. Screenshots/diagnostics live under ignored `artifacts/forge*/`.

### Pre-merge review verification

Run the full sequence from the repository root using the pinned toolchain.

```sh
nvm use && pnpm check && pnpm test && pnpm test:integration && pnpm build && pnpm test:browser
```

Use controlled agent and CI fixtures, disposable local Git repositories, and
browser test fixtures. The checks exercise the [review result and read-only
protocol](agents.md#pre-merge-review-turns), the [CI and Git merge gate](git-and-ci.md#pre-merge-review-gate),
and [ticket settings, repair, recovery, and Details](tickets.md#pre-merge-review).
Keep this verification local and leave live providers and production untouched.

### Optional performance checks

The opt-in measurement
`FORGE_BENCH_REPOSITORY_TREE=1 pnpm test:integration tests/integration/workspaces.test.ts -t "repository directory listing benchmark"`
compares the former blocking committed listing with the split listing and
last-commit enrichment flow using disposable local repositories, loopback HTTP,
and a counting Git transport. It reproduces the blocking baseline in a
test-only handler and reports median request-to-parsed-listing time plus Git
subprocess counts for the baseline, cold enrichment, and warm repeat visits.
Automated assertions use subprocess counts and request ordering; elapsed time is
reported, not gated.
The opt-in measurement
`FORGE_BENCH_TICKET_SCHEDULER=1 pnpm test:integration tests/integration/ticket-workflow.test.ts -t "ticket scheduler blocked queue benchmark"`
seeds 900 dependency-gated Ready tickets across two projects in a local SQLite
store and reports median and p95 tick duration, admission-lock entry delay,
critical-section duration, and `IDatabase` call counts for 10 warm-up and 50
measured ticks. Run it on the base and implementation revisions of the same
machine to compare before-and-after scheduler read costs; the counts are asserted
only by the unit tests, and elapsed time is reported, not gated.
The opt-in measurement
`FORGE_BENCH_AGENT_UPDATES=1 pnpm --filter @forge/forge test src/agents/agent-service.test.ts -t "sizing benchmark"`
replays one deterministic activity trace (240 coalesced refreshes of a 500-item
chat with a single growing assistant item) through both the former full-view
refresh and the incremental updates path. It reports UTF-8 response bytes,
bootstrap cost, item validations and transcript-clone counts for each path, plus
notification-path clones. The clone and validation counts are asserted; elapsed
time is reported, not gated.
The settled-view heap harness
`node --expose-gc services/forge/tests/settled-view-heap.mjs`
runs one `CodexAgentClient` per child process against a non-recording local RPC
fake and unique near-budget payloads, sampling `process.memoryUsage().heapUsed`
after explicit GC at warmup and after 100, 500 and 1,000 settled threads, with
and without worktree release, taking the median of three runs per variant. It
reports `medianViews` and `medianJournals` at every checkpoint and checks the
[cache and history contract](agents.md#interactive-agents) in every run. After
warmup the settle variant retains 32 views and 32 journals at each checkpoint,
and the release variant retains zero of each after release. Run it on the base
and implementation revisions on the same machine. Heap bytes are measurements,
with entry counts providing the pass criteria. Set `FORGE_HEAP_SNAPSHOTS=<dir>`
to write heap snapshots for investigating continued growth.
Epic coverage includes grouped unfinished rows, empty/completed sections, dialog
editing and child navigation, membership selectors, polling, keyboard disclosure,
storage recovery and mobile layouts. See [the epic contract](tickets.md#epics-and-grouped-backlog).
The image smoke uses disposable Forge data and nested Docker volumes and internal container HTTP,
with no host ports. It checks nonroot execution, restricted directories, real
Git/SQLite recovery, synthetic credential-home file persistence, bundled Codex
initialization/account-read, shipped gh flags and signed-out verification,
the exact `nvm use >/dev/null && pwd` command under Codex's shell environment,
orphan reaping, graceful signals, partial startup and listener failures. A separate
composition test uses a controlled Git CLI peer for a hanging remote fetch:
real HTTP/SQLite shutdown cancels its group and preserves a failed project for
explicit retry. It does not claim a live remote import or bypass HTTPS validation.
The image smoke supplies a controlled HTTP 401 response to the GitHub account
probe so the signed-out and credential-directory recovery checks are independent
of GitHub's anonymous API quota. The flag check runs the packaged gh binary.
Real credential persistence and successful live ChatGPT/GitHub login remain
manual checks.

Forge's `CI` workflow runs on pushes to branches other than `main` and on pull
requests. `Publish` runs on pushes to `main` and calls the reusable `CI` workflow
with image publishing enabled. Tag pushes trigger neither workflow. See
[Git hosting and CI](git-and-ci.md).

The GitHub-hosted image job removes the preinstalled Android and .NET SDKs
to make room for the Buildx export, Docker image import and nested smoke workloads.

`pnpm dev` builds Forge and its web GUI, then watches the backend;
set `FORGE_OWNER`, `FORGE_ORIGIN` and an absolute writable `FORGE_DATA_DIRECTORY`
first. This is a private proxy workload: browse through authenticated HTTPS PaaS
ingress. The standalone Vite server is used for controlled browser tests; it does
not inject a trusted application identity or provide an alternative login.

For isolated frontend iteration, run `pnpm dev:mock` from the repository
root and open `http://127.0.0.1:5174`. This builds only Forge's browser contracts
and starts Vite in explicit `mock` mode; no backend, database, credentials, or
container is required.
Vite serves deterministic HTTP fixtures for projects, accounts, repository
branches/files/history, project workspaces, changes, pull-request reviews and
project chat history with clarification requests. Open **Review the web preview**
under Forge Chats to see a streaming preview pane with a static mock frame.
Pipelines includes a completed
run with matrix build dependencies, mixed statuses and step logs. Tasks includes pending plan notifications,
a running ticket conversation and sample epics
and ticket planning conversations. Open TASK-14 in Chat to exercise the composer,
inference overlay and a seven-file [change summary](agents.md#following-chat-activity).
Settings → Docker containers includes two sample running containers with resource statistics.
TASK-1 includes a multi-file Diff fixture for scrolling and file navigation.
Open History on TASK-12 or TASK-14 to preview the working phase and milestone spinners.
Settings → Model providers shows quota-limited OpenAI and three sample MacBooks behind the
Ollama relay. The workers are busy, idle, and offline, with varied capabilities,
reservations, and recent usage. See [scheduler metrics](tickets.md#agent-scheduler-metrics).
The connected MacBooks show sample macOS telemetry, and Settings → Agents
shows the sample Planner and Local implementer with queue counts.
Settings → Costs includes a month of varied ticket and chat activity, provider
and phase estimates, archived tickets, and a weekly quota history with a future reset.
Commit history opens shareable commit pages with parent navigation, structured
replacement hunks, renamed files, mode changes and binary placeholders. Preview
fixtures support unified/split rendering and whitespace filtering. Commit browser
coverage captures desktop/mobile screenshots under `artifacts/forge-browser/`.
Both sample projects can be opened. Each has a Backlog, and the top navigation bell
opens the shared notification feed. Run `FORGE_MOCK_EMPTY_NOTIFICATIONS=1 pnpm dev:mock`
to preview the empty feed. File navigation and client-side editor drafts
work; all API mutations return 405 and no terminal session or
WebSocket execution is provided. Unknown API paths, identities, branches and
files return JSON 404 responses. Fixtures are not persisted. Normal Vite mode
does not install the mock routes, and production builds exclude the mock API
even when invoked with `--mode mock`.

## Backlog sorting verification

TASK-30 checks on 2026-11-14 used Node 24.22.0 and pnpm 10.34.7 after
`nvm use`. Formatting, lint, types and the production build passed. All frontend
unit tests passed, including status/activity precedence, overlapping flags,
archives, numeric keys and immutable sorting. The initial unit run had one
upstream Git sync timeout; that file passed all 17 tests with one worker and
`--testTimeout=30000`. Initial integration timeouts cleared with one worker and
`--testTimeout=60000`: all 40 tests passed.

Port 5176 was occupied, so browser checks used a temporary equivalent config on
5186, removed after verification. The full run passed 162/171 tests, including
all backlog/epic cases: shuffled sections, every activity rank, both filters,
archived Done tickets, child ordering, collapse/count preservation, polling with
an open ticket and all five compact layouts. Retrying the nine failures with
one worker and `--timeout=60000` passed six. The remaining desktop/mobile
task-settings navigation and toast retry failures match the unchanged-branch
failures recorded under [terminal verification](#terminal-keyboard-device-verification).
The production bundle/CSP case passed on retry.

The image build was stopped with 2.8 GB of disk space remaining. The attempted
image smoke failed because no `forge:dev` image was available. Image build and
smoke verification remain blocked by available disk capacity. See the
[sorting contract](tickets.md#agentic-ticket-board).

## Android Back verification

TASK-19 automated coverage uses Chromium at desktop and Android-sized layouts
for router history, tab restoration, modal ancestry and draft guards. Browser
history automation does not establish native Android gesture or dialog behavior.
Real Android Chrome verification is pending: no Android device is attached to
the implementation environment. Before release, record device and Chrome version
and verify Back with the keyboard open and closed, including nested confirmations,
repository/epic pickers, repeated gestures and dirty-form keep/discard. One gesture
must dismiss only the top native surface or traverse one router entry, without
also closing its surrounding modal. See [navigation](foundation.md#navigation).

## Responsive ticket verification

TASK-36 uses the pinned Node 24.22.0 and pnpm 10.34.7 toolchain. Chromium checks
cover Board, Backlog, Notifications, Agents, Costs, Config, Repos and repository sections
at 390, 690, 820, 1023, 1024 and 1280px. Geometry assertions check full-screen
coverage, centred placement, the 580px panel below navigation and the reduced
task area. Interaction checks cover board scrolling, keyboard traversal, dropdown
Escape priority, ticket switching, draft guards, archived/unavailable tickets,
reload/history, nested confirmations and toast rehosting. Resizing retains the
same ticket DOM node, chat draft, section and reading position; simulated keyboard
height and visual viewport offset are also checked.

The final serial responsive run passed all 31 cases, including archive behavior,
every geometry/page case, ticket switching, keyboard interaction, confirmations,
toast hosting, resize preservation and loading failures. It used one worker,
90-second test and 30-second assertion timeouts on an isolated server port.
Formatting, lint, types and the final production build passed.

The initial full browser run passed 183 of 221 tests. It included issues corrected
during implementation and page-startup/timeouts under concurrent test load, so
the full suite is not recorded as green. A serial six-case retry passed return
flows in Board/Backlog, stale eligibility, board scrolling and keyboard traversal,
responsive confirmations/toast hosting, and draft/section/chat preservation.
The unit suite passed before the final UI adjustments; a later Git sync timeout
passed all 17 tests on a one-worker retry with a 30-second test timeout.

The desktop/mobile Board-settings history tests and the toast request-retry test
also fail on unchanged commit `1458d0a`; they remain separate from ticket
presentation verification. See the existing [Android Back checks](#android-back-verification)
and [terminal verification](#terminal-keyboard-device-verification).

Physical target-phone fold/unfold, native keyboard and gesture verification remain
pending because no device is attached. Chromium simulation does not establish
those behaviors. See [responsive ticket presentation](tickets.md#task-navigation)
and [site-wide ticket URLs](foundation.md#navigation).

## Development databases

SQLite stores cost snapshots, epics, nullable ticket membership and independent
`TASK-n` and `EPIC-n` sequences. Ticket history initializes its tables additively
and bootstraps existing tickets idempotently; see [history recording](tickets.md#ticket-history).
This describes history initialization, without claiming migrations for unrelated
older schemas.

For an optional development reset, stop Forge and move `forge.sqlite`,
`forge.sqlite-wal` and `forge.sqlite-shm` together to a backup outside the active
data directory. Preserve repository/worktree directories and credential homes;
resource removal never erases them. Never delete an active database or credential
homes as part of an upgrade. Use an isolated data directory for throwaway tests.
See [architecture](architecture.md#persistence-and-recovery) and
[the board schema](tickets.md#agentic-ticket-board).

## Pipeline verification

### Automated checks

Run these commands from the repository root with the pinned Node.js version.

```sh
nvm use && pnpm check && pnpm build && pnpm test:browser tests/settings.spec.ts tests/pipelines.spec.ts
pnpm image
pnpm test:image
```

The image bundles checksum-verified act v0.2.97 for amd64/arm64 alongside the
existing Docker supervisor and nonroot application. Pipelines use digest-pinned
Ubuntu runner images on the internal daemon. Downloads require network access
but no live account credentials. See [the runtime limitations](git-and-ci.md#manual-local-pipelines).
Unit, real Git/SQLite integration and controlled browser tests cover discovery,
pinning, lifecycle, persistence, authorization, status parsing and polling.
The privileged image smoke also exercises real act workflows and runner Docker
commands against the internal socket, failed execution and recovery.

Controlled tests cover GitHub submission preflight, leased branch creation,
correlation to a run and attempt, restart recovery, rate limits, job results
and [GitHub Actions logs](git-and-ci.md#github-actions-logs). Browser fixtures
cover provider selection in settings, local and remote run forms, the matched
GitHub run and job links, and polled results.

### Disposable GitHub repository live check

Use an isolated Forge data directory and a private disposable GitHub repository
with Actions enabled. Link a GitHub account with the
[required permissions](git-and-ci.md#ci-provider-configuration) and select the
disposable destination in **Settings → CI providers**. Seed the Forge project
with a committed push workflow that includes `forge-ci/**` in its branch filters
and emits a distinctive log line. Submit it from Pipelines and check that the
generated branch points to the selected commit, the matched GitHub run is for
that branch and commit, and Forge shows the terminal run, job and step results
and the expected log line.

To verify [recovery](git-and-ci.md#github-actions-dispatch-and-recovery), restart
Forge after the generated branch appears and before the run settles. Confirm the
original deadline and one matching run for the generated branch after recovery.
Record the live result separately from the automated checks, including the run
identity, outcome and any gaps. Remove the disposable repository when finished
using an account authorized to delete it.

Live result (2026-12-04): An isolated Forge instance used the production HTTP
API, SQLite and linked GitHub account to run a synthetic workflow in the private
disposable repository `maxine4j/forge-pipeline-smoke-20261204-401ba`. Forge
restarted after the push, recovered with the original deadline, and matched
one GitHub run (`47275668111`, attempt 1) at the expected branch and commit
(`576a3f021fa2147183dfe66a36b93664cbe155c7`). The run, job and smoke step
succeeded, and the build logs contained `forge-live-smoke-ok`. Browser behavior
and retention expiry were checked separately in controlled tests. The private
repository remains because the linked credential lacks the `delete_repo` scope.

## Cost settings

The owner-only Costs page (`/costs`) and `GET/PUT /api/settings` persist `localCurrency` and
`monthlyPlanLocal`, defaulting to AUD and A$30. The currency must be one of the
supported billing currencies and price must be finite and nonnegative. Changes
apply to future turns. AUD-specific billing environment settings are removed.

The injected exchange-rate client uses Frankfurter's documented
[`/v2/rate/USD/{currency}` API](https://frankfurter.dev/llms.txt).
An injected SQLite cache retains publication date separately from fetch time,
expires after four hours and coalesces concurrent refreshes. USD uses rate 1.
Expired rates are never used on failures: usage and API USD costs remain available,
while conversion and effective costs are explicitly unavailable. Each dispatch
persists its billing/FX/model-rate snapshot. The
[model table](../services/forge/src/cost/api-pricing.ts) supplies USD rates per million tokens.
Before collection starts, Forge fills missing prices from this table and fills
missing Ollama benchmarks from the provider setting or the default model. The
migration preserves existing rate and FX snapshots. Startup also recovers
available duration and counters from matching rollouts and repairs inflated quota
intervals from stored observations. Each repair can be repeated safely.

Controlled HTTP, SQLite, unit, integration and browser tests require no live
credentials or FX service. They cover cache hits/expiry/persistence, provider
outages, concurrent refresh, immutable dispatch snapshots, repeated notifications,
phase isolation, weighted quota conservation, unavailable inputs and mixed
historical currencies. Preview fixtures show all three metrics and phase costs.
See [agent usage](agents.md#cost-and-usage), [ticket costs](tickets.md#ticket-cost)
and [settings access](foundation.md#navigation).

## Terminal keyboard device verification

TASK-27 automated Chromium coverage simulates phone VisualViewport shrinkage and
offsets, tablet layout shrinkage without VisualViewport, exact terminal bytes,
cursor modes, one-shot Ctrl, retained focus, horizontal overflow, disconnection,
dismissal and navigation cleanup. Unit tests cover thresholds, zoom rejection and
orientation baseline reset. The production CSP fixture also renders the toolbar.
See the [terminal contract](workspaces.md#slice-2-terminal-contract).

Implementation checks on 2026-11-14 used Node 24.22.0 and pnpm 10.34.7.
Formatting, lint, types, unit/integration tests, production build, terminal browser
tests, production layout and CSP checks passed. The full browser run passed
164/170 tests; six settings/task/toast cases failed outside the terminal cases.
The two task-settings navigation cases and toast retry case also failed on the
unchanged branch. Provider settings and repository multiselect passed isolated
retries. The ticket Details/chat settings completion case also failed on the
unchanged branch in two of three repeated runs, confirming an existing flaky test.
The image build was stopped with only 2.6 GB of disk space
remaining; image smoke could not run without the resulting `forge:dev` image.

Physical-device verification is **pending**: no Android or Apple devices are
available in the implementation environment. Before treating native keyboard
behavior as verified, test Android Chrome, iPhone Safari and iPad Safari with
docked keyboards: focus, pan the row, send shortcuts, rotate, dismiss/reopen,
switch tabs and navigate away. Record device/OS/browser versions and results
here. Rotation deliberately resets detection; dismiss/reopen the keyboard to
establish the new keyboard-closed baseline. Browser simulation cannot establish
native keyboard behavior. Floating keyboards are out of scope.

## Image and deployment

The runtime uses a digest-pinned `docker/sandbox-templates:codex` base. It retains the
template's preinstalled development tooling, including Git, gh, Python, Go and uv,
and runs the application as `agent`, UID/GID 1000, under a root Docker supervisor.
Forge supplies its tested Node 24.22.0 runtime,
lockfile-pinned Codex 0.171.0 (first on PATH), nvm 0.40.8 and the template's tini
as PID 1. Nvm lives at
`/opt/nvm`, writable by the runtime user, with Node 24.22.0 preinstalled and set
as its default. The global Bash login profile loads it even with Codex's
`HOME=/data`; `/bin/bash -lc 'nvm use >/dev/null && pwd'` works in a project
whose `.nvmrc` selects that version. Other Node versions require an explicit
`nvm install` and network access; the image does not auto-install project versions.
Additional nvm versions are ephemeral container files; `/data` remains persistent.
The supplied system Node still runs Forge itself. Template digest or dependency
changes require revalidation. Tini
reaps orphaned descendants. Process-group cleanup covers ordinary descendants;
deliberately escaped live processes are outside that application-level boundary.

### Docker workloads

The image includes Chromium runtime libraries for Playwright browser tests; projects still install their pinned browser binaries. The image bundles Docker Engine/CLI 28.5.2, Compose 2.39.4 and Buildx 0.28.0,
without adding application dependencies or removing development tools. Tini stays
PID 1; `main.ts` composes a privileged supervisor which starts dockerd as root and
Forge as UID/GID 1000 with supplementary groups cleared. Docker startup or runtime
failure leaves HTTP and [Board controls](tickets.md#agentic-ticket-board) available.
Shutdown allows Forge 18 seconds before Docker's 7 seconds, within the deployment's
30-second timeout. Docker is not automatically restarted after failure.
The pinned Docker image's `dind` helper prepares nested cgroups and mount
propagation before executing the daemon.

`resources.app.privileged: true` is the agreed descriptor contract. Deployment
requires the owner's separate PaaS implementation of that field first. Local
image smoke tests require a Docker host able to run `--privileged` containers.
Privileged DinD and agent access to its root daemon expand Forge's trust boundary
to the host kernel, despite the application remaining nonroot; this is trusted
owner execution, not hostile workload isolation. See [architecture](architecture.md)
and [agent execution](agents.md#interactive-agents).

Docker listens only on `unix:///run/forge/docker.sock` (agent group, mode 0660).
No host socket mount or Docker TCP listener is configured. Backend CLI calls
always use that endpoint, with curated environments, argument arrays, a 4 MiB
output limit and 15-second deadlines (120 seconds for pruning). Workspaces used
as bind mounts refer to paths inside Forge, so `/data/worktrees/...` is available
to the internal daemon. Cleanup never traverses or deletes bind-mounted paths.

The deployment mounts a dedicated PaaS volume at `/var/lib/forge-dind`, separate
from Forge's `/data` volume and the host Docker daemon's data directory. Provision
it on an overlay2-compatible filesystem such as ext4 or XFS with `ftype=1`. See
[Docker's overlay2 requirements](https://docs.docker.com/engine/storage/drivers/overlayfs-driver/#prerequisites).
The nested daemon uses `overlay2` with the classic image store
(`containerd-snapshotter=false`).

From inside the Forge container, verify the nested daemon's driver and root:

```sh
docker --host unix:///run/forge/docker.sock info --format '{{.Driver}} {{.DockerRootDir}}'
# overlay2 /var/lib/forge-dind/docker
```

The new data root starts empty on rollout. Recreate any existing nested VFS images,
containers and Docker volumes. Startup removes and recreates the `docker` child
directory on the dedicated volume and clears `/run/forge-docker`, the socket and
pidfile. Restart and container replacement discard nested workloads, images,
volumes and caches while preserving the parent mount, `/data` and credentials.
Every committed transition of a ticket into Done also triggers a full reset of
the shared nested daemon. The supervisor checks the deletion roots, stops dockerd,
then checks again for symlinks or mounts at or below the deletion roots before
removing them, the pidfile and socket. It spawns a replacement daemon and only
acknowledges once its socket answers. Workloads belonging to other tickets are
interrupted globally; agents recreate their Docker resources after the daemon
returns. The reset request is recorded in the same SQLite transaction as the
Done move, so a rolled-back transition enqueues nothing; pending requests
survive a Forge restart and drain in insertion order, one serialized cycle at a
time. A failed reset keeps the committed Done status and merge result intact,
retains the pending request and retries after a short bounded delay. The reset
only ever touches the fixed nested runtime targets; host Docker resources and
`/data` (including workspace bind-mount contents and credentials) are never
removed. See [ticket Done transitions](tickets.md#docker-containers).
Both reset callers — the confirmed [Docker storage reset](foundation.md#disk-usage) and the
ticket Done transition — measure the allocated bytes below the nested data root, once after
the retired daemon stops and once more after the replacement answers, and report the
nonnegative difference. Each hard-linked inode counts once, symlink targets are
skipped and entries on another device are left out; a missing data root measures
zero, while an incomplete scan reports an unavailable measurement (`null`) instead
of bytes.

The privileged image smoke covers nested builds, Compose, networking, bind mounts,
statistics, both cleanup modes, shared-resource survival, the internal socket,
UID 1000, and preservation of Forge data, credentials and host Docker resources
across restart. It exercises both full nested resets: the confirmed settings
reset seeds an image, a running container, a data-bearing volume and build cache,
then checks the positive measured reclaimed bytes, the replaced daemon, complete
removal and a successful subsequent nested command; the ticket Done reset remains
a regression check. These require real privileged Docker validation; mocked
browser and service tests cannot prove them.

The image includes a Forge-managed identity file from Git's system configuration.
Saving a name and email in [Settings → Git](foundation.md#forge-settings) updates the
default author and committer for new Git commands across the container, including
all Codex agents and workspace terminals. Normal Git configuration precedence
applies in shells. Forge's restricted Git commands receive the same identity
explicitly. The application restores the identity from SQLite before serving
requests after container replacement. Native development leaves the host's Git
configuration alone.

`forge.sd.yaml` gives the primary Forge app private ingress, one replica, recreate rollout and persistent
`/data`, with no HTTP host ports. Its deployment defaults set `FORGE_OWNER` to
`maxine4j`, derive `FORGE_ORIGIN` from `https://${SERVICE_DOMAIN}`, and allow
credential-free HTTPS imports from `github.com` through `FORGE_IMPORT_HOSTS`.
The [Ollama relay](#ollama-relay) requires a service secret. The production cluster must allow `maxine4j`
through its GitHub login and provide authenticated HTTPS ingress on port 443.
For another deployment, edit the literal owner, origin or exact DNS import
allowlist as appropriate; an empty import allowlist disables remote imports.
The [PaaS service secret file](https://github.com/maxine4j/homelab-paas/blob/main/docs/configuration.md#environment-variables-and-secrets)
can supply an environment value only when its descriptor entry uses `secret: true`;
undeclared secret-file entries are not injected. Keep credentials out of literal
descriptor values. Private-repository imports remain unsupported, including after
GitHub account sign-in.
Build locally with `pnpm image`. Both image builds use the repository root as
their build context and select the Dockerfile in the corresponding service.
GitHub Actions publishes
`ghcr.io/maxine4j/forge` alongside the independent checks and image validation
jobs. CI also runs on every push and pull request; pushes to `main` and release
tags additionally invoke CI through the publishing workflow. Publishing can
succeed even when validation fails. A push to `main` publishes the full commit
SHA and `latest`. A `vX.X.X` tag publishes the full SHA and release tag. The root
descriptor selects the image by its full commit SHA.
Configure the platform to read the descriptor from this repository and retain
the [Forge ingress trust boundary](foundation.md#slice-1-foundation-contract).

### Forge metrics and dashboards

The Forge web resource opts into VictoriaMetrics discovery on port 9091 at
`/internal/metrics`. `FORGE_METRICS_PORT` enables the separate listener and
defaults to disabled. The listener is reachable over the private workload network.
The [official Prometheus Node.js client](https://github.com/prometheus/client_js)
serves the scrape from an isolated registry.

The PaaS provisions one [Forge dashboard](../dashboards/usage.json) using the
`victoriametrics` datasource. The dashboard uses Grafana row headings for its
five sections and defaults to the last six hours. The time picker controls the
history shown. Each point in a `24h` series summarizes the prior 24 hours of
saved measurements. See the [PaaS dashboard resource contract](https://github.com/maxine4j/homelab-paas/blob/main/docs/configuration.md#dashboard-resources).

**Usage and costs** shows OpenAI weekly allowance buckets and reset times from
fresh quota samples, estimated API-equivalent USD costs, and estimated OpenAI
subscription cost. Input, output and cached input tokens by provider appear in
separate panels with independent scales. Estimated costs use the saved billing
and quota attribution described in
[cost and usage](agents.md#cost-and-usage). Token totals include known turn counts
and use recorded request counts for missing input or output.

**Agent performance** shows measured [time to first token and generation throughput](agents.md#latest-turn-inference-performance),
total model request time, elapsed agent turn time including tools and waits, and
terminal outcomes. Request metrics use requests completed within the window.
Usage, cost and turn metrics use turns started within the window.

- **Agent queue** shows median and 95th-percentile waits for ticket phases
  that started running in the preceding 24 hours. Pending charts show the
  current count and oldest age. The provider is unassigned until the scheduler
  picks one. Queue time includes dependencies, pauses, capacity waits and setup.
  See [scheduler metrics](tickets.md#agent-scheduler-metrics).
- **Agent time** shows model request time, tool execution, approval waits
  and clarification waits. Approvals take priority over clarification when both
  are open. Either wait takes priority over tool time, and parallel tools count
  once. Activity time covers intervals that end in the preceding 24 hours.
  Model request duration comes from independent telemetry. See
  [agent measurement semantics](agents.md#latest-turn-inference-performance).
- **Agent reliability** shows Codex retry notifications, scheduler
  retries that reached running, failed dispatches and turns, tool failures and
  interrupted turns. Failed tools and provider retries can occur on a successful
  turn. Known causes use structured signals, including quota, rate limit,
  provider error, timeout and tool failure. Unknown causes remain visible.

### Ollama relay

The descriptor adds a separate `ollama-relay` resource. Its public HTTPS host is
`ollama-relay.forge.<base-domain>`. Port 8080 serves `GET /health` and the
authenticated `/pair` WebSocket upgrade. The health check reports listener
availability even when workers are offline. Private port 8081 serves
`POST /{workerId}/openai/v1/responses` and `GET /{workerId}/openai/v1/models`
through the shared service Docker network. There are 16 named pairing slots and
every `/pair` upgrade requires a valid `X-Forge-Worker-Id` header.
Worker IDs contain 1–63 lowercase ASCII letters, digits, or hyphens and begin
and end with a letter or digit. A duplicate live ID receives HTTP 409 and
a new ID at capacity receives HTTP 503.
The private model-list route forwards the connected worker's `{ data: [{ id }] }`
body unchanged, while `/v1/models` stays 404 on both listeners. Forge reads that
route as the source of truth for its Ollama model options and no longer accepts
free-text Ollama tags; see [model providers](foundation.md#model-providers).
The [Agents health check](tickets.md#named-agents) requires a fresh local Ollama
readiness report from the named worker on the configured relay. It runs outside
the inference queue.
Treat that network as trusted for inference requests.

Private `GET /{workerId}/health` returns `workerId`, `status`, and the relay's
ISO timestamp `receivedAt` (null before the first sample). A fresh ready worker
returns 200. Starting, unhealthy, stale, and offline workers return 503.
`GET /{workerId}/metrics` returns 503 before the first report and 200 for an
available snapshot, with `freshness` set to `fresh`, `stale`, or `offline`.
The client samples immediately on pairing and waits 15 seconds between reports.
Reports become stale after 45 seconds. The relay retains the latest sample for
each live worker and up to 16 recently disconnected workers for five minutes.
Both routes return 404 for unknown or expired IDs. A reconnect starts with a
fresh queue and no report.

macOS workers can include allowlisted hardware identity, operating system and
Ollama versions, battery state, and combined CPU/GPU/ANE power in the private
snapshot. The checked-in worker and standalone bundle share one nvtop-backed
resource collector between the terminal dashboard and pairing reports,
including plain mode. A sample-level priority places nvtop before the
configured powermetrics probe on macOS only when nvtop has no usable
snapshot; a memory-only nvtop sample keeps its `nvtop` source and utilization
stays unavailable if no device reported it. The non-macOS `nvidia-smi` path
and the wire format are unchanged.
The optional powermetrics probe requires passwordless privileges for the exact
command in the [worker guide](../services/ollama-client/README.md).
Optional `gpuDataSource` describes the current GPU readings and accepts `nvtop`,
`powermetrics`, `nvidia-smi`, or `unavailable`. Receivers omit unknown values and
retain otherwise valid telemetry. Older workers can omit the field, and older
relays can ignore it. The worker and relay can upgrade in either order. Forge
reads matching workers on demand through the private relay listener. See
[owner-only provider metrics](foundation.md#relay-provider-metrics).
See also [model providers](foundation.md#model-providers).

Readiness requires the worker to get a valid response from its local Ollama
`/api/tags` within two seconds with at least one installed local model. A failed
probe reports the worker as unhealthy. The worker closes its relay connection
when its Ollama process exits. Installed workers also report the Git commit that
supplied their client bundle. Metrics include the configured
context in tokens, host total and free memory, and the count, total memory
and VRAM of running models reported by [Ollama's running-model API](https://docs.ollama.com/api/ps).
Where `nvidia-smi` is available, GPU metrics include utilization percent and used
and total device memory. All memory values are in bytes. Unavailable readings
are null or, when there are no GPU readings, an empty GPU list.

Pairing limits each client IP to five failed bearer checks before a cooldown;
the fifth failure returns 401 and subsequent attempts return 429 with a
`Retry-After` in seconds. Cooldowns escalate from 15 and 30 minutes through
1, 2, 4, 8, 16 and 32 hours, capped at 32 hours. A successful token check
clears history even if a worker is already connected. Seven days without a
failed or blocked attempt also clears it; blocked attempts do not extend the
cooldown. Partial counts persist until reset. State is in memory per relay and
is lost on restart or least-recently-active eviction at 10,000 addresses.
The rightmost `X-Forwarded-For` address is selected, following the ingress
[append convention](https://www.envoyproxy.io/docs/envoy/latest/configuration/http/http_conn_man/headers#x-forwarded-for).
Missing or invalid forwarding falls back to the socket address and warns once
per relay instance; an unusable socket address yields 400. Additional proxies
may share a bucket, and forwarded values can be spoofed until ingress is corrected.
The worker retains its existing reconnect behavior.

1. Provision `OLLAMA_RELAY_TOKEN` in `/etc/homelab-paas/env/forge.env` before
   deploying. Use a random value of 32–256 URL-safe characters, such as 32 bytes
   encoded as hex. Grant the deployment registry pull access to
   `ghcr.io/maxine4j/forge-ollama-relay`. Relay publication runs independently
   of validation and can succeed when validation fails. A push to `main`
   publishes the full commit SHA and `latest`; a `vX.X.X` tag publishes the
   full SHA and release tag.
2. Confirm the public `/health` returns 200 and a public
   `POST /worker-a/openai/v1/responses` returns 404. On each worker host,
   install Node.js 24, Ollama and a local model. Follow the
   [worker installation guide](../services/ollama-client/README.md) to download
   the single-file bundle from `main` and configure its launcher with the relay
   HTTPS origin, a unique worker ID, the pairing token and the context window.
3. Confirm Forge has discovered the named [Ollama provider](foundation.md#model-providers)
   for each worker and use the installed model tag. Verify a streamed
   tool-call round trip with a new test agent before routing regular work to the
   relay. The worker starts local-only Ollama on `127.0.0.1:11434` with
   single-request parallelism. Use `--context-window <tokens>` to override the
   164000-token default passed to Ollama as `OLLAMA_CONTEXT_LENGTH`, and
   `--num-parallel <count>` to override the single-request default passed to
   Ollama as `OLLAMA_NUM_PARALLEL`; discovered providers adopt that value as
   their initial `maxConcurrentAgents` scheduling limit.

The Alpine relay runs as a nonroot user with limits of 0.5 CPU and 192 MiB.
Each worker runs one inference at a time by default and holds up to four requests for 30 seconds,
with a 16 MiB per-request limit and a 32 MiB combined request budget. The active
request has a 10-minute deadline. A disconnected worker fails active and queued
requests. To rotate the token, update the PaaS secret atomically and wait for the
relay to be recreated, then restart each worker CLI with the new token. Recreating
the relay closes all pairings and interrupts in-flight inference.

To build and smoke-test the image locally:

```sh
nvm use
docker buildx build --platform linux/amd64 -f services/ollama-relay/Dockerfile -t forge-ollama-relay:dev --load .
pnpm test:relay-image
```

### Ollama worker bundle verification

Rebuild from the repository root using the [worker guide](../services/ollama-client/README.md#rebuild-the-bundle).
Copy only `forge-ollama-client.cjs` into an empty directory outside the checkout.
Use Node.js 24 with `NODE_PATH` unset, a stub `ollama serve` on loopback, and a local
TLS relay with a test token and a trusted test certificate. Run the copy in
a pseudo-terminal with `TERM=xterm-256color`. Verify resource bars and history,
the memory series label, context window, relay status, and log visibility.
Forward a request and check the active and idle states. Drop the pairing
and check reconnection. Resize the terminal and verify the layout remains
usable. Check cursor and screen restoration on Ctrl-C, SIGTERM, and fatal
startup or runtime errors. Repeat with `--plain` in the pseudo-terminal and
with redirected output, and check that each produces structured logs without
terminal escape sequences. Check all output for the test token and a unique
marker from the request body.

The Linux fixture run with Node.js 24.22.0 covered both memory labels using
an `nvidia-smi` stub and its absence. The copied bundle passed resize, relay
reconnect, inference success, failure and cancellation, and terminal restoration
on signals and fatal errors. Dashboard and structured logs excluded the test
credentials and request marker.

For image packaging, run `pnpm image` and `pnpm test:image`, the
[relay image smoke](#ollama-relay), and the
[local and image relay discovery smoke checks](#ollama-relay-discovery).

On a non-production Mac, compare dashboard, private relay
(`GET /{workerId}/metrics`), and Forge provider card readings during idle and
active inference to `nvtop --loop -d 10`, then repeat with nvtop absent from
the worker's `PATH` to exercise the configured fallback. Record macOS and
nvtop versions, the fallback source, and readings the hardware does not
report. Real macOS readings and fallback comparison are pending a
non-production Mac.

## Named-provider upgrades

Startup runs `ticket-provider-reservations-v1` after the named Agent migration
and before agent or scheduler recovery. It wraps saved single-model Agents in
one-entry `models` lists, including implicit Codex defaults, sets existing
provider limits to 1 where unset, and backfills reservations from existing phase
pins and thread routing. Unfinished phases and resets still stopping retain
their occupancy, even above the configured limit. Ticket assignments, threads
and routing are preserved. Board initialization removes the former `maxAgents`
column and preserves dispatch state. See [ticket scheduling](tickets.md#agentic-ticket-board)
and [provider settings](foundation.md#model-providers).

Startup runs the `task-agents-v1` migration after `named-model-providers-v1` and
before recovery. It creates reusable Agents from legacy provider defaults and
per-ticket configurations, converts saved phase selections to independent IDs and
preserves existing routing pins and thread settings. Bulk writes keep all agent,
ticket, workflow and provider changes in the same transaction as the migration
marker, including upgrades with more than 100 affected records.
Implicit Codex model choices can remain unresolved in migrated records until dispatch.
Existing conversations, credentials, and recorded turn prices are preserved.
See [named Agents](tickets.md#named-agents) and [provider configuration](foundation.md#model-providers).

TASK-39 kept planner selections in the existing top-level execution settings and
adds optional implementation selections in the same JSON column. Missing settings
inherit the planner. Workflow reads normalize legacy attempt-wide provider snapshots
to both phase snapshots before recovery and subsequent saves. Existing agent
records and inference routing remain unchanged; no turns are replayed. New phases
pinned independently, while linked implementation reused pinned planner routing.
See [ticket settings](tickets.md#ticket-execution-settings),
[default resolution](agents.md#codex-harness-and-lifecycle) and
[architecture](architecture.md#persistent-resources).

TASK-34 adds `model_providers` and the versioned
`named-model-providers-v1` migration. Startup initializes legacy tables, runs the
migration transaction, then begins scheduler recovery. Fresh databases stay empty.
A persisted marker prevents retirement or restart from recreating providers.

Legacy settings/account setup become **OpenAI**, retaining defaults and credential
homes. Complete legacy Ollama configuration becomes **Ollama**. Unstarted tickets
inherit the former global selection. Existing agents remain unchanged; underway
attempts are seeded from their original agent configuration, with missing provider
meaning OpenAI. Unmatched routing remains recoverable without inventing selectable
providers. Removal only retires records and never touches credential homes,
conversations or workspaces. Back up persistent data as described under
[development databases](#development-databases).

See [architecture](architecture.md#persistent-resources),
[Settings/API contracts](foundation.md#model-providers),
[agent recovery](agents.md#codex-harness-and-lifecycle) and
[ticket selection](tickets.md#ticket-execution-settings).
Controlled tests cover migration idempotency, active uniqueness, retirement and
re-addition, explicit selection, immutable attempts, routing, credentials,
permissions, costs and concurrency. Live device verification and Ollama inference
remain manual checks using owner-provided services.

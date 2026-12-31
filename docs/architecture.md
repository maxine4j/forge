# Forge architecture

## Product and stack

Forge is an all-in-one agentic development platform: local Git hosting, a Kanban
board, pull requests, a browser IDE, and Codex agent interaction in one web GUI.
Each project owns one repository, tickets and epics. The global Backlog lists tickets
across projects. Home Overview at `/` lists active tickets, Home Board at `/board`
orders tickets across projects, and each project Board shows its own tickets. See
[ticket persistence and execution](tickets.md#agentic-ticket-board), the
[home queue contract](tickets.md#global-active-tasks-home) and
[navigation](workspaces.md#slice-2-integrated-manual-workspace-and-pr-review).

- Build using Node.js 24, TypeScript ES
  modules, pnpm, Koa, React, Vite, Zod, Pino, Vitest, Playwright, and Oxc stack.
- Use SQLite for application metadata and local Git repositories for source data.
- Keep the frontend and browser-safe contracts as packages in the workspace.
- Run one Forge Node.js application in one container. The application serves the
  built frontend, HTTP API, live connections, Git HTTPS endpoints, and background
  scheduler. Codex CLI, Git, terminals, and project commands run as child
  processes inside that same container; this is not literally one OS process.
- A root supervisor runs a dedicated Docker daemon alongside the nonroot Forge
  process. Workload containers are disposable and share Forge's trusted-owner
  boundary. Never mount a host Docker socket. See [deployment](development.md#docker-workloads)
  and [Board cleanup](tickets.md#docker-containers).
- Do not add a separate runner service, custom model-provider layer, or custom
  agent tool-execution loop.
- The optional inference path through the [Ollama relay](development.md#ollama-relay)
  forwards the existing Codex provider's Responses traffic to the selected
  local Ollama worker. Each named pairing has its own inference queue and
  in-memory health and metrics snapshot on the private relay listener.
- Ask the owner before adding third-party dependencies. Pin Codex CLI and any new
  dependencies to tested versions.

## Layered architecture

```text
HTTP / WebSocket / Git protocol adapters / background tasks
                          |
                    Domain services
                          |
                 Store and client interfaces
                          |
               SQLite / Git / Codex / GitHub / PTY
```

- Entry points validate transport input, call services, and map results and errors.
- Services own authorization, invariants, workflow transitions, and coordination.
- Stores own persistence commands, transactions, serialization, and validation.
- Clients own infrastructure protocols, external-data validation, and translation
  of infrastructure failures into documented caller-facing failures.
- Use classes with constructor-injected interface dependencies. Colocate each
  component's interface with its implementation. Shared module data types belong
  in `types.ts`; shared module errors belong in `errors.ts` when needed.
- Keep framework objects, SQL driver values, and Codex protocol types inside their
  adapters. Public contracts use validated plain values.
- Inject clocks, IDs, timers, configuration, and side effects. No service locators,
  hidden application singletons, or application-module mocks.
- `main.ts` handles process lifecycle. `start.ts` loads configuration, constructs
  dependencies, initializes resources, and registers cleanup.
- Use `@forge/backend-infrastructure` for filesystem, YAML, timer, and logging
  boundaries.

### Forge log capture

The HTTP application constructs an injectable stdout/stderr tap in `main.ts`.
Its writers attach on the first subscription and restore on the last
unsubscribe, dropping any partial lines. The tap frames LF and CRLF per source,
preserves split UTF-8, and substitutes a notice for each line over 16 KiB.
Original runtime writes continue with their existing arguments, callbacks and
backpressure behavior. The tap has no replay buffer or persistent storage and
only observes writes through the HTTP application's Node.js streams. Output
written by the supervisor, relay, Codex, terminals and workloads stays with
those processes.

The Settings router shares one subscription among viewers, redacts credentials
before SSE fan-out, and omits known private account and CLI diagnostics from
the streamed records. Disconnects abort the viewer's heartbeat, and shutdown
closes viewers before waiting for HTTP to drain. See the
[Settings and API contract](foundation.md#forge-logs).

## Persistence and recovery

### Provider admission

Ticket admission, standalone turn claims, and provider limit changes use the
same serialization boundary. Checks count SQLite ticket reservations and
standalone thread claims against the current provider limit before either
workload can claim capacity. The board-wide In progress cap counts non-archived
In progress ticket statuses in the same critical section before a Ready ticket is
saved as In progress; see [Agentic ticket board](tickets.md#agentic-ticket-board).
Ticket dependencies gate admission earlier in that same serialized path: the
scheduler skips a Ready ticket until every saved `dependencyIds` prerequisite
is Done, and that check runs before the ticket claims any capacity, so a
blocked ticket reserves nothing. See
[ticket dependencies](tickets.md#ticket-dependencies).
Ready admission scans the global queue in priority, then stored position, then
numeric ticket key order, skipping candidates that cannot dispatch. When the In
progress count equals the cap, a dispatchable Ready P0 can displace the
lowest-priority feasible In progress ticket; at most one unsettled preemption
intent is persisted at a time, and confirmed settlement releases the victim's
reservations and requeues it at the top of Ready in one transaction. See
[ticket priority and P0 preemption](tickets.md#ticket-priority-and-p0-preemption).
First sends check capacity before catalog lookup
and recheck before persisting a claim. Catalog lookup and execution RPCs run
outside the admission lock.

**Release concurrency locks** shares this serialization boundary with admissions.
It clears all ticket reservations, including archived tickets, and standalone
claims for the selected provider in one SQLite transaction, then wakes the
scheduler after commit. A failed transaction releases neither kind of claim.
Admissions therefore observe the release in order. See the
[provider editor](foundation.md#model-providers),
[ticket accounting](tickets.md#agentic-ticket-board), and
[standalone recovery](agents.md#interactive-agents).

Standalone claims are optional, indexed provider IDs on thread records.
Startup counts existing claims and restores identifiable legacy active threads
before accepting work. Recovery never replays a turn. It retains uncertain
claims until it can confirm settlement. Releasing a standalone claim wakes
ticket dispatch. See [ticket priority fallback](tickets.md#agentic-ticket-board)
and the [standalone API](agents.md#interactive-agents).

### Worktree TypeScript intelligence

Forge owns a read-only stdio MCP bridge under `services/forge/src/typescript-lsp`, with separate
MCP, language-client, runtime-resolution and process adapters. `main.ts`/`start.ts`
own construction and lifecycle; filesystem, timers and process boundaries are
injected. No shared language-server state or new persistence/API is introduced.
Each bridge verifies its canonical root against process cwd. Every compiler uses
that cwd and that exact LSP root/workspace folder, even when its installation is
symlinked into a package-manager store. See [tools and lifecycle](agents.md#worktree-typescript-tools),
[workspace release](workspaces.md#language-server-release) and
[verification/packaging](development.md#typescript-mcp-verification).

### Private backlog MCP

The Forge backend serves stateless Streamable HTTP at `/mcp` on a separate
ephemeral `127.0.0.1` listener. Each authenticated request gets its own SDK
server and transport. The listener checks Host, Origin when present, bearer
authentication and the 64 KiB body limit before dispatch. Process-local bearer
credentials map to one project each and expire at restart. Forge supplies the
owner actor internally and keeps credentials out of its public API and tool
results. This scope enforcement assumes Forge's single-owner runtime trust model.

Startup opens the listener after constructing ticket and epic services and
before agent recovery. Shutdown closes admissions and drains accepted requests
and transports before closing SQLite. See [agent tools](agents.md#project-backlog-tools),
[write rules](tickets.md#agent-backlog-writes) and
[verification](development.md#backlog-mcp-verification).

### Private remote test MCP

The [Implementer tools](agents.md#implementer-remote-test-tools) use a
private loopback listener and process-local bearers tied to durable Forge
thread IDs. Forge initializes the SQLite job store and opens the listener
before supplying runtime options to Implementers. Local snapshot refs and
SQLite dispatch checkpoints let Forge resume observation after agent and
ticket recovery. Shutdown closes MCP admission and stops local observation
before the agent, Git and database dependencies close.

The service reuses GitHub Actions dispatch and run matching. Its durable job
and steering decisions live separately from pipeline runs and merge checks.
See the [snapshot and runner contract](git-and-ci.md#implementer-remote-tests).

### Standalone web preview

The [standalone web preview tool](agents.md#standalone-web-preview-tool) uses
stateless Streamable HTTP on a separate, private loopback MCP listener. Each call
authenticates with a process-local bearer credential scoped to one standalone
Forge chat ID. Forge keeps each chat's latest target, revision and status in
process memory. Only the current revision can receive status updates.

Owner-authorized `GET /api/agents/:id/preview/:revision/frames` serves a
multipart JPEG image stream. The Chats preview pane renders it through a
native image keyed by the complete frame path, so switching chats or revisions
replaces the stream and clears its local load-error state. The standalone
`GET /api/agents/:id/preview/:revision/view` route remains available to the
owner: it serves the sandboxed, Forge-owned viewer page, which loads its
relative `frames` URL. Both routes require a standalone chat and its current
revision. Target URLs and response bodies stay out of the API and viewer. The
viewer policy permits images from Forge and framing by Forge. The application
retains its production CSP.

Owner-authorized `POST /api/agents/:id/preview/:revision/click` requires
the configured origin and a JSON object with `x` and `y` fractions in
`[0, 1)`, measured from the top-left of the displayed frame image. It maps
the point to a primary mouse click in the current standalone chat's live
Chromium viewport. Clicks share the renderer's screenshot operation queue.
Only one click per viewed session can be pending. Success returns 204, and
requests for a session that cannot accept the click return 409. Navigation
through the page appears on the same frame stream and revision.

Owner-authorized `GET /api/agents/:id/preview/:revision/capture` returns a
one-shot viewport capture as a `no-store` JSON response: a base64 JPEG, its
viewport width and height, and at most 1,000 bounding boxes in image pixels for
visible, hit-testable top-level elements. Embedded frame contents stay opaque,
so their boxes and DOM are excluded. Geometry is sampled around the screenshot;
when collection fails or changes between samples the box list is empty. The
capture shares the chat's live render session and serializes with frame capture,
and fails cleanly when the session is unavailable, replaced or closed.
A standalone follow-up can carry optional `previewFeedback` on
`POST /api/agents/:id/messages` as a single capture object or an array of
captures. Each contains a marked JPEG as base64, validated image dimensions,
the capture revision, and positive, in-bounds integer rectangles with trimmed
notes of 1–500 characters. The request allows at most ten regions total and
shares a 1 MiB JPEG budget across the captures. That path parses up to 2 MiB of
JSON, keeps first-message and ticket schemas text-only, rejects feedback on
managed ticket threads before runtime dispatch, and requires nonblank composer
text when feedback is absent. Forge sends each JPEG as a bounded data URL with
a text input linking the comments to its red outline or numbered markers in the
same `turn/start`. Attachment-only turns omit the empty composer text item.
Forge resolves `$` skills only from composer text. See the
[annotation workflow](agents.md#interactive-agents).

The packaged, pinned headless Chromium launches lazily without its own OS sandbox
and uses the container network, including container loopback. Installing a new
revision through `open_web_page` opens a fresh nonpersistent 1280×720 context
and navigates immediately, so the status settles to `streaming`, `unavailable`
or `failed` even when no viewer connects. The first frame viewer starts the
shared JPEG loop, with 500 ms between captures. The last viewer disconnecting
stops the loop and closes the context. A viewer reattaching to the same revision
opens a fresh context. An on-demand screenshot can use an open context before
the first viewer connects. Target scripts run there, with downloads, popups,
permission grants, service workers and non-HTTP(S)
navigation blocked. Contexts start without Forge cookies, credentials or a host
browser profile.

Chromium's OS sandbox is deliberately disabled for this browser. Its user
namespace sandbox cannot start where unprivileged user namespaces are restricted,
for example Ubuntu 24.04 hosts with
`kernel.apparmor_restrict_unprivileged_userns=1`; with it enabled, every launch
aborts and every preview settles to `unavailable`. The container is the isolation
boundary, and the remaining renderer restrictions above are unchanged. See
[the trade-off](development.md#standalone-web-preview-verification).

Subscribers to the same chat revision share JPEG captures at up to two frames
per second. Forge caps active contexts at four and buffers at most one pending
frame per subscriber. Navigation and capture each have a ten-second timeout.
A replacement ends the old stream and releases its context. The last
disconnect also releases the context. See [Chats behavior](agents.md#interactive-agents)
and [packaged verification](development.md#standalone-web-preview-verification).

### Private request telemetry

Forge owns a separate ephemeral-port HTTP listener bound exclusively to
`127.0.0.1`, outside its public API/router. The owned Codex process exports OTLP
JSON logs and traces to this receiver using an ephemeral authentication header;
neither its endpoint nor credential enters browser contracts. Prompt and response
logging is disabled. Startup constructs and closes the listener through the
existing process lifecycle in `start.ts`/`main.ts`.

Injected telemetry/store interfaces keep parsing, correlation and aggregation
separate from startup and billing. SQLite's additive `agent_request_performance`
table persists normalized request samples with idempotent identities;
`agent_performance_fragments` stores only allowlisted correlation identities,
source timestamps and counters needed for reordered/delayed exports. Raw account,
prompt, response and tool content is discarded at ingestion. Samples survive
worktree cleanup and restart; no timer runs across an unavailable interval.
See [agent measurement semantics](agents.md#latest-turn-inference-performance) and
[development verification](development.md#request-telemetry-verification).

The [private Prometheus exporter](development.md#forge-metrics-and-dashboards)
reads queue timestamps committed with ticket workflow transitions and separate
normalized Codex activity observations. Runtime observation rows store time,
provider, phase, activity and classified issue counts without tool or request
content. Pending queue rows track the ticket internally and expose only provider
and phase aggregates.

### Notification metadata

Notification metadata includes an archival timestamp per occurrence. The owner-only
archive endpoint hides archived rows from the feed while preserving them until the
underlying condition resolves; a later recurrence receives a fresh identity. See
[pending notifications](tickets.md#pending-notifications) and the
[request lifecycle](agents.md#notification-request-lifecycle).

SQLite's additive `ticket_notifications` table stores only source, condition,
monotonic identity and first-observed UTC timestamp. Content and eligible actions
are derived from current workflow records and managed or standalone agent request snapshots;
conversation history is never copied into this table or loaded for the feed.
Workflow saves and agent request writes synchronize metadata independently of
browser selection, using injected clocks. Unresolved identities preserve their
timestamp across restart. Resolved conditions are removed; a recurrence receives
a new identity. Request handles, plan revisions and execution attempts distinguish
conditions. Startup idempotently bootstraps existing pending conditions at first
observation, without inferring historical dates. The owner-only feed validates
DTOs and excludes archived tickets and abandoned/superseded attempts. See
[Tasks navigation and resolution](tickets.md#pending-notifications) and
[agent lifecycle](agents.md#notification-request-lifecycle).

Each bell or push feed refresh reads visible metadata once for workflow cards,
requests and chat completions. The store waits for queued metadata writes, then
pages in numeric occurrence ID order over the partial
`ticket_notifications_visible_id` index in batches of 500. The index contains
only rows with `archivedAt IS NULL`, so archived and suppressed history adds no
rows or queries to that read. The feed sorts the assembled cards by timestamp
and numeric occurrence ID. Startup request recovery still reads all metadata so
it can clean up archived request sources.

Standalone chat completion decisions use the existing `ticket_notifications`
columns and deduplicate by source (`chat-completion:<public chat ID>`) and
condition (runtime turn ID). Delivery stores a null `archivedAt` and a bounded
Markdown excerpt (at most 240 Unicode code points including any truncation
ellipsis), with “Response complete” for an unusable answer. Previously stored
plain-text excerpts have flattened line breaks. Suppression stores
the observation time in `archivedAt` and a null excerpt. The first stored decision,
observation time and excerpt survive duplicates, including legacy suppressions.
The feed resolves current project and chat labels from
persisted records at read time and never loads transcript history for the feed.
See [pending notifications](tickets.md#pending-notifications),
[browser push notifications](tickets.md#browser-push-notifications), the
[viewing lease rules](agents.md#interactive-agents) that decide delivery and the
[verification coverage](development.md#chat-completion-verification).

### Browser push delivery

Browser push is best-effort delivery of the bell feed to opted-in installations,
including while the app is closed; it never replaces the in-app feed. The owner-only
API exposes just the VAPID public key (`GET /api/notifications/push/config`, null on
a non-HTTPS origin), the enrollment status of a submitted endpoint
(`POST /api/notifications/push/status`) and per-endpoint enrollment
(`PUT`/`DELETE /api/notifications/push/subscription`). The private key never leaves
the server.

Two additive SQLite tables persist push state: `push_vapid_keys` holds one stable
VAPID key pair generated by the pinned `web-push@4.0.0` dependency, and
`push_subscriptions` stores per-owner endpoints with their `p256dh`/`auth` keys,
validated as a canonical uncompressed P-256 point and a 16-byte auth secret.
Restarting Forge preserves the key pair and subscriptions, so the public key and
existing enrollment survive updates. The VAPID subject is the configured HTTPS
Forge origin.

Delivery uses the pinned `web-push` package's `generateRequestDetails` through an
injected `fetch`: the sender accepts only provider push hosts (`fcm.googleapis.com`
and `*.push.apple.com`) on the default HTTPS port without credentials, fragment,
explicit port or redirect, enforces a five-second total request deadline, rejects
redirects, and cancels in-flight requests on shutdown. Production egress therefore
requires HTTPS ingress and outbound access to the provider push hosts.

`PushDispatcher` checks the owner's bell feed when notification or subscription
rows change, with a 30-second reconciliation interval. It baselines the first
snapshot at startup and after each enrollment, dispatches new IDs to enabled
installations with bounded concurrency, and rechecks membership before each send. Provider
`404`/`410` removes only the matching subscription, and only while the sent key
version is still current; other failures retain subscriptions and delivery resumes.
Each new occurrence is serialized from the feed snapshot that introduced it as
`{ tag, title, body, url }`: ticket alerts title with `<ticket key> — <ticket
title>`, standalone chat alerts use the chat display title (falling back to
“Forge chat” when blank), and the body is fixed copy per condition. The root
service worker (`services/forge-web/public/sw.js`) uses nonblank trimmed
`title`/`body` payload fields for both the alert and its client message and
falls back per field to “Forge” and “New notification in Forge.”, so legacy,
partial and malformed payloads still produce a usable alert; notification data
and click routing stay pinned to `/notifications` regardless of the payload URL.
See [browser push notifications](tickets.md#browser-push-notifications) for the
trigger and controls contract and
[browser push verification](development.md#browser-push-verification) for tests.
Chat completion alerts title with `<project name> — <chat title>` and use the
bounded plain-text excerpt as the body; the excerpt intentionally appears in
system previews on opted-in installations.

### Persistent resources

Project chat archive membership and the latest recorded owner message or reply are stored separately from mutable agent records, so runtime updates cannot undo archival. Existing chats without interaction timestamps use creation time for ordering. Archiving preserves the worktree, execution and Codex history; see [project chats](agents.md#interactive-agents).

```text
/data/
  forge.sqlite
  repositories/{repositoryId}.git/
  worktrees/{workspaceId}/
  codex/
  github/
  artifacts/{runId}/
```

- Git is authoritative for commits, trees, branches, and tags. Bare repositories
  are stored locally on the mounted volume.
- SQLite also stores named model providers with stable IDs, immutable kinds and
  retirement records. Partial unique indexes enforce active names and one OpenAI
  provider. Versioned migration runs before scheduler recovery; phase-specific
  snapshots keep inference routing private and immutable once each phase starts.
  Reusable named Agents live in SQLite and reference providers. Tickets store independent
  Planner, Implementer, and optional Reviewer IDs in their execution-settings JSON.
  Phase pins preserve the
  resolved model and thinking level with provider routing before external setup. See [ticket settings](tickets.md#ticket-execution-settings),
  [provider APIs](foundation.md#model-providers), [execution](agents.md#codex-harness-and-lifecycle)
  and [upgrades](development.md#named-provider-upgrades).
- SQLite stores projects, project foreign keys on globally keyed tickets and epics, plan revisions, PRs, reviews, jobs, execution
  state, Codex identifiers, pipeline runs/jobs/steps, and durable application events.
- For [ticket pre-merge review](tickets.md#pre-merge-review), the SQLite
  workflow record retains the latest valid outcome, area summaries and scores,
  and structured findings with `baseSha`, `candidateSha`, `reviewedAt`, and the optional
  `superseded` marker. The public workflow returns that result as
  `workflow.review` and keeps provider credentials private. Historical results
  omit findings and retain their recorded outcome. Review dispatch
  uses the durable phase and turn identity to reconcile Codex history. Forge
  records the intended squash SHA before the Git ref update, then checks
  reachability from main on recovery. The result remains in the workflow after
  workspace cleanup. See [managed review turns](agents.md#pre-merge-review-turns)
  and the [Git merge gate](git-and-ci.md#pre-merge-review-gate).
- SQLite stores each ticket's priority (`P0`–`P4`, defaulting to `P3` for new and
  upgraded rows) and a `ticket_preemptions` table holding the single unsettled
  P0 preemption intent. Workflow saves bind any intent change and the
  settlement board move in one transaction. See [ticket priority and P0
  preemption](tickets.md#ticket-priority-and-p0-preemption).
- Pipeline records in `pipeline_runs` retain provider, remote dispatch intent and
  matched GitHub run and attempt. Forge never stores pipeline log output; a
  startup migration drops the retired log table and purges historical act
  diagnostics and copied prompt log text while preserving run history. See
  [GitHub Actions logs](git-and-ci.md#github-actions-logs)
  and [dispatch recovery](git-and-ci.md#github-actions-dispatch-and-recovery).
- Codex owns its conversation history and execution state in its persistent home;
  SQLite stores the identifiers and normalized state needed by Forge. Do not
  invent a second authoritative conversation store.
- Cost records have an indexed ticket ID and unique `(threadId, turnId)` identity;
  repository ID is execution metadata. Immutable dispatch snapshots retain
  provider identity, billing, model token pricing and historical FX context,
  including the AUD rate when the billing currency differs. OpenAI USD costs
  persist with usage. Ollama turns retain an independent OpenAI pricing benchmark
  and stay outside account quota allocations. Pending dispatches recover by
  matching retained rollout metadata. Normalized per-request counters can
  supply partial coverage when the aggregate counters are missing.
  SQLite also owns the four-hour exchange-rate cache, raw quota observations and
  idempotent interval allocations. Inject exchange client/cache interfaces and
  serialize quota collection independently of dashboard reads. See
  [cost attribution](agents.md#quota-cost-attribution),
  [ticket costs](tickets.md#ticket-cost) and [billing](development.md#cost-settings).
- Store larger attachments and execution artifacts outside SQLite.
- Epics have an independent SQLite key sequence (`EPIC-n`); tickets use `TASK-n`
  and an indexed nullable foreign key to an epic. Epic completion is derived from
  non-archived children, never persisted. Epics carry an optional `archivedAt`
  timestamp; startup adds the nullable column to legacy epics tables through an
  idempotent column check, leaving existing epics active. Idempotent partial
  indexes back the active-list ordering, active children per epic and status, and
  per-project archived `(projectId, number)` keyset cursors. Epic archive is one
  bounded SQLite transaction that stamps the epic and its current unarchived
  children with the same timestamp; `COALESCE` keeps earlier stamps on retries,
  so the operation is idempotent. A read-only preflight inside the ticket
  workflow serialization boundary conflicts on any child with unsettled work
  before anything is written. The owner-only parent-only route changes only
  `tickets.epicId` in that same boundary, at every ticket stage including
  archived tickets, never touching status, position, completion time or history.
  Epic store/service/router modules live under `src/epics`; membership updates use
  the ticket workflow serialization and scope transaction.
  See [epic contracts](tickets.md#epics-and-grouped-backlog) and
  [development database care](development.md#development-databases).
- Ticket history is append-only SQLite data. Ticket storage applies additive
  history schema upgrades before startup recovery can write milestones. Status visits
  and workflow milestones share the transactions that persist their state.
  Existing tickets receive only their known status at recording start; historical
  transitions are not inferred. The read projection groups contiguous status
  visits into phases, keeps activity during Done in that phase, and summarizes
  each phase by its latest child. See
  [ticket history](tickets.md#ticket-history).
- Use SQLite WAL mode, foreign keys, bounded transactions, and serialized writes
  on a local filesystem. Expose an asynchronous database contract. Evaluate the
  pinned Node release's built-in SQLite support before selecting an adapter.
- Git, SQLite, and GitHub cannot share a transaction. Persist operation intent,
  execute with idempotency or explicit reconciliation, and record completion.
- Recover interrupted repository creation, execution, pushes, and merges at
  startup. Never blindly repeat an agent turn after losing its connection.
- Preserve repositories, credentials, and user data when removing runtime
  resources. Worktrees become disposable only after preserving relevant work.
- Use `recreate` deployments so two Forge instances never operate on the same
  database, worktrees, or Codex home during an update.

## Alternatives, constraints, and delivery order

| Choice                                | Tradeoff                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| One application/container             | Simple deployment and ownership; all child processes share resources and a trust boundary.                   |
| Codex app-server                      | Reuses the supported agent harness; requires protocol pinning, event mapping, and lifecycle recovery.        |
| Local Git plus SQLite                 | Meets local ownership requirements; requires reconciliation across Git, database, and remote effects.        |
| Custom TypeScript forge               | Coherent stack and workflow; Git hosting and review correctness remain substantial implementation work.      |
| Forgejo-backed application            | Mature hosting, but adds another application/runtime and split ownership; outside the selected architecture. |
| Lightweight editor such as CodeMirror | Fits basic editing/highlighting; new dependency requires approval.                                           |
| Monaco                                | Richer editor foundation with greater integration weight; not required for initial scope.                    |

Worktrees isolate working files, not processes or shared Git metadata. Do not claim
hostile multi-tenant isolation or that branch protection prevents arbitrary shell
commands from mutating accessible storage. Use Codex's supported workspace sandbox
and approval controls where verified in the pinned runtime; do not automatically
copy `codex-runner`'s full-access defaults. Privileged Docker-in-Docker expands the
trust boundary to the host kernel even though Forge and its agents remain UID/GID 1000. Avoid passwordless sudo and additional privileges. Define
resource/output/time limits for child processes. Local pipelines share CPU,
memory and disk with dependency installation, agent commands and terminals.

Deliver in slices:

1. Local projects, Git repositories, SQLite, account setup, and Codex connection.
2. Manual workspace editor/terminal/diff and PR review workflow.
3. Ticket scheduling, Codex planning, and plan review.
4. Agent implementation, live interaction, approvals, and recovery.
5. Manual local GitHub Actions pipelines through act; merge gating is a later slice.

## Expected source and package structure

Organize backend modules by capability, with service/store/client boundaries within
each module. Do not introduce empty abstractions solely to fill this tree.

```text
forge/
├── forge.sd.yaml                  # Compose Forge and the Ollama relay
├── package.json                   # Workspace commands and shared tools
├── pnpm-workspace.yaml
├── pnpm-lock.yaml
├── tsconfig.json                  # Shared compiler options
├── docs/
├── packages/
│   ├── backend-infrastructure/    # Shared Node.js adapters
│   └── contracts/                 # Browser-safe schemas and DTOs
└── services/
    ├── forge/                     # Backend, integration tests, and Dockerfile
    ├── forge-web/                 # React web GUI, built into the Forge image
    ├── ollama-relay/              # Pairing and inference proxy, with Dockerfile
    └── ollama-client/             # CLI for the machine running Ollama
```

The pnpm workspace includes `services/*` and `packages/*` and uses a single
lockfile. Forge serves the built web GUI. The Ollama relay and client share
pairing transport code through `@forge/backend-infrastructure`. See
[build and deployment commands](development.md#commands).

Colocate unit tests with components. Use injected fakes for service tests, real
local Git/SQLite for adapter integration tests, and controlled protocol peers for
Codex connection/event/recovery tests. Cover account login without live credentials.

Prioritize job claiming and restart recovery, worktree creation, diff semantics,
file-save conflicts, terminal lifecycle, branch protection, approval invalidation,
and exact-tested-commit merging. The central E2E scenario is:

```text
create repository -> board ticket -> select repositories -> ready ticket -> review plan -> agent implementation
-> Forge squash-merge into main -> done
```

See the [ticket workflow](tickets.md#agentic-ticket-board) for the board and
automatic merge queue. The [Git and CI contract](git-and-ci.md) describes the
manual pipeline providers.

The pipeline service authorizes requests, resolves the immutable commit through
Git workflow discovery, and coordinates the global execution lock, deadlines and
SQLite writes. Startup injects the local act provider, which validates workflows,
checks Docker availability, manages disposable snapshots and act processes, and
parses act process output in memory. The provider returns normalized job progress
and a terminal outcome.
Local recovery interrupts unfinished runs and reconciles disposable resources.
Shutdown stops owned process groups. Disposable source lives under
`artifacts/<runId>`.

The injected GitHub Actions provider uses the linked account for Git transport
and GitHub API calls. It pushes the captured commit to a generated branch and
returns job and step results through the same pipeline service. On restart it
resumes observation with the persisted identity and deadline. See
[dispatch and recovery](git-and-ci.md#github-actions-dispatch-and-recovery) and
[verification](development.md#pipeline-verification).

Automated tests must not require live ChatGPT or GitHub credentials. Separately
report manual verification of real login, Codex execution, remote CI, and credential
persistence when those integrations are implemented.

# Codex and interactive agents

Ticket planning keeps the assigned Planner thread and its pinned settings across
feedback and recovery. Accepted native plans are validated and stored alongside
their parsed structure; invalid output leaves the previous revision intact for
corrective feedback. Approval sends the complete rebuilt plan in one Implementer
turn. See [structured Planner revisions](tickets.md#structured-planner-revisions).

## Project backlog tools

Forge configures the private `forge_backlog` MCP server for Planner, Implementer
and standalone project chats on thread start, resume and recovery. The saved
thread project determines tool scope. Forge reloads the current process-local
credential on each start or resume, alongside the existing MCP and provider
settings. The server is optional for Codex startup. Forge grants per-server
approval for its five project-scoped tools through the
[pinned Codex configuration](https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/core/config.schema.json).

| Tool                  | Arguments                                                               |
| --------------------- | ----------------------------------------------------------------------- |
| `create_ticket`       | `title`, optional `description`, optional `epicId`, optional `priority` |
| `update_ticket`       | `ticketId`, `title`, `description`, optional nullable `epicId`          |
| `set_ticket_priority` | `ticketId`, `priority` (`P0`–`P4`)                                      |
| `create_epic`         | `title`, optional `description`                                         |
| `update_epic`         | `epicId`, `title`, `description`                                        |

Success returns the saved `id`, `projectId`, `title` and `description`. Ticket
results also return `status`, `priority` and nullable `epicId`. Failed calls surface in MCP
activity and return `isError` with a short message and a stable code.
`invalid-request` covers invalid arguments, invalid priority values or epic
assignment. Unknown and other-project keys share `not-found`. `ticket-conflict`
means the ticket is ineligible for the write. `unknown-tool` identifies an
unregistered tool name.
`unavailable` means Forge could not confirm the write. Forge never
automatically replays a write after a lost response.

The priority tool accepts only the wire values `P0` through `P4` and edits
non-archived Backlog, Ready and In progress tickets, preserving status and
position. Priority edits wake the managed scheduler after commit, so a
promotion to P0 follows the same scheduling path as an owner edit. See
[ticket priority and P0 preemption](tickets.md#ticket-priority-and-p0-preemption).

See [backlog write rules](tickets.md#agent-backlog-writes),
[listener lifecycle](architecture.md#private-backlog-mcp) and
[credential-free verification](development.md#backlog-mcp-verification).

## Implementer remote test tools

Forge configures the private `forge_remote_tests` MCP server on managed
Implementer thread start, resume and recovery. Its bearer is scoped to the
durable Forge thread. `run_command({ command })` requires a current
[implementation or rebase assignment](tickets.md#implementer-completion-and-handover)
with an active turn and ready worktree. Forge accepts nonblank Bash text up to
8 KiB and returns a job ID after capturing the worktree. The configured GitHub
Actions repository receives the snapshot under its existing visibility and
workflow settings.

Submit expensive checks and continue useful work while Forge monitors the job.
On completion Forge can steer only the originating thread's active
implementation or rebase turn, using its expected turn ID. The message gives
the job ID, status and exit code when available. Each job gets at most one
delivery attempt. Settled or otherwise ineligible threads can still look up
the result. Completion never starts a turn.

`get_logs({ jobId })` is scoped to the submitting thread and remains available
after its turn settles. The result contains `status`, `exitCode`, `output`,
`truncated` and `detail`. Pending jobs have empty output and a null exit code.
Terminal output is limited to a 64 KiB tail. A null exit code or unavailable log
can be accompanied by a detail message. If the GitHub Actions destination is
unconfigured or unavailable, submission returns a tool error and local testing
remains available.

See [snapshot, runner and log handling](git-and-ci.md#implementer-remote-tests)
and [service lifecycle](architecture.md#private-remote-test-mcp).

## Standalone web preview tool

The private `forge_web_preview` MCP server provides `open_web_page` with a
single required string field, `url`. It accepts absolute HTTP and HTTPS URLs
up to 4,096 characters and rejects userinfo. Reachability is relative to the
Forge container, so `127.0.0.1` refers to a server inside that container.
Each accepted request returns a new chat-local revision, even for a repeated URL.
Invalid requests leave the current preview intact. Forge configures the tool on
standalone chat start, resume and recovery. Managed ticket chats and backlog
executions have no preview tool.

The latest request survives page reloads, chat switches and Codex reconnects
until Forge restarts. The optional `AgentView.preview` exposes only
`{ revision, status }`. Status is `requested`, `streaming`, `unavailable` or
`failed`. The existing chat SSE invalidation signals revision and status changes.
The owner-authorized `GET /api/agents/:id/preview/:revision/capture` route
returns a one-shot viewport JPEG with bounded top-level element boxes for the
current revision.
The follow-up route accepts optional `previewFeedback` for up to ten annotated
regions across one or more screenshots. Composer text is optional when feedback
is present. Forge rejects feedback aimed at managed ticket threads and delivers
each marked screenshot and its accompanying comments in the same Codex turn.
Forge resolves `$` skills only from composer text.
See [preview transport and rendering](architecture.md#standalone-web-preview)
and [verification](development.md#standalone-web-preview-verification).

## Worktree TypeScript tools

Planning and implementation threads receive the reserved
`forge_typescript` MCP server on start, resume and recovery. Its absolute Node
launcher and compiled bridge receive an explicit canonical worktree argument and
MCP cwd. Dotted per-server configuration preserves other MCP entries and provider
settings. Tool failures are bounded activity errors; agents can continue with
their existing tools. MCP activity includes server/tool names and completion state.

The six read-only tools are `diagnostics`, `hover`, `definition`, `references`,
`document_symbols` and `workspace_symbols`. Every call takes `path`, a
worktree-relative TS/TSX/JS/JSX file; for workspace symbols it identifies package
context. Position tools require `line` and `character`, both zero-based, with
character measured in UTF-16 code units. Workspace symbols accept `query`.
Traversal and source symlinks outside the canonical checkout are rejected.

Resolution walks the queried file's package hierarchy only as far as the checkout
root, allowing package-manager dependency-store symlinks. Each distinct compiler
installation/version has its own serialized server. TypeScript 7 runs its local
`tsc --lsp --stdio`; versions 4–6 use the pinned language-server adapter with that
installation's exact `tsserver.js`. Missing, unsupported or broken installations
report the package and expected installation; Forge never downloads or substitutes
a compiler. Install repository dependencies through the normal project workflow.

Results identify `compilerVersion`, package context, bounded `result` and explicit
`truncated`. Successful empty results remain distinct from `unavailable`,
`unsupported`, `timeout`, `invalid_input` and `changed` errors. Location paths are
relative to the checkout; dependency locations outside it are explicitly external.
Responses limit arrays to 100 entries, strings to 8,000 characters, total strings
to 48,000 characters, and recursive processing to 2,000 nodes. Source files are
limited to 1 MiB. Diagnostics check only the requested file.

The bridge reads disk before each query and sends versioned document updates.
Filesystem changes invalidate cached state and forward watched-file notifications;
subsequent queries recreate affected servers, including configuration/import changes.
Diagnostic checks use a fresh server to prevent legacy unversioned pushes from
being mistaken for current diagnostics. The legacy adapter also awaits fixed
read-only syntax, semantic and suggestion diagnostic requests, so an early empty
push cannot be mistaken for a completed clean check. Changes during a query return
`changed`
for explicit retry. Initialization and protocol queries have 30-second deadlines;
servers start lazily and stop after 60 seconds idle. Workspace edits requested by
the server are rejected; rename, code actions and command execution are not tools.
EOF/shutdown closes children within Codex's owned process group. No agent turn is
replayed after failure. See [architecture](architecture.md#worktree-typescript-intelligence),
[worktree release](workspaces.md#language-server-release) and
[runtime verification](development.md#typescript-mcp-verification).

## Latest-turn inference performance

`AgentView.performance` is an optional validated latest-turn snapshot shared by
ticket planning and implementation, including Ollama. It carries
`turnId`, `outputTokens`, optional `inputTokens` and `cachedInputTokens`,
`requestCount`, `requestDurationMs`, optional `firstTokenLatencyMs` and
`generationDurationMs`, and `state` (`complete`, `partial` or `unavailable`).
Threads also carry an optional `turnStartedAt` stamped when a new turn begins.
Rates are derived from these totals independently of
[cost and usage tracking](#cost-and-usage).

The private Codex OTLP JSON adapter correlates transport spans through
`stream_request` and the sampling-attempt parent with `codex.sampling` thread and
turn identities. Successful `codex.sse_event` completion records supply source
timestamps, output counts and runtime first-token timing on HTTP and WebSockets.
First-token latency adds request setup to Codex's post-setup first-token timing.
Effective rate divides output tokens by summed request-start-to-completion time;
generation speed divides output tokens by summed post-first-token response time.
Reasoning and tool-call output are included in reported output tokens; reasoning
is never added again. Input and cached-input tokens are summed from the same
completion records; prompt and cached content is discarded.

These are client-observed model-request measurements including transport latency.
Tools, approvals, clarification, scheduling and plan review add no time. WebSocket
warmups, catalog traffic and unrelated/automatic-review threads are excluded.
Failed transport attempts do not duplicate successful responses. Missing tokens or
timing leave the snapshot incomplete, with no wall-clock fallback. A new
turn starts at “Prefilling...”; during that prefill the chat counts model-request
time from the thread's `turnStartedAt` until measured telemetry for the turn
arrives. Source-only measurements never bridge a disconnect or
restart. Existing measured responses remain visible during tool and review waits.

Normalized samples have idempotent `(thread, turn, sampling attempt)` identities in
SQLite. Additive normalized correlation fragments allow delayed logs, duplicate
and reordered batches, and recovery without raw telemetry retention. Historical
request replay starts after Forge's HTTP listener opens and stops before SQLite
closes during shutdown. The parser keeps the required IDs, timestamps and counters
and discards prompt, response, tool and account content. Agent responses and
existing change events expose totals. Saved samples can be read without resolving
a deleted worktree. Older unmeasured
turns have no estimates. See [the private boundary](architecture.md#private-request-telemetry),
[chat presentation](tickets.md#chat-inference-speed) and
[protocol checks](development.md#request-telemetry-verification).
See [Forge agent performance in Grafana](development.md#forge-metrics-and-dashboards)
for the rolling provider-level aggregates.

**Forge agent time** uses monotonic elapsed time between live Codex tool and
owner-request events. Requests end on a sent owner reply, Codex resolution or
terminal turn event. Forge drops open intervals when the runtime becomes
unavailable. **Forge agent reliability** counts reported retry events immediately,
using structured Codex error kinds and upstream status codes where supplied.
The exporter stores only measurement timestamps, durations, and normalized
phase, provider and event categories.

## Notification request lifecycle

Archiving a notification only hides its current occurrence; it does not answer or
resolve the request. See [pending notifications](tickets.md#pending-notifications).

Ticket and standalone agent request snapshots feed [Notifications](tickets.md#pending-notifications)
without loading conversation history or selecting a chat. Agent store insert/update
paths synchronize request-handle identities and injected-clock observation times
as callbacks persist current requests. Answers, approvals, external resolution and
abandonment remove metadata when the request leaves the authoritative snapshot.
Startup clears runtime approval handles before bootstrapping current conditions;
stale handles cannot be replayed. Project chat rows derive attention from current
requests, so archiving a feed occurrence leaves the chat marked until resolution.
Shared request forms retain choices, free text
and masked secrets in browser memory, including failed replies. Plan review uses
saved workflow revisions, and feedback rejects a changed or approved revision.
Opening Chat or Notifications does not acknowledge or dismiss any request.
See [notification persistence](architecture.md#notification-metadata).

Forge records a delivery decision for each live successful standalone project
chat completion. An [active viewing lease](#interactive-agents) for that exact
chat at receipt records suppression. Otherwise Forge records delivery, using
the fallback excerpt “Response complete” when the answer has no usable text.
Ticket-managed, upstream-recovery and abandoned chats, failed and interrupted
turns, and completions discovered by history loading or downtime reconciliation
produce no decision. The first decision per public chat ID and runtime turn ID
survives duplicate signals, reopening and restarts. See
[pending notifications](tickets.md#pending-notifications) for the feed card and
[browser push notifications](tickets.md#browser-push-notifications) for delivery.

## Ticket history recording

The agent service injects a persistence interface at its normalized synchronization
boundary to record waiting, resume, failure and interruption for managed tickets.
Recording runs from runtime notifications and recovery without an open dialog;
Codex adapters retain protocol translation only. Durable turn identities suppress
duplicate snapshots and reject abandoned or superseded executions. Only normalized
labels and safe reasons enter the [ticket History timeline](tickets.md#ticket-history),
which is distinct from Codex's authoritative conversation history. See
[SQLite persistence](architecture.md#persistence-and-recovery).

## Ticket cancellation

Ticket-only [execution settings](tickets.md#ticket-execution-settings) can skip
planning, approve completed plans automatically, or request recommended choices
without clarification questions. Direct implementation receives current ticket scope
when there is no saved plan. With **Auto-approve plan** enabled for a planning
workflow, the scheduler approves a newly completed valid proposal and queues
implementation without owner input; see
[ticket execution settings](tickets.md#ticket-execution-settings).
Recommendation guidance applies to every ticket turn while preserving tool permission
mode. These flags stay in ticket orchestration.

[Returning a ticket](tickets.md#abandonment-and-restart) records durable abandonment
before requesting ticket-scoped cancellation through the injected agent interface.
Only the recorded managed planner and implementer are interrupted; unrelated
tickets keep running. Agents retain a private abandonment
flag rejecting further dispatch, steering and approval replies. Reconciliation
records the app-server instance on the managed execution before writing a thread
creation or turn dispatch request. The connection checks that the same instance
still owns the transport after the record is saved. The ownership record
survives ambiguous requests, including creation failures without a thread ID.
An abandoned execution can settle without accessing its workspace or resuming
its thread when Forge has confirmed process-group exit or verified replacement
of the owning supervised container under the [single-instance recreate policy](foundation.md).
A verified first Forge launch under the
image's PID 1 supervisor chain also settles legacy startup records that predate
ownership tracking. Other restarts retain uncertain ownership. Live executions
use ticket-scoped interruption and confirmation. Interrupt acknowledgment alone
does not settle execution or allow worktree removal. Recovery never replays a
turn. Confirmed settlement permits [owned workspace cleanup](workspaces.md#ticket-abandonment-cleanup).
Agent records, conversations and historical cost attribution survive abandonment.

## Codex harness and lifecycle

A phase pins the provider's optional [automatic compaction threshold](foundation.md#model-providers). Forge supplies it as `model_auto_compact_token_limit` on thread start and resume, including reconciliation, except for managed Implementer threads, which use Codex's default throughout their lifetime. Historical pins remain intact. Codex owns automatic compaction and may clamp configured values to the model window. Ticket Chat uses the smaller of the pinned threshold and Codex's reported model window as its context gauge limit, or the reported window when no threshold is pinned. It also displays the configured threshold separately. Managed Implementer handoffs use the pin while Codex manages automatic compaction; the 75% default applies to Forge handoff steering. See [implementation checkpointing and recovery](tickets.md#implementation-context-handover).

Use Codex CLI's app-server as the built-in harness. Forge orchestrates tickets and
reviews; Codex owns model interaction, tools, agent execution, and conversations.

- Manage one long-lived `codex app-server` child process over stdio JSON-RPC.
- Initialize the protocol connection, then use supported thread, turn,
  notification, interruption, and approval operations. Validate the pinned CLI's
  protocol before implementing integrations; do not invent fields or guarantees.
- Keep app-server private to the backend. Browser clients call Forge APIs rather
  than receiving unrestricted Codex protocol access.
- Map executions to worktrees, branches, Codex thread IDs, active turn IDs, and
  execution status. Ticket planning agents retain their conversation through
  clarification and plan feedback; implementation starts a fresh conversation in
  the same ticket worktree, carrying the saved plan or current ticket scope for
  direct implementation. Keep [ticket orchestration](tickets.md#agentic-ticket-board) outside the
  Codex execution adapter.
- Persist important normalized activity and approval state for browser reconnects.
  Reconcile actual Codex state after app-server or application restart before
  dispatching more work. Surface interrupted execution and recovery failures explicitly.
- An unbounded execution tracker records active and uncertain executions across
  projects and ticket phases for global stop and recovery.
  Completed, failed and interrupted turns end execution tracking. Thread creation
  reserves no slot. Serialize mutations within each thread and retain submission
  guards against racing global stop. The [ticket board capacity](tickets.md#agentic-ticket-board)
  limits persisted In progress tickets independently of execution tracking;
  awaiting approval and failed workflows still count. **Stop all agents** interrupts
  tracked ticket executions.
- Shut down child processes cleanly and reap descendants. Keep the web UI and
  process health available when Codex is unavailable or unauthenticated.

References: [official app-server documentation](https://learn.chatgpt.com/docs/app-server)
and the local `~/repo/codex-runner` source. Its short-lived setup/proxy connection is
a reference, not the required transport lifecycle for Forge's continuous agent UI.

### Interactive agents

The Chats tab displays a live, pixel-only preview when a standalone chat has
a [web preview request](#standalone-web-preview-tool). This includes archived
chats with an existing preview. At viewport widths up to 1100 CSS pixels,
Chat log and Web preview tabs below the chat title switch the detail area
between the transcript and the preview. The composer is part of Chat log.
On wider screens the conversation and preview start side by side at equal
widths. Drag the divider or use Left and Right Arrow while it is focused to
adjust the chat width from 25% to 75%. Updates within the selected chat
preserve the split, draft and scroll position. Draft chats and threads without
a preview use the full detail area.

The preview is a native image whose source is the chat's owner-authorized
multipart JPEG frame stream,
`GET /api/agents/:id/preview/:revision/frames`; no preview iframe is
embedded. The image and its local load-error state are keyed by the complete
frame path, so switching chats or revisions replaces the stream and clears the
error state, and leaving Chats unmounts the image. Capacity and render failures
appear beside the conversation, a failed image request reports that the stream
could not load, and reopening the chat or making a new tool call retries.
Click or tap a link or control in the live image to act on the page in the
preview browser. Navigation appears in the same pane. Letterboxed space
and the annotation overlay do not forward input. The user's browser connects
only to Forge. See
[preview transport and rendering](architecture.md#standalone-web-preview) and
[verification](development.md#standalone-web-preview-verification).

While the preview is streaming, its bottom toolbar offers Drag to select and
Select element. Choosing a tool freezes the current viewport for the next
selection. Users can drag a rectangle over embedded content or when the
capture has no element map. Selecting a region opens a comment editor and
adding the annotation saves its screenshot and a trimmed comment of 1–500
characters to the chat draft. The preview controls only prepare the draft.
Users review or remove up to ten annotations in a carousel above the chat
composer and send them from the composer with optional message text. Saved
annotations live in memory per chat and survive newer preview revisions,
failed sends and chat switches. A successful send clears its submitted
annotations, and page reload clears all drafts. Managed ticket chats and
new-chat drafts expose no annotation controls.

Assistant messages and native plans in standalone chats and [ticket Chat](tickets.md#ticket-chat)
render GitHub Flavored Markdown tables during live updates and when history is
reopened. Table cells wrap prose and long unbroken strings within a capped
column width. Tables that still exceed the available width scroll horizontally
within a labeled, keyboard-focusable region. Assistant Markdown keeps HTML and
images disabled.

Completed, untruncated final-answer messages whose reply ends with a JSON object
display an expandable tree with a copy control preserving the original JSON
payload. The object may be the whole reply or the last value in it, bare or inside
a JSON code fence; any text above stays visible as Markdown. Arrays, scalars and
objects with trailing text after them stay Markdown. If a completed turn ends
with an assistant message containing a JSON report, chat can format it even when
the provider omits the final-answer phase. This also applies when reopening saved
transcripts. Chat uses the same JSON extraction as
[managed completion reports](#managed-implementer-completion-reports) before
checking for other trailing objects it can display. The display marker is
separate from managed report capture, and transcript text is unchanged.

Request, history recovery, composer discovery and failed-turn explanations use
[shared notifications](foundation.md#shared-notifications). Saved failures announce
on display or change, while historical conversation/tool output stays in chat.
Retry controls and composer drafts survive notification expiry. Visible repository
and ticket composers anchor notifications on slab phones, including their controls.

Composers share the Codex theme and `$` skill / `@` file completion, including
[ticket chats](tickets.md#agentic-ticket-board). Completion choices scroll within
the space above the composer and support keyboard and touch selection. File and
skill discovery uses the active agent's verified worktree; internal skill paths
never enter browser responses. Explicit skills are resolved again at submission
and sent as structured inputs, including ticket steering.

[Named Agents](tickets.md#named-agents) select OpenAI models and supported thinking
levels using the pinned runtime’s catalog, or an Ollama tag with no thinking level.
Ticket phases resolve and pin routing before external setup. Worktree skills come
from app-server.

The Agents tab and backend reuse the one private, pinned Codex `0.171.0` stdio
process and existing persistent ChatGPT login.
`AgentService` owns thread/workspace coordination, authorization and per-thread
serialization; `CodexAgentClient` owns execution and maps validated harness events
to browser-safe values. Future ticket workflows can reuse that execution adapter
without depending on HTTP, browser connections or chat-specific state.

Ticket phases use their verified ticket worktree. Codex thread creation is deferred
until dispatch. Repository chat routes have been removed. Existing conversation
records and credential homes remain on disk.
Canonicalize runtime paths before checking Codex's resumed working directory.
All working files, branches and thread records are retained.

SQLite stores thread identity/title, project/workspace links, Codex thread/turn
IDs, execution status and pending normalized requests. Codex's persistent home
owns conversation history; Forge's bounded in-memory activity view is a cache.
The client keeps at most 32 settled or history-only views per process, using
least-recently-used eviction. Running, waiting, uncertain and recovering threads
stay outside the budget, and an idle thread becomes eligible only once no dispatch
is in progress. Eviction is a single operation that removes the view and its
associated transcript journal, revision, routing, settlement, context-sample and
canonical-worktree entries. Consumers protect a view with reference-counted
holds across in-flight dispatch, reconciliation, history merge, title lookup
and queued settlement persistence.
`AgentService` takes its notification hold synchronously before queuing
`sync` and releases it in `finally`, rechecking eligibility when the last hold
ends. `TicketWorkflowService` keeps managed execution protected until it has
recorded the outcome that consumes the plan, completion report or context
sample; a terminal notification, interrupt acknowledgment or failed history read
alone never releases protection. A successful `releaseWorktree` drains runtime
requests, completes the Codex release callback, then evicts eligible entries for
the matching canonical path. A failed release preserves views and journals for
retry. If release defers eviction of a held view, both entries are removed when
the final hold ends.
A cache miss is explicit: reopening an evicted chat reloads bounded history
through read-only `thread/read` pagination without recreating a running state.
The reopened view gets a fresh generation from the running client, a revision of
zero and an empty journal. An updates request with the old cursor returns a
snapshot with the fresh cursor, which can then read new edits as deltas.
A same-thread follow-up on an existing checkout uses `resume` to restore the
provider and model routing before dispatch. The stale-event fence comes from the
persisted settled outcome, so stale turn, approval and usage events cannot
restore a view or reactivate execution. Late `thread/name/updated` events for
evicted but known chats persist the normalized title without recreating the
activity view. Current-turn usage and title events stay available to protected
settlement consumers, including when completion precedes the `turn/start`
response. See [the settled-view heap benchmark](development.md#commands) for
the repeatable measurement harness.
Persist intent before thread/turn dispatch. On restart, existing execution becomes
`uncertain` and pending request handles are invalidated. Never replay a standalone
turn or approval automatically; a ticket execution interrupted by a restart is
requeued and redispatched at startup. See
[ticket recovery](tickets.md#recovering-ticket-work-from-ticket-actions).
Opening a chat automatically resumes it to reload Codex history and reconcile
state without submitting a message. An ambiguous thread creation with no known Codex ID
cannot be retried; create a new chat, retaining the old worktree. Untouched empty
chats remain usable across restarts.

Before accepting submissions, startup seeds active standalone and upstream
recovery executions, threads for unarchived In progress tickets, and threads
still awaiting [ticket cancellation or merge cleanup](tickets.md#recovering-ticket-work-from-ticket-actions).
Forge reads these records in bounded batches. Other ticket chats load on demand.
Background reconciliation resumes thread metadata without loading conversation
items: history pagination failures cannot prevent execution recovery. Confirmed active
turns remain tracked and are not interrupted at startup. Confirmed idle threads
and authoritative missing rollouts settle as interrupted/recoverable; records,
branches and worktrees remain. In Codex 0.164.0, only the structured
`-32600` response `no rollout found for thread id <id>` from resume establishes
absence. `thread not loaded`, authentication failures, timeouts and other RPC
errors remain unresolved and tracked.

An uncertain creation without an ID is settled only after initialization confirms
a fresh runtime, or cleanup of the process that received creation. A failed
creation against the current process remains tracked. Recovery never retries
thread creation, turns or approvals and never resets the shared runtime.
Settlement invalidates approval handles and persists status before ending
execution tracking. Stale notifications cannot reactivate a settled execution.
**Stop all agents** uses the same serialized reconciliation, interrupts current
active turn IDs, and checks execution again. An interrupt acknowledgment alone
does not settle execution. Unresolved executions remain visible and can be retried
through [board settings](tickets.md#agentic-ticket-board).

Threads use `danger-full-access` and disabled Codex subagent spawning. Start and
resume use `on-request` approvals; each submitted turn applies its chat's selected
model and permission mode. `Ask` uses `on-request` with the `user` reviewer,
`Approve for me` uses `on-request` with Codex's `auto_review` reviewer, and
`Full access` uses `never` with the `user` reviewer. Automatic review is a runtime
risk assessment, not Forge automatically accepting approval callbacks. Chat
settings persist with thread metadata and apply to subsequent turns; changes in
the composer take effect on its next submitted message. The
Forge container is a trusted-owner execution boundary; Codex does not create nested
Bubblewrap namespaces. Forge and agents run as UID/GID 1000, while the
[Docker supervisor and daemon](development.md#docker-workloads) run as root in a
privileged container. This expands the trust boundary to the host kernel.
Commands have the container's filesystem and network access, including shared project data and
credential homes. Worktrees do not isolate agents from each other or Forge.
This slice supports one-time command/file approval or denial and replies to
structured user-input questions. Approval replies grant no additional session-wide
permissions, and the backend does not expose unrestricted RPC. Other server requests
are explicitly rejected. Approval callbacks belong to a particular live connection,
thread and turn; disconnects invalidate them. Worktrees remain a trusted-owner
boundary, not process isolation or protection from deliberately modifying shared
Git metadata.

Forge uses [named model providers](foundation.md#model-providers) and
[reusable Agents](tickets.md#named-agents) with the existing Codex harness. Before
the first setup of each ticket phase, Forge pins its assigned Agent’s model and
thinking level with the provider identity and routing. Planning and plan feedback
reuse the Planner pin. Implementation, implementation feedback, and rebase reuse
the Implementer pin. The One shot workflow starts implementation directly. Existing pins
survive Agent or provider edits, retirement, setup retries and recovery. Public
summaries expose provider identity and keep inference endpoints private.
Legacy agent records without a provider still mean OpenAI; upgrade never rewrites
their inference snapshots or replays dispatched turns. See
[ticket selection and reset](tickets.md#ticket-execution-settings) and
[migration](development.md#named-provider-upgrades).

The shared app-server keeps OpenAI account access while Ollama threads use a
thread-scoped Responses provider without OpenAI credentials. Ollama permission
restrictions remain in force. Ollama turns record usage for [API-equivalent and
weekly allowance estimates](#cost-and-usage). OpenAI quota sampling and attribution
remain scoped to OpenAI. Provider errors follow existing recovery paths. Named providers
share the ticket board’s existing scheduler and execution tracker.
Forge can reach local workers through the [Ollama relay](development.md#ollama-relay).
Each worker pairs over TLS and has a private provider URL ending in
`/{workerId}/openai/v1`. The relay forwards Ollama's stateless Responses and
SSE stream. [Provider health](tickets.md#named-agents) uses the named worker's
latest local Ollama readiness report through the configured relay.

Ollama accepts **Ask** and **Full access**. Codex 0.164.0 requests a separate
`codex-auto-review` model for **Approve for me**, outside Forge's single-model
Ollama configuration. Forge rejects that selection until the owner chooses
another permission mode. The configured model and server must support streamed
stateless Responses with function calls and multiple developer messages. Verify
the chosen deployment and model with chat, tool execution, restart, and ticket
planning and implementation. On Ollama 0.40.16, `qwen3.8:27b` handled chat and
tool calls. The `qwen3.8-27b-turbo:q4_k_s` template rejected Codex's developer
messages with HTTP 500 and “System message must be at the beginning.” When
changing an Agent’s tag in Tasks, it takes effect when a phase next pins that Agent.

Codex's curated process environment explicitly supplies
`DOCKER_HOST=unix:///run/forge/docker.sock`, as do workspace terminals. CLI,
Compose and SDK workloads use the internal daemon; no host Docker socket or TCP
listener is supplied. Docker state and caches are disposable. [Board Docker
cleanup](tickets.md#docker-containers) leaves agent executions, chats and dispatch
settings unchanged. A stopped daemon does not stop Forge or its agents.

Future attribution should use Docker labels for project, ticket, workspace,
thread and execution IDs, injected by an execution-scoped endpoint or wrapper
covering CLI, Compose and SDK clients. The shared Codex app-server makes
process-wide variables unsuitable for per-agent attribution; instruction-only
labels would be best-effort. This release adds no attribution database, ownership
inference, automatic ticket cleanup, or attribution UI.

Browser-safe schemas are exported from `@forge/contracts/agents`:

| Route                                 | Contract                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/projects/:projectId/chats`  | Project-scoped standalone summaries ordered by interaction. Summaries use stored metadata and include `working` and `attention` flags.                                                                                                                                                                                    |
| `POST /api/projects/:projectId/chats` | First message with `providerId`, `text`, and optional `model`, `reasoningEffort`, and `permissions`. Returns the agent view with status 201.                                                                                                                                                                              |
| `POST /api/agents/:id/messages`       | Sends a standalone follow-up with `text` and optional execution settings and `previewFeedback` screenshots. Managed ticket threads keep their ticket message endpoints.                                                                                                                                                   |
| `GET /api/agents/:id`                 | `{thread,items,requests,truncated}`; no Codex thread IDs or internal workspace paths in metadata.                                                                                                                                                                                                                         |
| `GET /api/agents/:id/updates`         | Incremental transcript updates. Without `?cursor=` or after a rejected/expired/wrong-chat/stale cursor it returns `{kind:"snapshot",cursor,view}`; with a current cursor it returns `{kind:"snapshot",...}` or `{kind:"delta",base,cursor,metadata,removed,upserts}`. Malformed cursor syntax is `invalid-request` (400). |
| `GET /api/agents/:id/options`         | Runtime models `{id,name,isDefault}` and enabled worktree skills `{name,description}`; no internal skill paths.                                                                                                                                                                                                           |
| `GET /api/agents/:id/files?query=…`   | At most 100 relative file paths from the chat's verified worktree. Empty query lists root files through the workspace tree API; nonempty query uses runtime fuzzy search. Query bounded to 500 characters.                                                                                                                |
| `POST /api/agents/:id/resume`         | Load history without sending input. An explicit `{ retry: true }` also retries a failed workspace and checks an unresolved execution against Codex.                                                                                                                                                                       |
| `POST /api/agents/:id/interrupt`      | Requests interruption of the known active turn.                                                                                                                                                                                                                                                                           |
| `POST /api/agents/:id/replies`        | `{requestId,decision: "accept"/"decline"}` or `{requestId,answers:{questionId:text}}`.                                                                                                                                                                                                                                    |
| `GET /api/agents/:id/events`          | Authorized SSE invalidations (`data: changed`); read the current view after each notification/reconnect.                                                                                                                                                                                                                  |
| `PUT /api/agents/:id/view-presence`   | Owner-only active-viewing report for a standalone chat. The strict body is `{viewId,revision,active}` with a UUID `viewId`, nonnegative integer `revision` and boolean `active`; success is 204. Ineligible or unknown chats are `agent-not-found` (404).                                                                 |

Every operation rechecks owner access; HTTP mutations retain exact-origin checks.
The project Chats panel reports active viewing through `PUT /api/agents/:id/view-presence`:
each browser tab keeps one UUID `viewId` and increases `revision` per report, renewing
every 5 seconds while the selected chat's panel is visible and the document is visible
and focused, and releasing on blur, hide, page exit, chat switch or unmount. Forge keeps
these leases in process memory only; each lease expires 15 seconds after its last
renewal, and a restart forgets every lease. Replayed or stale revisions are ignored, so
a delayed heartbeat cannot undo a release.
Add `?archived=true` to list archived chats. Older chats without recorded interactions use creation time for ordering. `POST /api/projects/:projectId/chats/:id/archive` hides a chat from the active list without stopping execution or deleting history; it returns `{archived: true}`.
Errors are `invalid-request` (400), `agent-not-found` (404), `agent-conflict` (409),
`agent-unavailable` (503), plus existing access/project/workspace failures. A
failed turn may expose a normalized `turnFailure` in the agent view for the chat
notice. Raw Codex diagnostics stay in operator logs. Conversation/tool text is owner-visible
content, not a credential-redaction guarantee.

Messages are limited to 8000 characters. Views retain at most 500 items, 32000
characters per item and 240000 text characters in total; clipping sets `truncated`.
`GET /api/agents/:id/updates` serves the same owner-authorized view incrementally
for selected chats with a live transcript. A snapshot carries a full `AgentView`
and its opaque cursor `1:<chat id>:<generation>:<revision>`; snapshot-only views
(upstream recovery) carry a null cursor. A delta replaces every non-item field of
the view through `metadata`, lists evicted item ids in `removed`, and carries
complete upserted items with their final zero-based indices. The cursor is opaque
to the browser: it is bound to the chat, an in-memory transcript generation and an
item revision, and any missing, expired, ahead-of-server, wrong-chat or
old-generation value falls back to a snapshot in the same response. Each
resident transcript journals up to 1,024 item edits, and generation numbers are
scoped to the running client. The browser treats SSE messages only as
invalidations, coalesces refreshes within 250 ms and applies a delta only when
its `base` matches the current cursor. A rejected patch keeps the last good view
while a fresh snapshot is fetched. Opening a different
chat, accepting a full mutation or history response, or an SSE reconnect all reset
to a fresh snapshot.
Resume loads metadata for the latest 20 turns, then reads items newest first through
the pinned item pagination API in pages of 20. Stop at the browser snapshot budget
or 25 item pages, preserving the latest result and marking omitted history explicitly.
Full turn output must not be bundled into history metadata responses.
Pending structured requests are bounded per thread. RPC deadlines remain 15 seconds
and frames are bounded to 16 MiB, including large individual tool results and
completion notifications; there is no automatic
turn timeout. Standalone chats share [provider capacity](architecture.md#provider-admission) with tickets. Failed
submissions preserve browser drafts for retry. SSE sends 15-second heartbeats,
disconnects slow consumers and closes on application shutdown. Reconnection reads
a current snapshot rather than replaying mutations.

[Release concurrency locks](foundation.md#model-providers) clears standalone
claims for the selected provider without cancelling or replaying runtime work or
changing chats and provider pins. Stale writes and startup recovery do not restore
released claims; a later independently admitted turn can claim capacity again under
the normal limits. The release is atomic with ticket reservation clearing under the
shared [admission serializer](architecture.md#provider-admission).

A full provider returns HTTP 409 with `{error: "provider-capacity", providerId, blockingTicket?}`.
The optional blocker contains the ticket's `id` and display `key`. First-message
capacity rejection happens before Forge allocates a chat or worktree. An error
after first-message allocation returns HTTP 503 with
`{error: "agent-unavailable", chatId}`. Open that chat and use its resume route
to reconcile execution or load history. Resume never replays the message.
The stored provider routes later turns. OpenAI selections use the provider's
model catalog. Ollama loads the [named provider's model catalog](foundation.md#model-providers)
before the first message, requires an explicit model name and offers Ask and Full access.
Bulk stop continues to target ticket executions. The [project Chats route](workspaces.md#project-chats)
uses the same conversation, composer and request forms as ticket Chat.
Project chat requests also follow the [global notification lifecycle](#notification-request-lifecycle).
The chat list offers archive actions on each active row and in the conversation heading. A link below the active list shows archived chats in the same interaction order.
Thread titles occupy one line and truncate with an ellipsis when they exceed the
available row width, including at narrow viewport widths. Each row shows a
background while the pointer hovers or focus is inside it, and the selected row
keeps its own background so it stays identifiable. Archived rows use the same
row component and styling as active rows; they simply carry no actions trigger.

Forge reads `thread.name` and falls back to `thread.preview` in the pinned
Codex 0.171.0 protocol. It also handles `thread/name/updated` with `threadName`
after turn settlement. Forge persists the bounded display title and keeps the
last known value when Codex omits metadata. A new chat displays “New chat” until
Codex supplies metadata. Pending questions or approvals take precedence over
the working indicator.

Tests use injected service fakes, real Git/SQLite, controlled stdio peers and a
temporary credential-free pinned Codex process. The real probe verifies start,
interruption and history reload, not successful authenticated inference. Resuming
preserves newer live activity observed during the history read; unloaded or
system-error runtime states remain uncertain. Externally resolved server requests
invalidate both the transport reply and browser callback.

Ticket recovery uses the persisted phase routing and reservation through
interruption, ambiguous outcomes and explicit retries. Model fallback happens
before a phase is reserved. An Ollama outage discovered during inference follows
the pinned phase's recovery path. Startup restores existing occupancy before the
scheduler runs, and cancellation holds capacity until execution settles.
See [reservation behavior](tickets.md#agentic-ticket-board) and
[startup migration](development.md#named-provider-upgrades).

Opening ticket Chat shows the ticket's [thread list](tickets.md#ticket-chat).
Card excerpts use the live transcript or read up to three recent item pages from
stored history, without resuming the thread or populating the transcript cache.
Tool activity is excluded. If stored history cannot be read, the card remains selectable.
Selecting a card opens exactly one transcript and reconciles
recoverable execution state. Running or waiting chats retain their live activity,
and untouched empty chats need no resume. Sidebar chats hide the internal
`uncertain` status and recover only when selected. The conversation shows a
history loading indicator and blocks sending until recovery completes. Ticket Chat
shows a [composer placeholder](tickets.md#ticket-chat) while the initial view loads.
Recovery failures show **Retry loading history**. This explicit retry verifies
and reopens a failed workspace before resuming the same thread. Startup and
automatic history loading leave failed workspace records for explicit recovery.
Drafts survive recovery. See [Reconcile execution](tickets.md#recovering-ticket-work-from-ticket-actions).
Truncation is visible. The [thread event stream](#interactive-agents) drives
serialized, coalesced snapshot reads while connected. Periodic reads provide a
fallback during a disconnect. If the browser stops retrying a failed
event stream, Forge opens a new stream after three seconds. The reconnect notice
appears after three consecutive stream errors and clears when a stream opens.
Background snapshot failures toast once per streak at the third consecutive
failure. A successful read resets the streak. Selected chats recover newly
uncertain state without replaying messages or approvals. No Markdown or tool HTML
is executed from conversation text.

### Following chat activity

Ticket Chat timelines initially open at the bottom and follow
new messages, streaming output and content or viewport resizing. Scrolling more
than 80 pixels from the bottom pauses following and preserves the reading position.
A circular down-arrow control floats above the bottom of the history viewport,
outside its scrolling content and above the composer. New messages or changes to
message text, including owner messages, make it pulse until the reader clicks
“Scroll to latest” or manually returns within 80 pixels of the bottom. Either
action clears unseen activity and resumes following. The control supports keyboard
activation and visible focus; reduced-motion preferences use a static highlight.
Initial history loading, identical polling snapshots, status changes and local
tool expansion do not mark activity unseen. State belongs to each conversation in
browser memory. Ticket tabs retain the paused reading position. A new current
thread opens at its latest activity. Chat opens at the [thread list](tickets.md#ticket-chat)
and mounts one transcript per selection; the reading position and follow state
stay within the selected transcript, and loaded transcripts are cached in browser
memory. The selected current thread subscribes to live updates.

The conversation follows the Codex desktop layout: right-aligned user bubbles,
unboxed agent text and consecutive tool calls in one initially collapsed group.
Each tool expands to its output and displays its actual runtime status when
available. Running tool summaries use a sweeping text highlight, disabled with
reduced-motion preferences. Tool titles/statuses remain structured through output
deltas and history reloads. No project/workspace/worktree picker is exposed.
History, connection and workflow notices appear as centered status pills over the
transcript. Inference speed floats along the bottom edge. The ticket header uses
board activity icons for running and queued execution, with an error icon for failures.

Standalone ticket IDs in agent Markdown open the [ticket details surface](tickets.md#task-navigation)
by click or Enter. A ticket that cannot be opened shows the standard unavailable
state. Existing Markdown links and code keep their original content.
Closing the ticket returns to the source chat with its reading position and unsent
draft preserved. The agent turn continues while the ticket is open.

The rounded composer grows from one to seven visible lines, then scrolls.
Project chat composers place approval mode beside a combined provider, model and thinking settings flyout, aligned with the send or stop action.
When the selected thread's worktree has changes, a pill above the composer shows
the file count and line totals from the [workspace summary](workspaces.md#integrated-agent-workspace).
Hover or activate the pill to see changed paths, with scrolling after five rows.
Enter sends; Cmd+Enter and Ctrl+Enter insert
a newline at the caret (Shift+Enter also retains normal textarea behavior). IME
composition must not submit. `$` opens enabled skills, `@` opens worktree files;
filter from the caret, navigate with arrows, insert with Tab or a pointer, and
dismiss with Escape. Completion preserves text after the caret. Explicit `$skill`
names in submitted text resolve through the verified worktree's enabled runtime
catalog and are sent as structured skill inputs. File completion inserts a
relative path into the message. Model/skill discovery failures expose a retry;
file-search failures retain the draft and allow another query. Ticket workflow
conversations share message layout and keyboard behavior. The
[ticket scheduler](tickets.md#agentic-ticket-board) selects native Codex Plan mode
on planner turns through the pinned app-server collaboration mode and persists
its completed plan items. Ticket Chat uses the phase pin and ticket-wide permissions.

Native Codex plan items carry `kind: "plan"` in the browser contract and render
as Markdown assistant messages outside tool groups, identically for deltas and
restored history. Completed revisions stay visible. The [ticket Chat timeline](tickets.md#agentic-ticket-board)
combines planner and implementer history visually without duplicating Codex's
authoritative conversation storage. Approval uses the workflow's saved revision.

Managed ticket implementation and rebase turns support owner steering. Forge
verifies workspace ownership, serializes per-thread operations, and submits
`turn/steer` with `{threadId,expectedTurnId,input:[{type:"text",text,text_elements:[]}]}`.
The text item contains exactly the trimmed owner message. Skill references
continue to produce structured inputs. Keep cached assignments, plan text,
transcripts, report boilerplate and owner-guidance wrappers out of steering.
The response is `{turnId}` and must match the expected active turn. These shapes
were verified with `codex app-server generate-ts` from Codex `0.164.0`
against the [official steering documentation](https://learn.chatgpt.com/docs/app-server#steer-an-active-turn).
Steering starts no turn and adds no execution. Runtime completion remains
authoritative even if it precedes the steering response. Stale or inactive turns
are rejected; transport failures never trigger replay. Ticket workflow
serialization also prevents steering after completion/merge queuing. Waiting
structured requests use existing replies; planner feedback requires an idle or
failed workflow.

A follow-up on a settled implementation or rebase thread starts a turn on the
same thread with only the trimmed owner text, including after scheduler restart.
The assignment and earlier summaries remain in the conversation. If the turn
settles without a valid report, Forge can request the [completion report](#managed-implementer-completion-reports)
in a separate turn. See [fresh-thread recovery](tickets.md#implementation-context-handover).

Controlled Chromium tests cover independent threads, activity, interruptions,
reopening, failed sends/replies, approval/input, reconnects, automatic recovery and
mobile layout. Screenshots live under `artifacts/forge-browser/`. Authenticated
live ChatGPT inference remains a separate manual check.

### Cost and usage

The Costs page at `/costs` opens from the global header's square `$` control,
between the notification bell and the Settings cog, and reads `GET /api/costs`
through the owner-only API. Legacy Settings Costs links such as
`/settings?view=costs` replace-redirect to the canonical `/costs`, preserving
other query parameters and the fragment. See the
[navigation contract](foundation.md#navigation). Both cost endpoints accept
`?range=-7d` and default to that range when
omitted. Use a positive whole number with `d` or `hr`; duplicate and malformed
values return 400. Days are rolling 24-hour periods. The page offers `-28d`,
`-7d`, `-1d`, `-12hr`, `-1hr`, and custom input in the top-right selector.
The selection is preserved in the URL and carried into the ticket Cost tab.
The Costs header cog opens local currency and monthly plan settings.
Both views display token counts with up to three significant figures and lowercase
unit suffixes such as `300k` and `1.22m`. Total input includes cached tokens and
shows the cached percentage in parentheses. Displayed currency amounts are rounded
to two decimal places.
Usage and estimated API costs include whole turns by timestamp of turn start.
The stacked token chart groups those same turns into UTC days, or UTC hours for hour ranges
of at most 24 hours. The page also shows a ticket phase breakdown and
[per-ticket estimates](tickets.md#ticket-cost)
for every board ticket, including archived tickets, tickets with no repository
references and tickets without usage in the selected range. Ticket rows open
details on Costs and show no single-repository label. The table initially shows
15 tickets in the selected sort order and loads 15 more at a time. Changing the
sort resets the visible count. Ticket rows show a status icon and link to the ticket.
Ticket usage is aggregated
by ticket ID, independently of a turn's execution repository. See
[board ownership and execution context](tickets.md#agentic-ticket-board).
The OpenAI and Ollama summary cards show input, output, estimated API cost in AUD,
and a weekly limit figure. Token counts and costs use the selected range, including
historical repository chat usage. OpenAI shows the live weekly allowance remaining.
Ollama shows the OpenAI API equivalent and estimated weekly allowance saved. The
provider table lists named providers and shows API estimates to the cent
and each provider's share of recorded input plus output tokens to one decimal place.
`GET /api/costs` returns `providerTotals` by type and `providers` with those metrics
per named provider. Retired providers appear only when they have usage in range.
Legacy records without an ID count toward the sole known OpenAI provider, or appear
as OpenAI history when attribution is ambiguous. See [model providers](foundation.md#model-providers).

The Ollama equivalent applies the configured OpenAI comparison model’s Standard
text rates to Ollama’s recorded input and output. The default benchmark is
`gpt-6.1-terra`. The UI shows best-effort AUD equivalents using the recorded cache split.
Ticket API and effective costs show recorded local amounts grouped by historical currency.
Quota timestamps use relative labels with the exact timestamp on hover.
Differences in tokenization and cache behavior make these scenario estimates.
Usage charts and [ticket cost summaries](tickets.md#ticket-cost) include both
provider types.
The page retains manual refresh, retry, and five-minute refresh. Legacy project
Cost URLs and API routes are unknown routes with no redirects.
Cached input is included in input totals, and reasoning is included in output.

Forge records the dispatch before starting inference and binds it to the Codex
turn ID at acknowledgement or the first matching event. SQLite stores cumulative
turn counters, duration, outcome, and the dispatch billing snapshot. Recoverable
usage and terminal metadata are replayed from retained Codex rollouts at startup.
Startup selects both candidate sets in SQLite, in order: recovery first, then
price backfill, so backfill sees recovery's results. Recovery reads turns missing
outcome, model or pricing-unavailable flag, duration, aggregate input, or required
long-context counters. Backfill reads Ollama rows whose benchmark rates are absent
and whose comparison model resolves through saved benchmark, provider mapping, then
default, and other rows with no `apiUsd` that either lack saved rates for a catalog
model or have saved rates with usable aggregate counters. Each set is fully read in
row-ID order in 500-row pages before its updates are written, and completed, priced
history stays out of both decoders.
API costs apply long-context rates when identifiable per-request counts cross the
model’s threshold. Incomplete request breakdowns use the base rates for unknown
requests. Existing FX and pricing snapshots are preserved and missing estimates
can be backfilled at the current catalog rates. The dashboard displays normalized
request counters from Codex telemetry when the turn has no aggregate counts.
Interrupted inference can leave usage unknown. The API omits conversation content,
Codex identifiers and account credentials.

The [Forge usage and costs dashboard](development.md#forge-metrics-and-dashboards)
charts recorded token usage, cost estimates and weekly quota over time.

Ticket Chat uses the latest context sample and model context window from the
same notification. The gauge requires a sample, caps its ring at 100%, and shows actual usage in its tooltip, even above 100%. Context can shrink after compaction. Completed ticket chats
load stored history without resuming Codex in a removed worktree.

Account-wide quota windows come from `account/rateLimits/read` when available.
The current OpenAI section shows the live percent remaining for the sole weekly
window or the `codex` bucket when multiple weekly windows exist. If neither can
be read, the live figure is unavailable. The account details show reported
window length, remaining allowance and reset time. Each window bar starts full
at 100% remaining and shrinks toward 0% as usage increases, matching the
[project Board toolbar](tickets.md#agentic-ticket-board)
allowance convention. A quota timeout leaves the shared
execution connection open.

#### Quota cost attribution

Weekly windows are identified by `minutes === 10080`: use the sole weekly bucket,
or the stable `codex` bucket when multiple exist. Missing or ambiguous selection
makes attribution unavailable. Consecutive observations in the same bucket and
reset cycle allocate the nonnegative increase in proportion to each turn's saved
API-cost increment, including historical repository chat usage in the denominator. SQLite saves
samples and interval allocations atomically and idempotently; repeated notifications,
restarts and dashboard reads cannot add duplicate turns or allocations. Reset
timestamps within five seconds are treated as the same cycle. The startup
migration corrects jitter-inflated legacy intervals from the original observations.
For a previously unallocated interval, Forge estimates per-turn weights only
when every overlapping OpenAI turn has verified terminal timing, usable pricing
and no existing allocation. The UI identifies these backfilled estimates.

Missing pricing, absent activity, counter decreases, reset boundaries, unavailable
selection and gaps over fifteen minutes leave observed consumption unallocated.
Per-bucket observed consumption equals ticket allocations plus chat allocations
plus unallocated consumption. Unobserved consumption is unknown. Raw observations
remain available independently of the dashboard and attribution selection.
The dashboard counts intervals whose ending observation falls after the range
start and at or before the response timestamp. Ticket and chat estimates include
the allocations from those intervals for turns that started in the range.
Effective USD cost is `percentage / 100 × monthlyPlanLocal / usdToLocal / 4.33`,
using each turn's saved values. Both quota attribution and effective cost are
estimates: account-wide counters include external activity and delayed updates.
See [billing and exchange rates](development.md#cost-settings) and
[ticket summaries](tickets.md#ticket-cost).

Ollama weekly allowance saved multiplies benchmark API-equivalent USD by observed
weekly percentage points per USD. Forge divides the sum of OpenAI allocation
percentages by the sum of those allocations' API-cost increments for one weekly
bucket in the selected range. Without a single bucket and positive observed
consumption, the estimate is unavailable for priced usage. Missing AUD FX affects
the AUD estimate independently. Savings can exceed 100% across multiple weeks.

#### Weekly budget capacity

The owner-only Costs response additionally returns `weeklyBudget`: account-wide
weekly bucket series, a default bucket ID, remaining percentage, reset and last
observation timestamps, freshness, and an additional-ticket estimate or an
unavailable reason (`learning`, `stale`, `reset-passed`).
Bucket identities are stored separately from display names. SQLite retains samples
across restarts; the collector coalesces and serializes requests at startup, turn
dispatch, completion and every five minutes without
requiring an open dashboard. Missing quota data leaves token and cost views usable.
The open dashboard also refreshes every five minutes and supports manual Refresh.

Each bucket uses observations across all projects within the selected range. Valid
intervals are consecutive samples in the same reset cycle, at most fifteen minutes
apart, with no counter decrease. Consumption sums positive percentage-point changes;
the denominator counts first-time Done transitions in those intervals, including
archived tickets. Historical completion times remain unknown. At least 24 observed
hours, three completions and positive consumption are required. Capacity is
`floor(remaining percentage / (consumption / completions))`: 40% remaining with
5 percentage points per ticket gives approximately eight additional tickets.
Fresh exhausted allowance shows zero; samples older than fifteen minutes or past
reset suppress estimates. The response includes sample size and observed period.

The response includes the resolved `weeklyBudget.window` bounds. The responsive burndown
uses those bounds, shows all recorded cycles and gaps over fifteen minutes, and marks
each recorded cycle's start at 100%. Each cycle has a clipped dashed linear reference
from its weekly start to its reset. A range beginning mid-cycle starts with its first
recorded observation. A labelled selector defaults to the lowest remaining bucket.
Both time charts use Recharts and expose values on hover and keyboard focus.
This is budget capacity, not a guarantee of completing work in the remaining time:
other account activity and changing ticket complexity affect it.
It imposes no spending cap or scheduler enforcement.

### Codex quota recovery

Codex reports a structured usage-limit error as `codexErrorInfo`
`usageLimitExceeded`, which Forge maps to the usage-limit turn failure. A managed
ticket phase enters the durable `quota-wait` recovery state only when that signal
appears on an interrupted or failed phase thread whose failure matches the tracked
turn, the ticket is a non-archived In progress ticket, and the current phase's
provider pin is OpenAI kind. Retried Codex events collapse onto the one recorded
wait. Standalone chats, Ollama failures, transient HTTP 429 rate-limit errors and
unrelated workflow failures never enter quota recovery, and existing generic
failures lack the evidence required for automatic recovery.

The recorded wait keeps a sanitized summary of the exhausted windows, the next
check time and the interruption identity; the public projection exposes only the
sanitized summary, and the board and Chat show **Pending**. Forge identifies the
5-hour and weekly windows by their reported durations of 300 and 10,080 minutes
from `account/rateLimits/read`; a missing window identity or reset time stays
unavailable in the copy. The workflow service runs the first quota read when the
qualifying failure is recorded, then a scheduler tick checks the waits due every
15 minutes, sharing one account read across all eligible tickets in a cycle. Zero
quota requests happen when no ticket waits. A missing, failed or inconclusive read
keeps the ticket pending. Resume requires fresh data confirming headroom below 100
percent for every saved window kind and no exhausted window; a passed reset
timestamp alone is insufficient. Resumed work re-enters the normal serialized
scheduler with the same pinned model, thread, worktree and interrupted operation,
keeping its reservation and saved context, exactly once per interruption. Ready
ticket admission continues to skip OpenAI while the account reports an exhausted
quota window. See [quota recovery](tickets.md#quota-recovery-pending).

The quota notification offers **Reassign to {name}** when Forge can select a
replacement: the first active agent other than the current assignee in the same
catalog order as `TaskAgentService.list`, holding a configured model on an active
provider of kind `ollama`. Temporary capacity and worker health never change the
label. `POST /api/tickets/:id/reassign-quota` validates the echoed interruption
identity and the replacement's eligibility, then queues the current phase with the
selected agent on a fresh thread in the same worktree. The replacement phase's
initial provider selection is restricted to Ollama kinds, after which normal model
priority, compatibility, health and capacity checks govern dispatch. The wait,
quota notification and interruption identity clear when the reassignment commits;
history and workspace progress survive, and a handoff history row records the
retired implementer. Stale identities and ineligible agents return a transition
conflict. See the [board contract](tickets.md#quota-recovery-pending).

## Managed implementer completion reports

Managed Implementer work, including rebase and owner-guided turns, requires a single JSON completion report. Ordinary assignments and report-only requests advertise complete, incomplete and handover. Forge accepts the legacy spelling for either the status or the note field. See the [report format](tickets.md#implementer-completion-and-handover). Forge requires an explicit complete verdict for the full assignment before advancing a subtask or queuing a merge. A valid incomplete report can trigger up to three automatic work follow-ups over the lifetime of the same chat, including reports from ordinary clarifications; after that, owner guidance is required. Emergency steering requests an immediate complete or handover report. Every valid handoff starts a successor on the same worktree, including after research or with uncommitted work. The pinned provider's [max handoffs limit](foundation.md#model-providers) sets the boundary: with no intervening progress, the Nth consecutive handoff report makes the ticket fail with the `handoff-loop` completion failure, is flagged for attention, and requires owner guidance, which resumes work on a fresh Implementer thread. N is the provider's saved limit (1, 2, 3, 4, 5 or 10) and defaults to 3; `null` (Unlimited) never stops on the count, and an edit to the provider applies from the next report without resetting the count. The same limit also bounds consecutive invalid completion reports: the Nth consecutive invalid report fails the ticket with the `invalid-report` completion failure and queues no correction; a valid report or owner guidance resets that count.
Each accepted handoff records a checked history row numbered with the consecutive accepted-handoff count captured at write time; rejected handoffs and owner-driven reassignments carry no number. See [ticket history](tickets.md#ticket-history).
Each handoff successor starts its own row in the ticket's [chat thread list](tickets.md#ticket-chat), labeled **Handoff** after its predecessor thread.

Forge reads the completed turn's marked final answer. If Codex supplies no marked answer, Forge checks the terminal item of that same turn when it is a completed assistant message. The report validator accepts a single JSON object, a reply consisting of one JSON code fence, or a standalone JSON object on the last nonblank line. When headroom permits, Forge requests a bounded number of consecutive report-only corrections on the same thread, each identifying the violated validation rules and asking the agent to put the JSON object on the final line of the response without Markdown fences or trailing text. See [ticket completion and handover](tickets.md#implementer-completion-and-handover) and [implementation context handover](tickets.md#implementation-context-handover).

### Required check repair turns

When a [required merge check](tickets.md#required-merge-check) fails, Forge can
queue a repair on the existing Implementer thread and worktree. The managed
prompt includes the candidate SHA, Forge and GitHub run references, and bounded
failed-job and failed-step metadata from the saved run. It identifies GitHub
diagnostics as untrusted data. The turn follows the completion-report protocol and must
produce a different clean, committed candidate. Forge persists the repair intent
and reconciles ambiguous dispatch through Codex history. Board dispatch rules
apply to repair turns. Owner guidance continues to use the trimmed owner text.

### Pre-merge review turns

The [ticket scheduler](tickets.md#pre-merge-review) starts a fresh managed
Reviewer thread with the ticket scope, exact local `main` and candidate SHAs,
and the saved [Review agent instructions](foundation.md#forge-settings). The
assignment covers the complete committed diff between those SHAs. Repository
content is evidence for the review.
The Reviewer thread appears as its own row in the ticket's
[chat thread list](tickets.md#ticket-chat) and is read-only once settled.

Forge applies a read-only sandbox on thread start and resume, including
reconciliation, and forces approvals to `never` at turn start. It disables
ticket mutation tools and web search for the Reviewer. These controls also
apply when the ticket uses **Full access** for implementation.

The Reviewer is instructed to end the turn with one JSON object, using exactly
the fields shown below.

```json
{
	"reviewAreas": {
		"correctness": { "score": 100, "summary": "Reviewed behavior matches the ticket scope." },
		"maintainability": { "score": 95, "summary": "The change follows the existing service boundaries." },
		"performance": { "score": 90, "summary": "The added work is bounded by the size of the committed change." },
		"security": { "score": 95, "summary": "The change preserves the existing authorization checks." }
	},
	"findings": []
}
```

Each score must be an integer from 0 through 100. Each finding supplies an
`area` matching a review area key, a `severity` of `Critical`, `High`,
`Medium`, or `Low`, a `disposition` of `blocking` or `advisory`, and a
`summary` with evidence. Area and finding summaries must be nonblank and at
most 2,000 characters. An empty findings list is valid.

Review the ticket's acceptance criteria and the supported workflows the diff
changes. Block only for a demonstrable violation of an explicit acceptance
criterion, a material regression in a supported workflow, or a credible risk
to security, data integrity, or availability. Cite affected code and explain
the conditions, evidence, and user impact. Treat speculative edge cases, style
preferences, minor inefficiencies, and optional hardening as advisory. Explain
scores below 80 with specific evidence.

Forge computes the verdict using the [merge gate](git-and-ci.md#pre-merge-review-gate).
The next Reviewer receives the prior rejection as reference and should accept
a repair that follows an offered option unless a concrete failure or unmet
requirement remains.

A repair starts a fresh thread for the configured Implementer on the same
worktree, with the original ticket scope, the approved plan when present, and
the blocking findings and below-minimum scores with their evidence as
reference data. The turn uses the ticket's
selected tool permission mode and the normal completion-report protocol. Forge
requires a different clean commit before returning to CI and review.

### Upstream conflict recovery turns

[Upstream conflict recovery](git-and-ci.md#upstream-conflict-recovery) pins a
named Agent and dispatches one managed rebase turn in a
[dedicated workspace](workspaces.md#upstream-conflict-recovery-checkouts).
The Code dialog follows the turn through the existing conversation transcript.
Recovery threads stay out of chat lists and ticket scheduling. The dialog
provides no composer or follow-up actions. It shows tool progress without
raw command arguments or output.

Forge reads the final answer for the dispatched turn after it completes
successfully. The final nonblank line must be a standalone
`{"status":"complete"}` object to proceed to Git verification. The Agent can
report `{"status":"incomplete"}` when it cannot finish. A failed, interrupted
or malformed turn leaves the checkout available for diagnosis. Forge handles
all publication.

# Agent usage overview

The Model providers tab shows provider usage from the Costs API for the last seven days. Input totals include cached tokens, and the cards flag incomplete records. See [provider overview](foundation.md#provider-overview) and [ticket scheduler metrics](tickets.md#agent-scheduler-metrics).

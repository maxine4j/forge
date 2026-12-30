# Forge access and application foundation

## Navigation

Forge opens Home Overview at `/`, a cross-project view of unarchived in-progress
and Ready tickets. The Home Board tab at `/board` lets the owner manage the queue
across projects. See the
[home queue contract](tickets.md#global-active-tasks-home). The right-aligned
global navigation contains Projects, a [notification bell](tickets.md#pending-notifications)
(`/notifications`), the Costs page (`/costs`) and Settings (`/settings`). The bell,
Costs and settings controls are icon-only links with matching square hit areas,
in that order.
The Projects navigation control displays the current ready project, or the first ready project when none is selected. Its name opens the global home; within a project it opens that project at Code. Its chevron opens a searchable switcher and a separate View all projects link, which is the only in-app entry to the Projects page (`/projects`). Switching to another ready project from the switcher keeps the selected project tab: the destination opens at the same section's base URL, without the source project's ticket, chat, branch, file, pipeline run or fragment. On global pages such as Projects, Settings and Notifications the switcher opens Code. The switcher renders even with no ready projects, and View all projects still opens the Projects list, which handles repository creation, import and retry. `/projects` stays directly addressable for legacy bookmarks. A project opens at Code and
offers Code, Board, [Backlog](tickets.md#agentic-ticket-board), Pipelines, Terminals and
[Chats](workspaces.md#project-chats) tabs. Settings offers
Model providers, Agents, Git, CI providers, Disk usage,
[Docker containers](tickets.md#docker-containers) and [Forge logs](#forge-logs). Costs is a standalone global
page at `/costs`; see [cost and usage](agents.md#cost-and-usage).
See [project navigation details](workspaces.md#navigation-history).

Project browser URLs use the local repository name, for example
`/projects/homelab-dashboard/code`. Slugs use lowercase ASCII letters, digits,
underscores and hyphens. Names that yield an empty slug use `repository`.
The earliest project keeps the plain slug when names normalize to the same value.
Later duplicates and UUID-shaped slugs append `~` and the project UUID. Existing
UUID URLs redirect to the slug with the section, query and fragment preserved.

React Router owns navigation and modal history. Deliberate opens and section
changes add entries, with [bounded tab history for tickets](tickets.md#task-navigation).
Selecting the displayed section does not add an entry. Back and Forward
traverse one entry. X/Cancel and Escape dismiss the top modal to its parent,
skipping its section history without pushing a closing entry. After Forge entries
are exhausted, Back follows normal browser history. Project, ticket and epic
creation forms and provider, pipeline and settings dialogs use a footer
**Cancel** button. On settings that apply immediately, Cancel dismisses the
dialog and previously applied settings stay saved. Native dialog cancellation
is prevented and routed through this same controller; native pickers and popovers
retain their dismissal priority. Hidden retained views have no active dialogs.

Every page accepts `ticket=TASK-n` with `tab=details|chat|history|cost|utils`. Direct
links establish a dismissible parent preserving the pathname, unrelated query
parameters and hash. Costs opens tickets over its own `/costs` URL. The shared
application ticket host stays outside retained page containers and shares the
live ticket, epic and notification collection. At widths ≥1024px those views shrink beside a
580px non-modal right panel below navigation; other pages show a centred 580px
native modal. Below 1024px the native modal fills the visible viewport and covers
navigation, adapting to safe areas and keyboard changes. Resizing retains the
mounted ticket and its drafts and reading state. Confirmations remain modal and
notifications follow the active native modal or the application body when docked.
See [ticket presentation and history](tickets.md#task-navigation).

One application guard protects unsaved ticket, epic, repository-creation and
Board-settings edits. Navigation that would lose edits offers **Keep editing**
and **Discard changes**, including Back, Forward, links and modal dismissal.
Keeping preserves the location and draft; discarding clears only affected edits
and completes the original navigation once. Tab changes retain drafts without a
prompt. Busy dialogs cannot be escaped by Back. Draft contents stay in browser
memory, outside URLs and history state; Forward never restores discarded edits.
The editor retains its commit/discard exit restriction. See
[task modal ancestry](tickets.md#task-navigation) and
[workspace navigation](workspaces.md#navigation-history).

Legacy `/repos`, `/tasks`, `/agents` and `/config` browser URLs redirect to the
corresponding views and preserve ticket deep links. Legacy Costs links such as
`/settings?view=costs` replace-redirect to the canonical `/costs`, removing
`view=costs` and preserving every other query parameter and the fragment. Bare
`/tasks` and `/backlog` links open the
global home, while legacy links that name a ticket, epic or view keep their existing resolution.
Old provider links open in Model providers.
Old Config links without a provider open in Git.
Project APIs use the `/api/projects` namespace; tickets use
owner-authorized `GET/POST /api/tickets` and ticket-ID routes instead. See the
[workspace navigation contract](workspaces.md#slice-2-integrated-manual-workspace-and-pr-review).

The global header and browser favicon share the Forge hammer mark.
Forge can be installed from iPhone Safari or Android Chrome through browser controls.
Its owner-authorized manifest uses credentialed fetching, launches `/projects` in a
standalone window, and provides hammer icons matching the favicon, including an
Android maskable icon, a monochrome notification badge and an Apple touch icon.
The app opts into edge-to-edge
layout with `viewport-fit=cover` and uses the safe-area insets reported by the
browser to keep controls clear of system bars and cutouts. Installation requires
authenticated HTTPS ingress and network access. An installed app may need a
separate ingress login. Opted-in installations receive browser push notifications
through a root service worker with owner-only enrollment on the Notifications
page; every new bell-feed entry triggers a best-effort push on each enabled
installation and Forge provides no offline cache. See
[browser push notifications](tickets.md#browser-push-notifications),
[installation and device verification](development.md#phone-installation) and
[browser push verification](development.md#browser-push-verification).
The Costs page's Cost tracking section uses the owner-only settings API to persist local
currency and monthly plan price (AUD and A$30 by default). Validate a supported
currency and a finite, nonnegative amount. Changes affect future turns. Cost APIs are owner-only and
project-independent. See [cost settings](development.md#cost-settings) and
[ticket cost contracts](tickets.md#ticket-cost).

## Live updates

Each page shares one read-only WebSocket at `/api/live`. The handshake
requires the owner identity and the exact configured origin, like
[terminal WebSockets](workspaces.md#slice-2-terminal-contract). Connections receive JSON arrays
of changed topics for the board, ticket workflow, ticket history, project
chats and projects. Clients read current snapshots through the existing HTTP
APIs on selection, change, reconnect and return to the foreground. Disconnected
visible pages refresh every 20 seconds while the socket reconnects with backoff.
[Conversation updates](agents.md#following-chat-activity) use their existing
thread-specific event stream.

## Shared selection dropdowns

All selection dropdowns use the shared frontend `Dropdown` and `DropdownSurface`
primitives, browser auto popovers and CSS anchor positioning. The dark surfaces
appear adjacent to their triggers in dialogs as well as on the page, flip when
needed, stay within the viewport and scroll long lists. Form triggers fill their fields; composer and toolbar triggers
remain compact. Composer autocomplete and disclosure controls are separate.

Single selects are controlled labelled comboboxes with listboxes exposing selected
and disabled options. Options carry a value, display label, plain-text matching
label, optional decorative icon and disabled state; declarative `DropdownOption`
children provide the same data contract. Enter, Space and arrows open the popup.
Arrows and Home/End move the active option without saving; Enter/Space commits.
Case-insensitive prefix typeahead resets after 700 ms and repeated characters
cycle matches. Matching labels can include newline-separated aliases, including
epic keys and titles; currency matching uses codes independently of flag icons.
The active option stays visible. Disabled options are skipped, and disabling a
single-select control or enclosing fieldset dismisses its open popup. Refreshing
options never commits a value, including retained unavailable model values.

Single selection closes and restores trigger focus. Escape dismisses only the
popup, including inside ticket dialogs. Tab dismisses and continues focus traversal
from the trigger. Outside clicks dismiss without moving focus back to the trigger.
The [repository multiselect](tickets.md#ticket-execution-settings) shares the
surface and dismissal contract, retains checkboxes and chips, supports keyboard
navigation and repository-name typeahead, and keeps the popup open for toggles,
including while immediate saves temporarily disable its controls and then restore
checkbox focus when the user has not moved elsewhere.
See [epic membership](tickets.md#epics-and-grouped-backlog) for icon and save behavior.

## Shared notifications

The application-level React `ToastProvider` exposes `useToast().notify(message,
variant?)`, with `error` as the default variant and `success` for existing repository
success notifications. Queue state lives in memory across route changes. API clients
do not notify. Views report browser-safe errors at the failed request or validation
attempt, suppress aborted and stale responses, and retain local state for loading,
validation styling and retry controls. Native form validation also uses the shared
notification. Saved failure explanations announce once on display or a meaningful
change; unchanged polling snapshots and rerenders do not repeat them. Failed status
indicators, historical conversation and log content remain in their relevant views.
Retained hidden views use `ToastVisibility` to suppress background notifications;
saved failures announce when their view becomes visible.

One toast is visible at a time. Distinct messages queue in arrival order and each
receives three seconds starting when visible. Exact message matches merge across
the active entry and queue: the first shows its original text, then `2x message`,
`3x message`, and so on. An active repeat restarts its full timeout and subtle
background sweep; a queued repeat keeps its position. Click, tap, Enter or Space
dismisses the focused toast and advances the queue. Removed messages start fresh
at count one. Retry controls and drafts survive expiry. Teardown clears timers,
listeners and queue state.

The clipped viewport slides the next toast upward over 180ms. Queued messages are
absent from the accessibility tree; active errors use an atomic alert live region.
The focusable dismissal button never takes focus automatically or submits/closes
the surrounding dialog. Reduced motion removes entry and sweep animation while
keeping the timeout. Default placement is bottom-left with 16px spacing, safe-area
insets and a 420px maximum width constrained to the visual viewport. At widths up
to 600 CSS pixels, visible chat composers register an anchor: the toast sits 8px
above the entire composer, including controls. Resize, scroll, visual viewport,
keyboard and chat visibility changes recalculate placement; hidden chats cannot
anchor. Tablets and laptops retain bottom-left placement.

Native modal open/close lifecycle registers the topmost active dialog as the toast
host. The single viewport uses a manual popover to escape clipping and remain
interactive above nested dialogs. Rehosting preserves the queue and deadline.
See [workspace notifications](workspaces.md#slice-2-integrated-manual-workspace-and-pr-review),
[agent chats](agents.md#interactive-agents), [ticket workflow](tickets.md#agentic-ticket-board)
and [pipelines](git-and-ci.md#manual-local-pipelines).

## Account login and application access

Retain the account setup experience from `codex-runner`, without remote-device
pairing:

- Provide ChatGPT account sign-in in Forge: verification link, one-time code,
  pending/completed/failed states, cancellation, and retry.
- Prefer app-server's structured `chatgptDeviceCode` login operation rather than
  parsing Codex terminal output. Use only fields supported by the pinned version;
  do not fabricate expiry values.
- Retain the GitHub `gh` account login flow for repository pushes and Actions
  access, with verified account status and actionable failures.
- Persist Codex and GitHub credentials in restricted volume directories. Do not
  expose credentials or raw CLI diagnostics in API responses or browser events.
- Account device-code authentication is distinct from remote-device pairing.
  Do not implement mobile pairing codes, remote-control enrollment, or paired
  device management: users interact with agents through Forge's web GUI.
- Initially deploy as a private, single-owner application behind authenticated
  PaaS HTTPS ingress. Validate browser origins for mutations and WebSockets.
- Forge access, ChatGPT login, GitHub login, and Git HTTPS credentials are separate
  concerns. Implement explicit authorization for terminal, file, review, and Git
  operations; do not assume upstream ingress supplies an application actor.
- Authenticated Git HTTPS access must work for ordinary Git clients. Resolve its
  credential and ingress arrangement explicitly before exposing Git hosting; a
  browser session alone is not a Git credential.

### Slice 1 foundation contract

Forge uses the [PaaS authenticated workload identity
headers](https://github.com/maxine4j/homelab-paas/blob/main/docs/networking-and-auth.md#authenticated-workload-identity-headers).
Private ingress (`public: false`) and no published HTTP host port are mandatory:
Envoy strips client identity headers and supplies `X-WEBAUTH-USER`. Forge validates
that GitHub username and authorizes only the configured `FORGE_OWNER`, compared
case-insensitively. Missing, malformed, duplicate, or disallowed identities fail
closed. Optional email/full-name headers never grant access. These assertions are
trusted only on the private proxy path; Forge does not authenticate direct HTTP
clients. Every mutation and future WebSocket handshake requires the exact
configured `FORGE_ORIGIN` HTTPS origin. Services recheck owner authorization.

Backend foundation configuration:

| Variable               | Contract                                                                          |
| ---------------------- | --------------------------------------------------------------------------------- |
| `FORGE_OWNER`          | Required GitHub username; the single application owner.                           |
| `FORGE_ORIGIN`         | Required canonical HTTPS origin, without path/trailing slash.                     |
| `FORGE_DATA_DIRECTORY` | Absolute persistent directory; defaults to `/data`.                               |
| `FORGE_PORT`           | HTTP listener port; defaults to `8080`; no host publication.                      |
| `FORGE_IMPORT_HOSTS`   | Optional comma-separated exact DNS host allowlist; defaults to no remote imports. |

### About settings

The read-only About tab at `/settings?view=about` shows the frontend bundle and
backend package versions and full commit SHAs, plus the backend build's pinned
Codex CLI version. The browser shows its own build immediately and requests the
owner-only `GET /api/settings/about` on entry and every 30 seconds while About is
open. The response uses `Cache-Control: no-store`.

The response contains `backend: { commitSha, packageVersion, codexCliVersion }`
and `relay: { status, build, clients }`. Relay status is `connected`,
`unconfigured`, or `unavailable`. The relay build contains its commit SHA and
package version when reported. The client list contains `{ workerId, commitSha }`
for each connected worker, including workers without saved Forge providers.
Missing or invalid SHAs appear as Unknown. Known SHAs that differ from the known
backend SHA carry a **Differs from backend** warning. An already-open tab can
show a changed backend build while retaining its frontend identity.
See [build metadata and verification](development.md#build-identity).

### Forge settings

The **Agents** tab places **Ticket agents** instructions below the reusable agents.
**Costs** includes **Cost tracking** below the dashboard. **Git** contains the
GitHub account and Git identity. Billing, ticket instructions and Git identity use
owner-only `GET/PUT /api/settings`. Saving a tab applies its fields. Instructions accept 4,000 characters each.
**Review agent instructions** saves `reviewInstructions` with the same
4,000-character limit and an empty default for new and existing settings.
Forge applies the saved text when starting a new
[managed Reviewer thread](agents.md#pre-merge-review-turns) for a ticket that
has [opted in to review](tickets.md#pre-merge-review).
Set both Git identity fields or clear both. The public settings contract no longer
contains inference routing, singleton Ollama configuration or OpenAI defaults.

**CI providers** saves the Forge-wide `ciProvider` through the same owner-only
settings API. The default for new and legacy settings is `{"kind":"local-act"}`.
GitHub Actions uses `{"kind":"github-actions","repository":"owner/repository"}`.
Forge trims the repository value and accepts only a GitHub owner and repository
name. Saving validates the name locally. Forge checks access when starting a
remote pipeline. Link the account under **Git** and grant the
[repository and Actions permissions](git-and-ci.md#ci-provider-configuration).
See [dispatch and recovery](git-and-ci.md#github-actions-dispatch-and-recovery)
and [the run dialog](workspaces.md#pipelines).

### Disk usage

The Disk usage tab shows free and total space on Forge's data filesystem, estimated allocated
bytes for pipeline directories, worktrees, known development caches and protected
application data, and Docker's active and reclaimable storage counts. Shared
files can count toward multiple entries. An unavailable measurement is explicit.
The browser measures on entry, while visible at one-minute intervals, and after
cleanup. Host Docker images and logs are managed by the deployment platform.

Each destructive action requires confirmation. **Delete all unused** covers
eligible pipeline directories and worktrees. **Delete orphaned** restricts that
action to directories with no associated record. Both recheck eligibility before
removal. Pipeline file removal retains run history.
Pending/running pipelines are protected. Forge never stores GitHub job logs;
see [GitHub Actions logs](git-and-ci.md#github-actions-logs).
Ready worktrees require archiving first.
Active agents, terminals and unfinished tickets protect their checkouts.
Running Docker bind mounts protect affected paths. File cleanup pauses when
Forge's internal daemon is configured and its mounts cannot be verified.
Failed, archived and orphaned checkout removal requires verifiable ownership,
an idle Git checkout and released runtime state. It discards all checkout files
and keeps Git branches and workspace records. Unverifiable orphan worktrees remain
listed. Known shared caches are individually clearable when Forge has no active
agent, terminal or pipeline. Repositories, credentials, database files and
Codex state stay protected.

Docker actions use only [Forge's internal daemon](development.md#docker-workloads).
`docker system prune -a --force` removes stopped containers, unused images and
networks, and build cache. `docker volume prune -a --force` separately removes
unused named and anonymous volumes. Both share the [Board Docker operation
lock and progress API](tickets.md#docker-containers) and are gated on pipeline
idleness.

**Reset Docker storage** performs the full nested daemon reset behind owner
confirmation: it stops the nested dockerd, removes its data root, runtime state
and socket, and waits for the replacement daemon to answer. It permanently
removes all nested Docker images, containers, volumes, and build cache and
interrupts running nested containers. It shares one application-level
reservation with the [ticket Done reset](tickets.md#docker-containers) and
Docker cleanup: an overlapping manual request returns HTTP 409 naming the
blocking pipeline work, cleanup, or reset, and performs no deletion. An
unsupervised deployment reports the action unavailable. Progress and the
terminal result stay in Disk usage and poll through the shared [Board Docker
operation API](tickets.md#docker-containers); disk measurements reload when the
attempt ends. A successful operation reports `reclaimedBytes`, the nonnegative
difference between allocated bytes below the nested data root measured after the
retired daemon stops and after the replacement answers. A null value is an
unavailable measurement, distinct from a measured zero; Docker's reclaimable
estimate and Forge's `/data` filesystem figures do not enter the calculation.
Persistent Forge data, workspace bind-mount contents and credentials stay outside
the deletion boundary.

| Owner route                                  | Contract                                                                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /api/settings/disk-usage`               | Inventory, sizes, statuses, removal eligibility and Docker usage.                                                                                      |
| `POST /api/settings/disk-usage/cleanup`      | Single item `{mode:"item",target:{kind,id}}` or bulk `{mode:"unused"}` / `{mode:"orphaned"}`. Returns removal and skip counts plus failed item labels. |
| `POST /api/settings/disk-usage/docker-prune` | `{target:"prune"}` or `{target:"prune-volumes"}`. Returns a Docker operation with HTTP 202.                                                            |
| `POST /api/settings/disk-usage/docker-reset` | `{}`. Returns a Docker operation targeting `reset` with HTTP 202; busy responses return 409.                                                           |

Mutations require the configured origin. Requests use fixed identifiers and never
accept filesystem paths. See [workspace storage](workspaces.md#slice-2-manual-workspace-foundation)
and [pipeline storage](git-and-ci.md#manual-local-pipelines).

### Forge logs

Open **Forge logs** directly at `/settings?view=logs`. The tab receives new
stdout and stderr lines from the Forge HTTP application while it is visible and
live. Pause or hide the page to release the stream and retain the current list.
Resume or return to the page to receive new lines. Leaving the tab clears the
view. The list retains the newest 1,000 entries in arrival order and follows
output while scrolled to the bottom. **Copy logs** copies all retained sanitized
lines in order. Structured rows show severity, time, message and HTTP request
fields when available, with expandable context and diagnostics.

`GET /api/settings/logs/events` authenticates and explicitly checks the
configured owner. A supplied Origin must equal `FORGE_ORIGIN`. Fetch Metadata
identifying a cross-origin request is rejected. The endpoint sends
`text/event-stream` with `Cache-Control: no-store` and
`X-Accel-Buffering: no`. Named `log` events carry JSON with `source`
(`stdout` or `stderr`) and a sanitized `line`. The stream sends a heartbeat
comment every 15 seconds and disconnects when pending output would exceed
128 KiB. Connections and reconnections start with new output.
See the [capture lifecycle](architecture.md#forge-log-capture).

### Model providers

When relay discovery is configured, connected named Ollama workers are saved as providers named for their worker IDs. The owner-only provider API returns optional read-only `contextWindow` and `supportedConcurrency` values from fresh worker telemetry. A newly discovered provider starts with its `maxConcurrentAgents` scheduling limit set to the worker's reported concurrency; later discovery updates keep the owner's current value. These telemetry values do not change Codex context settings. Owner create and patch inputs cannot set them. Last known capabilities and providers remain saved when workers disconnect or the relay is unavailable. See [relay discovery and upgrades](development.md#ollama-relay-discovery).

The relay also receives optional macOS telemetry from workers; its private
snapshot and retention are described in [relay telemetry](development.md#ollama-relay),
and the [worker guide](../services/ollama-client/README.md) explains the optional
power probe.

Providers may specify a compaction threshold in tokens. Codex uses the configured override where applicable. Managed Implementers use Codex's default compaction behavior and Forge uses their pinned threshold for [implementation and rebase handoffs](tickets.md#implementation-context-handover). With no configured value, Forge uses 75% of the reported model window for handoff steering. Clearing an existing value removes the override for future pins. For Ollama, choose a threshold below the deployed context size with headroom for instructions, tool output, and generation. See [Codex lifecycle](agents.md#codex-harness-and-lifecycle) and [ticket execution settings](tickets.md#ticket-execution-settings).

Fresh installations have no providers before relay discovery. The Model providers
tab uses the [provider overview cards](#provider-overview) with an Edit action on each.
Add and edit use routed dialogs at `/settings?provider=new|<id>`. The editor shows the
OpenAI account or Ollama endpoint and offers Remove provider, which adds `remove=true`
and requires confirmation. Dialogs use shared history, dismissal, draft guards,
dropdowns and toasts. Cancelling OpenAI authentication leaves its saved card
reconnectable. Existing verified credentials can be reused.

Owner-only APIs (mutations require the configured origin):

| Route                                        | Contract                                               |
| -------------------------------------------- | ------------------------------------------------------ |
| `GET/POST /api/model-providers`              | List active providers / create a named provider.       |
| `GET /api/model-providers/health`            | Owner-only current provider health (IDs and statuses). |
| `PATCH/DELETE /api/model-providers/:id`      | Edit configuration / retire after confirmation.        |
| `GET /api/model-providers/:id/model-options` | Selected provider's model and thinking catalog.        |

Browser contracts live in `@forge/contracts/model-providers`. Health is checked on demand in
[Agents](tickets.md#named-agents) and is not cached. IDs are stable; kind is immutable.
Names are trimmed, required, at most 120 characters, and unique
among active providers ignoring case. At most one active OpenAI provider exists,
including incomplete login; the type picker disables OpenAI and SQLite enforces
the restriction transactionally. Any number of Ollama providers can be configured,
each with a container-reachable HTTP(S) Responses API base URL
ending in `/v1`, without credentials, query or fragment. Saving Ollama performs no
connection test or model discovery.

`GET /api/model-providers` returns active providers ordered with kind `openai`
before `ollama`, and within each group by saved display name using English
collation with base sensitivity; providers whose names compare equal are ordered
by UUID ascending. A rename moves the record to its new position on the next
fetch, and retired providers are absent. The owner-only
[Named agents](tickets.md#named-agents) API returns agent records in the same
name ordering.

Ollama model selection is read live from the provider endpoint's `/models`: the
owner-only `GET /api/model-providers/:id/model-options` route returns that
provider's `data[].id` values sorted and de-duplicated before a model is selected.
The same list backs the model options for Agents and ticket snapshots. Forge
fetches the list on demand. Saving a provider performs no request. Starting a
[project chat](agents.md#interactive-agents) requires an explicit Ollama tag.
A tag the provider does not report is rejected as `unsupported-settings`.
If the endpoint is unreachable, provider discovery returns
`agent-unavailable` (503) so the model picker can offer a retry. Options for an
existing execution configuration fall back to its saved model. See
[relay forwarding](development.md#ollama-relay).

Provider create, edit and read contracts include `maxConcurrentAgents`, a
positive integer that defaults to 1 for new and upgraded providers. The provider editor
exposes it as **Max concurrent agents**. The slider offers 1–5 and 10; an existing
custom limit remains selectable. Lowering it preserves current
[ticket phase reservations](tickets.md#agentic-ticket-board) and blocks new
admissions until the count falls below the limit. The provider limit is shared
across all named Agents. It is one of three concurrency levels: the
[Agent limit](tickets.md#named-agents) and the board-wide In progress cap in
[Agentic ticket board](tickets.md#agentic-ticket-board) apply alongside it, and a
dispatch needs capacity at all three.
New phases skip full providers and skip OpenAI while
its account reports an exhausted Codex quota window. Existing phases keep
their pinned provider.
A managed In progress phase interrupted by that limit enters the durable quota
wait shown as **Pending** and resumes automatically once fresh data confirms
headroom; see [quota recovery](tickets.md#quota-recovery-pending).

The saved, active OpenAI or Ollama provider editor offers **Release concurrency
locks** and **Archive provider** in the top-right **Provider actions** menu. The confirmation names the saved provider and warns:
“Use this only to recover from stuck concurrency locks. Work that is still running
will continue. Forge may start additional work and overload this provider.” Cancel
is focused first; Cancel or Escape returns focus to the menu trigger. Confirmation sends
one request while pending. Success reports the release and keeps the editor and its
draft open; failure keeps the warning open for an explicit retry. Add and archive
dialogs do not offer the action.

The owner-only, same-origin `POST /api/model-providers/:id/release-concurrency-locks`
takes an empty request and returns an empty `204`, including when no locks match.
Unknown providers return `404` and retired providers return `409`. This break-glass
action releases capacity accounting without cancelling work; see
[provider admission](architecture.md#provider-admission).

Provider create, edit and read contracts also include `maxHandoffs`, the number of
consecutive managed Implementer handoff reports or invalid completion reports allowed
before progression stops. The
supported values are 1, 2, 3, 4, 5 and 10 plus `null` for Unlimited. Create requests
may omit the value and records saved before this setting decode with the schema default
of 3, so no SQLite migration or rewrite is needed; an omitted `maxHandoffs` in a PATCH
preserves the saved value. The provider editor exposes it as **Max handoffs** beside
**Max concurrent agents**, with a trailing Unlimited stop and the same keyboard
support, and reopening the editor shows the saved value.

Forge applies the latest saved limit for the provider pinned to the implementation phase
at the moment it processes each report, so an edit takes effect on the next report without
resetting the count or reopening a failed ticket. Retired providers keep their saved limit
for phases already pinned to them, and a missing pin or provider record uses 3. Unlimited
skips the cap. See [implementation context handover](tickets.md#implementation-context-handover)
and [managed implementer completion reports](agents.md#managed-implementer-completion-reports).

The OpenAI provider editor reuses the [account APIs](#account-login-and-application-access) and device-code flow.
Model and thinking selections live in the [Agents tab](tickets.md#named-agents).
Ollama providers can optionally select a comparison model from the pricing table.
The selector loads the owner-only `GET /api/model-providers/comparison-models`
catalog, independently of OpenAI account availability. If it cannot load, saving
an Ollama provider waits for a successful retry. An obsolete saved selection is
shown as unavailable until replaced.
An empty selection uses `gpt-6.1-terra`. Historical snapshots keep their saved prices.
See [Ollama cost estimates](agents.md#cost-and-usage).
Provider responses never contain credentials or internal login identifiers.
Invalid input returns `invalid-provider` (400); duplicate names or OpenAI creation
return `provider-conflict` (409); unknown and retired selections return
`provider-not-found` (404) and `provider-retired` (409). Missing required selection
returns `provider-required` (400).

Retirement hides cards and new selections while preserving historical records,
credentials, conversations and workspaces. A replacement OpenAI provider can reuse
the retained account. [Ticket phases](tickets.md#ticket-execution-settings) snapshot routing.
The [versioned migration](development.md#named-provider-upgrades) runs before recovery.

### Repositories and imports

Repository management retains the internal project API: `GET/POST /api/projects`,
`GET /api/projects/:id`, and `POST /api/projects/:id/retry`. Inputs and responses
use `@forge/contracts`. Public project values contain ID, name, creation
timestamp, and `creating/ready/failed` status. Ready projects eligible for
[upstream sync](git-and-ci.md#sync-with-upstream) also include `upstreamSyncAvailable: true`,
derived from actual Git remote presence, independently of the saved source.
Repository IDs initially
equal project UUIDs. Inputs are limited to a 120-character name and optional
2048-character HTTPS source; JSON bodies are limited to 16 KiB. The initial store
supports at most 1000 projects. Errors expose fixed codes, never credentials,
paths, source URLs, SQL, or subprocess diagnostics. `GET /health` is an internal
liveness endpoint and discloses only `{"status":"up"}`.

Creation persists a `creating` intent before Git operations. Bare repositories are
prepared beneath an owned staging directory and published by rename. An exclusive
sibling claim file reserves staging ownership before directory creation; recovery
can complete interrupted initialization without adopting unclaimed directories.
Ownership markers and bare-repository validation are required before adopting any existing
path. Startup reconciles `creating` intents and verifies `ready` paths before
serving requests. Failures retain intent and data as `failed`; only explicit retry
repeats failed work. Recovery never deletes or overwrites unrelated paths. Import
fetches heads/tags idempotently and preserves the remote symbolic HEAD when
available. Before publication, the validated source is saved as Git remote
`upstream`. Interrupted imports and startup recovery add missing upstream remotes
from saved sources without overwriting existing remote configuration, refs,
objects or credentials. Newly created repositories have no upstream. Git
configuration remains authoritative; no remote URL is exposed by the project API.
Imports do not create a checkout or run hooks/submodules.

Remote import supports credential-free HTTPS on port 443 only, without query or
fragment, against the configured exact host allowlist. The owner must trust the
configured hosts and their DNS/network destinations. Redirects, local paths,
other Git protocols, credential helpers, interactive prompts, hooks, and global
Git configuration are disabled. Each Git command has a 120-second deadline and
1 MiB output bound. Private-repository credentials and authenticated Git HTTPS
hosting are deferred; no Git hosting endpoint is exposed by the foundation.

Pinned Node 24.22.0 was evaluated with built-in SQLite 3.53.4. `DatabaseSync` runs
in a dedicated worker behind an asynchronous contract, with WAL, foreign keys,
full synchronous durability, a five-second busy timeout, serialized requests,
at most 100 statements per transaction, 100 queued requests, and 1000 result rows.
Worker startup/exit failures reject pending operations; close drains accepted work.
Startup must set `umask(0o077)`, create/restrict the data directory to `0700`, and
complete database/schema initialization and project recovery before listening.
The runtime must retain the single-instance `recreate` deployment policy.

The account backend pins `@openai/codex` to `0.171.0`. Its supported account
protocol was checked against that binary's generated JSON schemas and exercised
with a credential-free stdio initialization/account-read integration test. Live
ChatGPT/GitHub sign-in remains a manual validation; automated tests use no live
credentials. One
long-lived private app-server connection initializes once, sends `initialized`,
correlates numeric request IDs, and accepts only the three account operations
needed here. Requests have a 15-second deadline, at most 32 pending requests,
and a 1 MiB maximum JSON frame. A malformed frame, process exit, or missed
deadline rejects pending work and invalidates the connection; no request is
replayed. Status polling may reconnect and read actual account state, but never
starts login or agent execution.

Account APIs are `GET /api/accounts` and
`POST /api/accounts/:provider/{login,retry,cancel}`, where provider is `codex` or
`github`. Mutations accept no fields. They use the same owner and origin policy
as project APIs. Browser-safe contracts expose provider connection availability,
an optional verified account name, and login state
`idle/pending/completed/failed/cancelled/uncertain`. Only pending states carry a
validated provider verification URL and one-time code; expiry is not fabricated.
Failures contain fixed actionable codes: `unavailable` (check CLI installation
and credential-home permissions), `verification-failed` (check connectivity and
account access), `login-failed` (request a fresh code and check device-login
settings), or `connection-lost` (outcome uncertain; verify then explicitly cancel
or retry). Raw CLI diagnostics remain operator-only. Successful login requires
an actual ChatGPT `account/read` or GitHub `gh api user` result; a completion
notification or zero exit code alone is insufficient.

SQLite `account_login_attempts` stores only pending intent, never codes, IDs or
credentials. Intent precedes login. After application restart, an interrupted
attempt remains uncertain alongside the verified current account until explicit
cancel/retry. An uncertain Codex attempt resets the old app-server connection
before another login; late notifications cannot complete a replacement attempt.
GitHub login uses `gh auth login --web --insecure-storage --scopes workflow`
against `github.com` with HTTPS Git. The `workflow` scope supplements the CLI's default scopes so
authenticated pushes can update `.github/workflows/*`, including through
[Code tab sync](git-and-ci.md#sync-with-upstream). Each owner-initiated
login requests this scope; existing credentials are preserved without automatic
refresh or scope detection. Login validates the known device prompt, bounds
prompt/verification commands to 15 seconds and 64 KiB output, and stops an outstanding login after
a local 15-minute deadline. This deadline is not a provider code-expiry claim.

Account process initialization creates/restricts `/data/codex` and `/data/github`
to `0700` and existing credential files to `0600`. Startup's `0077` umask applies
to new credentials. Codex uses `cli_auth_credentials_store="file"`; GitHub uses
`GH_CONFIG_DIR`. Child environments exclude ambient API keys and GitHub tokens,
so verified account status reflects persistent credentials. One process adapter
owns at most one app-server. Children run in dedicated Unix process groups;
shutdown sends TERM, waits up to one second, then KILLs the group and awaits
direct-child stream closure. A naturally exiting leader also terminates remaining
group members. Descendants that deliberately escape their process group are
outside this boundary; container startup must provide an init process to reap
orphaned descendants. Long-lived Codex stderr retains a bounded 64 KiB diagnostic
tail rather than accumulating without limit. Recreate deployment remains mandatory
to prevent multiple application instances sharing account homes.

Slice 1 serves a responsive React interface from the same application as its API.
Projects, Pipelines, Notifications and Settings sections use the shared section
header for titles and actions. Costs and Notifications use the banded variant.
Initial section loads keep their headers visible and use skeletons for the
pending content, with a status announcement for assistive technology.
Owners can list/create/import/retry repositories and connect ChatGPT/GitHub using
verification links, one-time codes, cancellation, verification and explicit retry.
The Projects list updates automatically. Create project opens the creation and import
form in a dialog.
Account status refreshes on return to the page and every minute while visible.
A pending login refreshes every three seconds. Reads are serialized with actions
and abort on unmount. Failed creation refreshes durable project intent for explicit retry.
All API responses are validated by the browser; device links are limited to the
provider's exact verification page. No editor, terminal, tickets, PRs or agent-turn
UI is included in this slice.

Production startup restricts the data root, initializes SQLite/schema and recovers
projects before listening. Codex initializes asynchronously after HTTP starts;
unavailable account processes/homes do not withhold health or project access.
Account checks/retries reattempt credential-home initialization after permission
repairs. GitHub verification uses bounded, separate stdout/stderr: `gh api
--include user` must return a validated HTTP 200 and username; HTTP 401 means
signed out, other failed verification stays unavailable. Shutdown closes HTTP,
GitHub and Codex before SQLite, in reverse acquisition order. HTTP stops accepting
requests, then cancels owned Git process groups before waiting for request drain;
SQLite remains available to persist failed import intents. Git helpers are also
terminated on leader exit and the 120-second deadline, with a 1 MiB combined
output bound and injected timers. Interrupted startup recovery finishes recording
its result before database closure. Expected process
shutdown does not report a provider failure. Partial startup and listener errors
exit unsuccessfully after registered cleanup.

Built assets require owner access, reject traversal/symlinks, and serve only
approved public file types. Navigation falls back to the frontend; unknown
`/api` paths return JSON 404 and missing assets never fall back. Hashed assets
use private immutable caching; HTML/API responses use no-store. CSP permits
same-origin scripts and styles, allows inline style elements needed by the editor
and terminal, and blocks framing; device pages open separately. The explicit
`style-src-elem 'self' 'unsafe-inline'` exception does not authorize inline scripts,
eval or inline style attributes. Browser validation configures Zod's supported
`jitless` mode before loading schemas, avoiding its eval capability probe.

# Provider overview

Agents → Model providers shows each active provider's type icon, name, and health in the
card header. Each capacity bar fills according to reserved slots and shows the
running count over the configured limit inside the bar. The cards also show
capabilities and recent usage. Create agent sits beside the Agents heading above
the Agent queues. Token counts use compact suffixes, and the Input
line includes the cached share when input is positive. Health and usage load when
the view opens, and scheduler capacity updates while the tab is visible. Reserved capacity can exceed the configured limit
after a limit reduction. See [ticket scheduler metrics](tickets.md#agent-scheduler-metrics) and
[agent usage](agents.md#agent-usage-overview).

# Relay provider metrics

The owner-only `GET /api/model-providers/relay-metrics` returns current relay snapshots for matching named Ollama providers with `Cache-Control: no-store`. Readings are not saved with provider settings. Provider cards show sample freshness, the worker client commit when reported, and available macOS readings below recent usage. Optional `gpuDataSource` identifies the sample’s GPU collector (`nvtop`, `powermetrics`, `nvidia-smi`, or `unavailable`). Forge selects GPU utilization as the first reported value in device order, skipping null or missing entries while preserving a reported `0`; GPU memory keeps the first device with a valid used/total pair. The two values may come from different devices in the same sample, and system memory still comes from `hostMemory`. See [relay telemetry and retention](development.md#ollama-relay) and the [worker setup](../services/ollama-client/README.md).

On a matching macOS card, relay live details render in their own section below the seven-day usage rows. It lists GPU usage, then the GPU data source, then System memory immediately followed by GPU memory when present, then the identity, battery, power and version rows, and finally Relay metrics freshness with its timestamp and the worker client commit when supplied. Idle readings render as zero. A matching relay worker without macOS metadata still shows its available relay details in that section without the macOS heading.

Legacy snapshots can omit `gpuDataSource`. Forge also omits unrecognized values
while retaining the remaining readings. System memory describes the host's RAM,
and remains available independently of device memory and GPU source.

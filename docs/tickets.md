# Forge ticket and PR workflow

## Recovering ticket work from Ticket actions

Tickets In progress whose execution was interrupted because Forge restarted,
crashed or updated are requeued on startup and redispatched on their existing
thread without an owner reply. The restarted turn keeps the phase, worktree,
branch and provider pin. Explicit stops and recorded execution failures still
wait for owner recovery. During graceful shutdown, Forge stops scheduling and
drains the current scheduler tick before closing AgentService, leaving active
turns available for [startup reconciliation](agents.md#interactive-agents).
Startup skips agent records for other board statuses unless a recorded
cancellation or manual merge still needs to settle an execution before cleanup.

**Reconcile execution** on an uncertain ticket retries a failed workspace before
resuming its existing thread. If the workspace or execution still cannot be
recovered, Forge shows the error and retains the uncertain execution for another
attempt. Reconciliation preserves the branch and chat and does not replay
previous input. See [chat recovery](agents.md#interactive-agents).

Open **Ticket actions** in an unarchived In progress ticket with an assigned workspace.
**Commit checkpoint** saves tracked changes, deletions, and non-ignored untracked
files on the ticket branch. Forge displays the commit SHA and returns that same SHA
if the tree is unchanged. **Merge branch into main** takes the clean, committed
tip, squash-merges it onto local main as a single Forge-identity commit, records
that commit's SHA and marks the ticket Done. Both actions work while Chat or the model provider
is unavailable, including when an execution is still recorded as running.
For tickets with [pre-merge review](#pre-merge-review) enabled, the scheduler
requires approval on the verified candidate for its own merge. The owner can
confirm **Merge branch into main** at any review stage, including after
**Changes requested**, without waiting for repair attempts to finish. Forge
lands the current committed tip and keeps the saved review result visible.

If local main has diverged, update the ticket branch before retrying.
After an interrupted merge, Forge checks the recorded SHA against local main.
If it was landed, Forge records Done and the merge milestone. If it was never
landed, click Merge again after checking the branch. Cleanup waits for any
potentially active ticket execution to settle, and Chat history remains available.
See the [squash-merge rules](git-and-ci.md#manual-ticket-squash-merge)
and [workspace safeguards](workspaces.md#ticket-recovery-workspaces).

## Implementation context handover

An explicit retry after a context failure opens a fresh Implementer thread on the saved worktree with the same phase pin. It asks the Implementer to inspect the current changes and commits, includes the owner's trimmed directions and any saved subtask scope and bounded context, and ends with one completion instruction for the current assignment. Forge removes complete standalone copies of its completion instructions from saved or pasted recovery text before rendering that prompt, including older checkpoint requirements. Startup reconciles existing turns without replaying work or announcing a restart. A queued owner follow-up dispatches once on its existing thread. See the [managed turn contract](agents.md#managed-implementer-completion-reports).

Managed Implementers use Codex's default automatic compaction. Forge uses the [pinned provider threshold](foundation.md#model-providers) to steer active implementation and managed rebase work when the turn's peak usage reaches that value. With no configured threshold, Forge uses 75% of the reported window. A crossing remains latched for that turn after usage falls. Forge waits for pending requests to resolve and records one steering attempt against the active turn. The emergency steer asks the Implementer to stop immediately and report from what it already knows. It may commit existing assignment changes only if a safe checkpoint is immediately possible. It reports complete when the assignment is finished, committed and ready to advance or merge, and handoff whenever work or verification remains. Forge sends the steer regardless of reported headroom and reconciles ambiguous results without replay. See [agent execution](agents.md#codex-harness-and-lifecycle).

Forge processes valid reports directly from settled work turns. Ordinary and emergency handoffs can resume from investigation, uncommitted changes or a committed checkpoint, and count equally against the pinned provider's [max handoffs limit](foundation.md#model-providers). The count stops progression on the Nth consecutive valid handoff report, where N is the provider's saved value (1, 2, 3, 4, 5 or 10) and Unlimited when it is `null`, and defaults to 3 for new and older records. The successor keeps the phase, worktree, branch, provider pin, assignment and merge-attempt count, and receives the latest bounded handover. Forge rebuilds ordered assignments from the saved structured subtask at dispatch time. A valid complete report follows the normal [progression and merge rules](#implementer-completion-and-handover).

A handoff-loop failure records the finite limit that stopped progression as the optional `handoffFailureLimit` workflow field, captured at failure time so later [provider edits](foundation.md#model-providers) cannot change the explanation. The workflow response includes it only for the `handoff-loop` completion failure and clears it together with that failure when owner guidance resumes the ticket. The private attempt count stays out of every projection. Ticket Chat states “Progression stopped after reaching the configured limit of N consecutive handoffs.” with the captured numeral, using the singular “handoff” for 1, and falls back to “Progression stopped after reaching the configured handoff limit.” for older failures recorded before the field existed. Both readings keep the guidance sentence that resumes the ticket.

Missing or invalid work reports get same-thread report-only correction turns when headroom permits. Each correction identifies the violated validation rules and asks the agent to put the JSON object on the final line of the response without Markdown fences or trailing text. Ordinary report recovery can proceed with unknown headroom. After emergency steering, recovery requires at least 4,096 tokens of known headroom. Report-only turns are exempt from automatic steering and can hand off the existing worktree. The pinned provider's [max handoffs limit](foundation.md#model-providers) also bounds consecutive invalid reports: the Nth consecutive invalid report fails with the `invalid-report` completion failure and queues no correction, with the default of 3 and `null` (Unlimited) removing the count cap. A valid report or owner guidance resets the count, and context exhaustion during recovery leaves the worktree, commits and provider pin available for explicit owner recovery.

An explicit retry after a context failure opens a fresh thread. Forge rebuilds
the assignment from the saved subtask, approved plan, ticket, or rebase scope and
includes the owner's message as recovery guidance. Fresh recovery includes
available bounded handover or previous-subtask summary and the completion
requirements for the current phase and subtask.

## Chat inference speed

Ticket Chat shows the latest-turn effective rate (`tokens/s`, output tokens divided
by total model-request time, rounded to one decimal) for planning and
implementation, including reopened and read-only completed/archived chats. Hover,
keyboard focus or tapping the button reveals aligned label/value rows: the assigned
agent (assigned tickets only), provider, model, thinking level when set and compact
context usage, then input tokens with the cached share at one decimal, output
tokens, model-request time, time to first token, generation speed and effective
rate. Token counts are compact-formatted and durations read `d h m s` with
two-decimal seconds.

New turns show “Prefilling...” and count model-request time from the turn start
until completed requests arrive; tools, approvals, clarifications and plan review
retain the current value. Unavailable values read “Unavailable”; zero, infinity and
historical wall-clock estimates are not displayed. Worktree cleanup preserves
measurements. See [the agent performance contract](agents.md#latest-turn-inference-performance) and
[persistence](architecture.md#private-request-telemetry).

## Pending notifications

The bell in the global navigation opens `/notifications`. Ticket and epic
links in the feed preserve that parent through reload and Back/Forward. The bell
announces the count and shows an orange badge when positive.
An empty feed shows a centered sleeping bell illustration above **No pending notifications**.
New identities pulse for two seconds after the initial
successful snapshot; unchanged snapshots and removals do not pulse. Reduced motion
disables animation.

Each card has an Archive notification button. Archiving hides that occurrence from
the shared feed and count without resolving its request or changing its workflow;
the request remains actionable in its chat. A resolved condition that recurs gets a new
notification. See [notification metadata](architecture.md#notification-metadata)
and [request lifecycle](agents.md#notification-request-lifecycle).

The owner-only `GET /api/tickets/notifications` returns validated ticket/epic
context or a project chat request with its project ID, chat ID and display title.
All cards include a stable identity and first-observed timestamp. The chat title
links to the selected project chat, and its inline form uses the same reply
endpoint as the conversation. Each request counts once, including multi-question
requests. Cards are globally oldest
first, with identity breaking ties. Archived tickets and superseded executions
are excluded. Questions, approvals, saved plan reviews and execution/cleanup
attention use the existing action APIs. Plan feedback can carry `revision` and
rejects stale revisions under workflow serialization. Cleanup reconciliation can
retry a failed merged-workspace cleanup without repeating the merge.
Failed execution cards with an existing agent conversation offer Retry when
there is no more specific recovery action. Retry sends “Continue with your current task”
through the [ticket chat message flow](agents.md#interactive-agents).
Quota cards never offer Retry. A quota card names the exhausted 5-hour and weekly
windows with their reported reset times, and offers **Reassign to {name}** or
**View ticket** depending on catalog selection. See
[quota recovery](#quota-recovery-pending).

Backlog and project boards share the feed through [live updates](foundation.md#live-updates).
Background ticket collection and
workflow reads toast once at the third consecutive failure. A successful read
resets the count. [Chat reconnects and snapshot failures](agents.md#interactive-agents)
follow the same threshold. Notification feed failures retain the last
successful count and cards and expose Retry; opening a tab or ticket never
dismisses a condition. Actions check the current identity, prevent repeated local
submission, then refresh on success or failure. Only authoritative resolution
removes a card. Ticket cards use the ticket modal's breadcrumb and status pill, show
the notification's relative age, and align submission and recovery actions to
the right. The ticket ID opens ticket Chat. Request drafts share Chat's in-memory
draft map and survive tab changes and failed submissions. Notifications
has no creation or backlog-filter toolbar. See [agent request lifecycle](agents.md#notification-request-lifecycle)
and [metadata persistence](architecture.md#notification-metadata).

Standalone chat notification headers lead with the linked chat title, with the
relative age below and the archive action alongside the title. Completion cards
also show the project name next to the age. Notification header and excerpt links
are styled without underlines.

A standalone project chat completion that Forge receives while nobody actively
views that chat adds a `chat-completed` card carrying the project name, the
chat display title (falling back to “Forge chat” when blank), the completion
timestamp and a Markdown excerpt of at most 240 Unicode code points including
any truncation ellipsis. The feed renders the excerpt using Chat's Markdown renderer.
The excerpt falls back to “Response complete”
when the turn carries no usable answer. The chat title links to the selected
project chat; the card has no reply or action form. Suppressed completions
record an archived decision and never appear. Completion decisions survive
restarts, duplicate completion signals do not add cards, and a later successful
turn receives a fresh identity. A chat counts as actively viewed only when a
focused, visible Forge page has that exact chat selected in the project Chats
panel; see the [viewing lease rules](agents.md#interactive-agents) and
[agent completion lifecycle](agents.md#notification-request-lifecycle).
Verifying this flow locally uses temporary SQLite, controlled clocks, controlled
Codex events and the injected push sender; see
[chat completion verification](development.md#chat-completion-verification).

## Browser push notifications

The settings cog next to the Notifications heading opens the browser push controls.

Every entry `NotificationService.list` returns for the bell feed — plan review,
implementation review, execution/cleanup recovery, ticket agent requests and
standalone chat requests and standalone chat completions — can trigger a browser
push notification on each opted-in installation, including while no Forge page is
open. After startup recovery, Forge
reads the bell feed once per second while at least one installation is enrolled and
sends only for IDs added since the preceding successful snapshot. The first snapshot
after startup and after each enrollment is a baseline and never replays historical
IDs. Unchanged snapshots and removals send nothing; a condition that recurs with a
fresh identity sends again. Delivery is best-effort: no historical backfill, no
replay after downtime, and no delivery guarantee. Provider `404`/`410` removes only
the matching subscription; other failures leave subscriptions intact and later
delivery attempts continue. Delivery runs independently of bell reads and actions.

The alert preview carries the ticket key and title as its title — `<ticket key> —
<ticket title>` — and a fixed body line for its condition: “Plan ready for
review”, “Implementation ready for review”, “Task needs attention”, “Feedback
required”, “Approval required” or “Response required” (a ticket request with no
request details). Standalone chat alerts use the chat display title as the title,
falling back to “Forge chat” when blank, with the request-kind body line. The
occurrence ID remains the notification tag, and the click target stays pinned to
`/notifications`: a tap focuses an open window or opens that route even when the
payload supplies a different URL. The root service worker uses nonblank trimmed
`title` and `body` payload fields and falls back per field to “Forge” and “New
notification in Forge.”, so legacy, partial or malformed payloads still produce a
usable alert. Plan text, request descriptions, questions, command and file
details and raw recovery messages stay in Forge and never appear in system
previews.

Chat completion alerts use `<project name> — <chat title>` as the title and the
bounded plain-text excerpt as the body; the excerpt intentionally appears in
system previews on opted-in installations.

Enrollment is owner-only and per installation. The Notifications page offers
explicit enable and disable controls for the current installation and reports the
state (off, on, blocked for the site, or unsupported context). Denied permission,
unsupported contexts and enrollment failures leave the in-app feed fully usable and
show the relevant status. Disabling one installation leaves the others enabled. On
iOS 16.4 or later, Web Push reaches only the Safari-installed Home Screen app; the
page shows Add to Home Screen guidance in that context.

Push notifications do not add
toast notifications, offline caching or launcher unread counts; see
[browser push delivery](architecture.md#browser-push-delivery) for persistence and
[browser push verification](development.md#browser-push-verification) for what
automation covers and which device behaviors remain unverified.

## Task navigation

Legacy Tasks and Backlog links redirect to the corresponding view. Bare `/tasks`
and `/backlog` links open the global active-tasks home. Saved ticket and epic
links from the old Backlog resolve through their project where available.
Every page accepts
`ticket=TASK-n` and `tab=details|chat|diff|history|cost`, including repository sections.
Ticket details render complete descriptions and plans as Markdown, with collapsed previews
showing at most four complete rendered text lines. Wrapped text and lines in separate Markdown
blocks count toward the limit. Blank source lines and spacing between blocks add no lines.
Each preview offers its own Show more control when the rendered text exceeds four lines at the
current width. Show less restores the collapsed preview. Visible links remain usable and clipped
links are skipped during keyboard navigation. Click the description text or focus the preview
and press Enter or Space to edit its complete saved Markdown source as plain text.
Archived descriptions remain read-only.

The read-only Diff tab loads on entry and shows a file tree followed by all inline
patches in one scrollable panel. The tree groups Committed, Staged, Unstaged, and
Untracked changes when present. Selecting a file jumps to its patch without
adding a browser history entry. The comparison uses the branch tip and its merge
base with local `main` for an in-progress ticket and the recorded squash commit and
its parent for a Done ticket. Ticket panes show skeletons while their content
loads. An empty diff,
a missing branch, and an unavailable comparison have distinct states. See the
[ticket diff contract](workspaces.md#ticket-diff-review) for checkout and output bounds.
When every section is present, the Details tab renders them in this order: Description,
Plan, Subtasks, Dependencies, and Agent Settings. The Subtasks section is its own labeled group showing
the saved structured subtasks in order in a read-only table; its status and activity follow
the current workflow progress. Tickets with no saved plan, a legacy plan, or an empty
structured subtask list show no Subtasks group. The Plan section contains only the plan.
Copy plan sits in the upper-right corner of the Plan box without taking up space above the
complete Markdown preview. It copies the complete plan, even when its preview is collapsed,
and reports success or failure through a toast. It is available for archived tickets too. See the
[development checks](development.md#development-checks).
The application owns ticket selection, mutations, draft/reading caches and one
shared ticket, epic and notification collection. Its details host sits outside
retained hidden pages, with agent options and visible error notifications.
The opening entry resolves the
remembered/default section in place, without another Back step. The first tab
change adds an entry and later tab changes replace it, so Back can restore the
opening tab before leaving the ticket. Opening a chat thread adds one entry
above its Chat list. Browser Back and Back to threads return to that list,
and Forward can restore the thread. Reload restores the current tab and thread.
Modal ownership, parent location, section depth and selected thread live in
typed router state. Form contents remain in memory.

Ticket/epic creation, Board settings, archive and return confirmations use the
same modal history as ticket and epic details. Back from a confirmation dismisses
only that confirmation. X/Cancel skips all sections of the current modal and
returns to its parent. Epic → child ticket, ticket → epic and epic → create
ticket preserve their parent location and reading state. Navigation that would
unmount unsaved edits requires the [application draft guard](foundation.md#navigation).
Successful actions retire their confirmation entry; Forward restores a view
without replaying a mutation. Direct ticket and epic links first establish a
page parent, once, preserving pathname, unrelated query parameters and hash;
reload preserves this ancestry without adding entries. Selecting another ticket
in an open panel records a selection in the same owner's history. Closing skips
all ticket selections and sections to return to the original parent. Unsaved
scope/title edits and busy actions also guard ticket switching.
Opening a [ticket reference from agent chat](agents.md#following-chat-activity)
starts a separate ticket history entry so closing it returns to the source chat,
including when that chat is in another ticket.
See [browser and gesture verification](development.md#android-back-verification).

At viewport widths of at least 1024px, project backlogs, boards and Notifications allocate a fixed 580px
right column below the usable global header. The panel slides in from the right
(without animation under reduced motion). Selecting another ticket keeps the open panel in place.
Its non-modal dialog has no backdrop
or focus trap; outside clicks leave it open. The project board stays centered as
the panel opens and closes when both fit side by side. It moves left as needed and narrows
when the remaining width cannot fit the full board. Toolbars wrap, board columns retain
horizontal scrolling, and backlog overflow stays inside the reduced task area.
As the board narrows, it scrolls horizontally only as needed to reveal the selected ticket's entire column, with a 12px gap beside the panel.
Backlog and Notifications content has a 16px inset beside the docked panel.
Notifications and Agents remain scrollable in the reduced task area, with provider
metrics adapting to the available width. On other pages, a native 580px modal is centred in both
axes with a maximum height of the visible viewport minus 32px. Below 1024px,
every page uses a native full-screen modal covering navigation, with safe-area
padding and visual viewport keyboard adjustments. Resizing changes the existing
surface without remounting the ticket, preserving drafts, section and chat scroll.
Initial focus enters the ticket and dismissal restores its opener; Escape respects
dropdown priority. Archive, return and unsaved-change confirmations remain modal
above every presentation. Loading and unavailable tickets use the same chosen
surface with a close action. Ticket creation and epic details keep their existing
presentation. See [site-wide navigation](foundation.md#navigation).

## Global active tasks home

The Forge brand and the Projects navigation name open the global home at `/`.
The **Overview** tab lists unarchived tickets across all projects in three
sections in a fixed order: **In progress**, **Ready for development** and
**Done**. Each section has its own empty state. Backlog and archived tickets never
appear in Overview.

Done lists unarchived Done tickets from every project in the past seven elapsed
24-hour days, newest completion first, under the Board's
[Done completion window](#board-columns-and-the-done-window): a completion at the
current time is listed and a completion exactly seven days old is excluded, and
missing, invalid and future `completedAt` values keep a ticket out of the section
just as they do on the Board. Overview shows at most the 10 newest eligible
completions across all projects; equal completion times keep their input order
at the cutoff. This cap is specific to Overview, so the Board's Done column
still lists every eligible ticket. Rows keep completion order, and a row that
expires while Overview stays open disappears without a reload, leaving its open
details panel in place. The section reads “No tickets completed in the past 7
days.” when the list loads successfully with no eligible ticket; loading and
error states suppress that message.

The **Board** tab at `/board` uses the project Board columns and move controls
across all projects, with the project name on each card. Its Ready column follows
scheduler scan order. Drag tickets between projects within the same Ready
priority to set queue order. Use ticket Details to change priority. A global
move keeps the ticket's owning project. Project merge checks are available from
project boards; ticket and epic creation is available from both the home toolbars
and project views.

Each section lists tickets together across epics and projects. In-progress rows
use the backlog comparator across the entire section.

Ready rows sort by priority and preserve `GET /api/tickets` order within each
priority. This matches the scheduler's priority, board position, and numeric ticket key order.
See [ticket priority and P0 preemption](#ticket-priority-and-p0-preemption).
Tickets that need setup or wait for capacity remain visible in board order; the actual
pickup can skip a blocked ticket, so the queue order is scan order, not a
guaranteed run order.

Overview shows one row per ticket. Open a ticket's Details to see its saved plan
subtasks and their progress.

The shared ticket collection carries an optional compact `subtaskProgress`
field with ordered `titles`, `completedCount` and an optional `currentState`
for the assigned subtask. It is derived from the existing workflow summary and
refreshes through the same live board subscription and polling fallback; it
carries display data only, never plan bodies, workflow IDs or execution
metadata.

Ticket and epic URLs on the home use the standard [modal history](#task-navigation)
and support direct load, reload and Back/Forward; closing returns to home. The
home dock presentation follows the shared navigation contract: details dock
beside the grid at ≥1024px and open full-screen below it. With the dock closed,
the home content uses the same centered maximum width as the Projects page, and
home content keeps that same maximum width when a ticket docks instead of
growing to the full viewport. See
[navigation](foundation.md#navigation) and
[workspace navigation](workspaces.md#navigation-history).

The global header of the home exposes the account-wide Board controls: the
shared Board settings dialog without the project-only merge check, the
pause/resume dispatch action, and the account-wide OpenAI weekly allowance bar
documented with the [project Board toolbar](#agentic-ticket-board).

The Overview and Board tabs share a Board actions toolbar offering Create ticket
and Create epic. Home creation always requires choosing the destination project:
the ticket form lists Project first in Fields and the epic form offers the same
Project selector after Description. Both forms mark Project as required, block
submission with a validation error until a project is chosen, and treat a
project-only selection as an unsaved draft. Changing the project in a ticket
draft clears the selected epic and dependencies while preserving the other
edits, and Epic and Dependencies stay disabled until a project is selected. A
successful ticket save closes the form and starts the ticket in Backlog; a
successful epic save opens the new epic's details on the originating home tab.
Project-scoped Board and Backlog creation keeps using the current project and
omits the Project selector.

## Agentic ticket board

The project Board toolbar shows the account-wide OpenAI weekly allowance remaining
to the left of Board settings. The bar shrinks as usage increases and refills when
OpenAI reports a reset. It uses the same [weekly window as the Costs page](agents.md#cost-and-usage),
refreshes every five minutes while visible and on return to the tab, and shows
Unavailable when quota data cannot be read.

### Agent backlog writes

The [project backlog tools](agents.md#project-backlog-tools) use the same ticket
and epic services as the owner API. Tool-created tickets start in Backlog with
execution settings unset and do not enqueue a job. Creates default an omitted
description to empty. Edits use a `TASK-n` or `EPIC-n` key and replace both
title and description. An explicit empty string clears the description.

Only active Backlog tickets outside reset can be edited. Omitting `epicId`
preserves membership, `null` clears it, and assigning a key requires an epic in
the same project. Edits preserve status, project, execution settings and board
position. The ticket workflow lock serializes edits with status transitions.
Completed epics remain editable. Listing, search, transitions, ordering,
archiving, deletion and workflow actions are outside the tool catalog.

See [listener scope](architecture.md#private-backlog-mcp) and
[verification](development.md#backlog-mcp-verification).

### Ticket priority and P0 preemption

Every ticket carries a priority on the wire as `P0` Critical, `P1` Major,
`P2` High, `P3` Standard or `P4` Low. Creation accepts an optional priority and
omitted values default to `P3`. Board cards show an accessible priority icon,
and the creation form and ticket details use the same icons in labelled dropdowns.
Every ticket response includes the saved value. An
idempotent startup upgrade adds the column and defaults every existing row,
including archived ones, to `P3`. Priority edits preserve status and board
position, and archived and Done tickets display the priority read-only.

The owner API and the private MCP share one mutation: owner-only `PATCH
/api/tickets/:id/priority` and the `set_ticket_priority` tool
[described with the backlog tools](agents.md#project-backlog-tools) validate
the value with the same schema, serialize eligibility and project-scope checks
with workflow transitions under the ticket workflow lock, and wake scheduling
after commit. Only non-archived Backlog, Ready and In progress tickets are
eligible; Done and archived tickets reject the write. The MCP tool scopes every
call to the saved thread project and maps unknown or other-project keys to
`not-found`, so an MCP promotion to P0 wakes the same scheduler path as an
owner edit.

The scheduler scans the global Ready queue in priority, then stored position,
then numeric ticket key order, across projects. It skips candidates that cannot
dispatch and continues scanning, so a blocked higher-priority ticket never holds
back other dispatchable work, and equal priorities follow column order.

When dispatch is enabled and the global In progress count equals the board cap,
a dispatchable Ready P0 can make room by displacing the lowest-priority
feasible In progress ticket. Victims rank from P4 through P1, then by later In
progress position and higher ticket number, and must be a non-archived non-P0
ticket whose released slot and claims would let the P0 dispatch under the same
eligibility rules as ordinary admission. P1–P4 Ready work never triggers
preemption, and P0 tickets and standalone chats never yield to it. A paused
board, an available slot, a count above a lowered cap, and blockers that one
victim cannot clear leave ordinary scheduling untouched. Preemption models only
the release of the victim's slot and claims; it never reverses a landed merge.

At most one unsettled preemption intent exists across the board, persisted in
its own SQLite table and bound to workflow saves in one transaction. While the
intent is unsettled the victim keeps its status and reservations, Forge starts
no new work on it, and owner feedback, approval and merge mutations conflict.
Repeated ticks and restarts never duplicate the displacement or release capacity
early. Forge confirms agent ownership, turn settlement and any queued or
retryable merge outcome before releasing the slot; a committed intent settles
across later ticks and restart. After settlement, ordinary scheduling
reevaluates priorities, capacity and pause state with current data: the victim
rejoins the top of global Ready ahead of existing tickets of the same priority,
so a dispatchable P1 or P2 still precedes a displaced P3.

Settlement preserves the victim's workspace, branch, commits, plan, approval
state, thread, provider pin and phase context, and releases its reservations
and the intent atomically. On readmission Forge reacquires capacity for the
saved phase, resumes interrupted work in the same thread, or restores the
parked approval, failure or merge state under its existing rules. This flow is
separate from the manual [abandonment and restart](#abandonment-and-restart)
workflow, which removes the worktree and unmerged branch; manual Return to
Ready and drag-and-drop behavior are unchanged.

### Structured Planner revisions

The Planner returns a complete native Markdown plan with level-two headings Goals,
Scope, Decisions, Acceptance criteria and Tests, once each in that order. The
Planner + subtasks preset adds Ordered subtasks and is the default workflow for
tickets without an explicit preset: a new proposal under the default requires at
least one ordered subtask, while explicit Planner + implementer keeps the
five-section form and rejects ordered subtasks. The first five have nonblank
bodies. An optional level-one title may
precede them. Ordered subtasks have consecutive `### 1. Title` headings and nonblank
Files, Dependencies, Expected changes, Exclusions, and Completion criteria entries.
Continuation lines are indented. The Planner supplies repository paths, symbols,
dependencies, and test commands; Forge validates structure, not their accuracy.
Each subtask includes its applicable decisions and verification commands so the
Implementer can execute it without the other subtask descriptions.
Plans are limited to 32,000 characters.

Each accepted revision stores original Markdown and parsed sections and subtasks
together in the workflow record. The public workflow response includes revision,
original text, and optional structured data; legacy plans contain text alone.
For structured plans with subtasks, the workflow response also includes
`completedSubtaskCount`: the completed prefix of the approved revision, bounded
by the saved list length. Planning, reset, and revision mismatch report zero;
a recorded result SHA reports the full list as complete. The field is omitted
for absent, legacy, and subtask-free plans.
Structured data can also represent a five-section plan with an empty subtask list;
rendering that form omits the Ordered subtasks section.
Invalid or missing output fails planning without replacing the prior
revision or releasing the Planner reservation; the owner can send feedback to the
same pinned thread or approve the prior valid revision. Previously saved
subtask-free and text-only plans remain usable through the whole-plan assignment
fallback. Planner + subtasks runs each
structured subtask in order in a fresh Implementer conversation on the same branch.
The prompt opens with the overall project plan as context, including its optional
title and all five plan-wide sections. Forge then assigns only the current subtask
and explicitly limits implementation to its scope. The assignment includes its
number, title and all five fields, configured implementation instructions, and the
commit and completion report requirements.
Fresh threads receive any applicable bounded previous-subtask summary or
handover. Ticket prose and sibling assignments stay out of the prompt. Review
renders the complete saved plan.
The Planner + implementer preset sends the entire plan to the Implementer. Text-only records use their original text.
See [agent lifecycle](agents.md#codex-harness-and-lifecycle).

Board, backlog, editing, validation, execution settings, recovery, history, Docker
and cost failures use [shared notifications](foundation.md#shared-notifications).
Retry and reconciliation controls remain available after expiry; saved failure
snapshots announce once on display or change. Historical ticket events remain in
History. Native confirmation dialogs host the same notification viewport.

Each project has a Backlog at `/projects/:projectId/backlog` for its tickets and epics,
and a Board at `/projects/:projectId/board` for its tickets. Creation from either
view uses the current project. Both views preserve `?ticket=:id` for selection, reload and history. The reusable
[Agents](#named-agents) catalog lives in Settings.
Board and Backlog actions sit beside the tabs when space allows. At narrower widths,
Board retains the Create ticket label, and Backlog groups Filters, Create epic and
Create ticket at the right end of the same row, in that order.

Backlog shows compact Key, Title and Status tables. The right-aligned Filters
dropdown sits below the tabs divider, alongside the visible ticket count when it fits,
and contains labelled Show done and Show archived
checkboxes. Changes apply immediately and leave the dropdown open. Both default
off. Browser storage key `forge.backlog.filters.v1` retains `{showDone,showArchived}`
across reloads and view switches; missing or invalid preferences default both to
false, and storage failures leave controls usable in memory. With both off,
only non-archived unfinished tickets appear. Show done includes non-archived Done
tickets; Show archived adds every archived ticket, including archived Done tickets,
independently of Show done. Show archived additionally reveals archived epic groups,
displayed with their archived children even when Show done is off. Both on shows
all tickets. Enabling Show archived starts bounded archive paging streams described
in [epic archive reads](#epics-and-grouped-backlog); routine board refreshes never
request archived collections while the filter is off. Counts, region labels and
empty states describe visible tickets. Archived rows display a yellow Archived status
pill; their stored workflow status still determines ordering and the completion icon. Its visible
count and row ordering follow collection updates. Within each section,
non-archived tickets precede archived tickets, then tickets sort by status:
In progress, Ready for development, Backlog, Done. Within a status, activity sorts
by notification (`needsAttention`), running (`agentStatus: "working"`),
queued/pending (`agentStatus: "queued"` or `resetting`), then others.
Notification wins overlapping flags; cleanup pending takes the queued/pending
rank even with a retained running flag. The final tie-breaker is the ascending
numeric ticket key (TASK-2 before TASK-10). Archived tickets use the same status,
activity and key tie-breakers. These tables sort a copy of the shared collection;
Board and scheduling order remain unchanged.
Board and Backlog use the same collection, create/details dialogs, status transitions,
archive controls and attention/agent indicators. Filtering and live updates preserve
open ticket details, including archived read-only controls. Board always excludes
archived tickets. Sections scroll with sticky
section headings. Ticket titles and fixed 80px status pills stay on one line
with ellipsis truncation at every width; ticket buttons retain full accessible
titles and hover text, and status hover text exposes the full label. Indicators
align to the right edge of the title column before the status pill, stay vertically
centered and do not shrink. Arrow keys, Home and End
select views; ticket-open buttons and dialog tabs support keyboard navigation.
The creation form contains Title and Description. Fields groups Priority,
Dependencies and Epic, with Priority defaulting to P3 Standard. Home toolbar
creation prepends a required Project selector before Priority; project-scoped
creation offers no project selector. Agent Settings
uses the same workflow, Planner, Implementer, permissions and agent input controls
as Ticket Details. Creation starts in Backlog and applies the default
[execution settings](#ticket-execution-settings) for choices left unset.
Scope and repository selection remain editable only
in Backlog status, regardless of selected view; Ready and In progress retain
their chat workflow. Inline editing, search, table reordering, bulk
actions, sprints and assignees are deferred. Priorities follow the rules in
[ticket priority and P0 preemption](#ticket-priority-and-p0-preemption).

### Board columns and the Done window

See [epics and grouped backlog](#epics-and-grouped-backlog) for grouping and
membership. The board has four columns: Backlog, Ready for development, In progress and
Done. The corresponding API statuses are `backlog`, `todo`, `in-progress` and
`done`. The bottom-left corner of each card shows its ticket icon and key,
prefixed by the epic icon and key followed by a slash when the ticket belongs
to an epic. The keys stay on one line with room for `EPIC-888 / TASK-8888`
at phone widths and space to see the edge of the next column. When the full
keys exceed the available space, the card uses the shorter `E-` and `T-`
prefixes and exposes the full keys in its tooltip and accessible button text.
Done shows only the past seven days: a ticket appears for seven
elapsed 24-hour days after Forge records its move to Done, newest completions
first, and drops off the board when its completion reaches exactly seven days old.
The column count and empty state describe those visible cards. Tickets with the
same completion time retain their saved order. A missing, invalid or future
`completedAt` makes a ticket invisible in Done, so it stays discoverable in
Backlog with **Show done**. A local timer reevaluates visibility at the next
completion or expiry boundary. An expired card keeps
its open details panel and backlog entry. The home **Overview** tab shares this
window in its Done section; see [the global active tasks home](#global-active-tasks-home). Forge derives `completedAt` from the
recorded Done transition or the legacy completion record; see
[epics and grouped backlog](#epics-and-grouped-backlog). The other columns support
pointer and touch reordering, edge scrolling and cancellation. Status transitions use
the board's drag controls; ticket details
shows a labelled, read-only status pill beside the ticket key in the header.
Eligible Ready and In progress tickets offer **Return to backlog** in **Ticket actions**.
The ticket header keeps epic/ticket keys, right-aligned execution status and these
actions on one row. Long execution statuses truncate with an ellipsis. Both header
actions use equal square buttons: 36px on larger screens and 32px at phone widths.
The menu action opens a confirmation titled “Return TASK-n to backlog?”.
It explains that execution stops and the execution worktree and unmerged branch
are removed while scope, settings and the latest saved plan are preserved.
Cancel or Escape closes only the confirmation and restores focus to the ellipsis when available.
Confirmation uses the move API, prevents duplicate submissions and becomes disabled
if an update removes eligibility. Failures toast and retain modal retry controls; success
keeps details open with cleanup progress. Archive retains its separate confirmation.
Dragging shares eligibility: Ready can move to Backlog, and In progress can move
to Backlog or Ready. These moves abandon execution through the existing move API.
Identity, project, scope, epic, settings and the latest saved plan
survive; approval, feedback, candidate, retries and active execution references clear.
Without `beforeId`, moves append to the destination. The move API defaults to a
same-project anchor. Home Board sends `scope: "global"` to allow a cross-project
anchor in the destination status. For Ready, a global anchor must share the
moving ticket's priority. Done and archived tickets cannot return.

### Abandonment and restart

The workflow serialization boundary rechecks status against scheduler pickup and
merges, then atomically saves the move and abandonment intent. A queued merge is
canceled; a completed merge cannot be undone. Public `resetting` state reports
`resetStage: stopping|cleanup` and an optional recoverable `resetError`. The old
workspace and agent IDs stay in private abandonment metadata until cleanup finishes.
Workspace allocation records its ID in workflow intent before preparation, so setup
failure before agent creation can still be abandoned and cleaned safely.
Cancellation is requested promptly for only these ticket agents. Reconciliation
never replays ambiguous dispatches and retains execution tracking until confirmed
settlement. Returning to Ready or Backlog releases the provider reservation in
the same save that advances the reset to cleanup. Forge wakes dispatch after
that save, so another ticket can use the slot while workspace cleanup retries.
Startup can settle abandoned agents from [verified lifecycle evidence](agents.md#ticket-cancellation)
before resolving the workspace or resuming a saved thread. The returned ticket cannot restart until its
reset completes. Workflow dispatch, feedback, approval and merge reject pending resets;
late results cannot advance the abandoned execution.

Cancellation and cleanup run outside the global workflow queue. Normal ticks and
startup recovery include resetting Backlog tickets. After agents settle, Forge
closes the terminal and [discards the owned worktree and unmerged branch](workspaces.md#ticket-abandonment-cleanup).
Failures persist for automatic retry; the existing reconcile action explicitly
retries cleanup. Metadata, agent records, historical usage, repositories and
credentials remain. The board exposes `resetting: true`; shared browser transition
eligibility disables restarting, Clear plan and conflicting actions until completion.

After cleanup Backlog is planning/idle; Ready is queued under normal dispatch and
capacity controls. Restarting with a saved plan creates a fresh implementer and
worktree from the selected repository's latest local main, automatically using the
plan without another planning or approval turn. **Clear plan** appears beside a
saved plan only on non-archived Backlog tickets. Owner-only
`POST /api/tickets/:id/clear-plan` returns the updated workflow and idempotently
clears the plan and approval after cleanup, preserving scope and usage. Restarting
after clearing uses the current scope, starting implementation for One shot and
planning otherwise. Abandoned threads and
worktrees are never reused. See [ticket cancellation](agents.md#ticket-cancellation).

Each ticket belongs to one project through `projectId`, a foreign key to
`projects.id`. SQLite allocates immutable, increasing `TASK-n` keys globally
across projects, restarts and concurrent creation. New tickets require an existing
project and start in Backlog. The owner can edit project scope, the trimmed title
(1–120 characters) and plain-text description (0–4000 characters, default empty)
while the ticket is in Backlog. Creating from a project board or backlog uses that
project and the creation form offers no project selector, while home toolbar
creation requires an explicit project; only ticket details can change it.
The global capacity is 1000 active tickets.

Moving to Ready requires the project's repository to be ready. Dispatch revalidates
readiness and records `executionRepositoryId` and `workspaceId`. Recovery,
planning, implementation, rebasing and merge reuse that recorded context. A board
move can only target a ticket in the same project and destination column. Global
ticket ordering remains available to the scheduler. Scope edits and workflow
transitions are serialized together.

The upgrade keeps each legacy ticket's first repository as its project. Unassigned
tickets and epics without a single child project use the earliest created project,
breaking ties by ID. If there are no projects yet, the first one created claims those
records. Existing epic memberships and execution snapshots survive the upgrade.
New or changed epic assignments require the epic and ticket to share a project. See
[development database care](development.md#development-databases).
The owner can archive a ticket from **Ticket actions** in its header after confirming. Archived
tickets leave the board and remain in [Costs](agents.md#cost-and-usage).
Forge retains the key, scope, status, workflow history and related data. The
ticket and workflow remain readable by ID.
Queued work can be archived before it starts. A running turn, unresolved dispatch
or pending merge must settle before archiving.

| Stage                 | Behavior                                                                                                                                                                                                                                                                                                                 |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Backlog               | The owner writes the scope.                                                                                                                                                                                                                                                                                              |
| Ready for development | The scheduler checks Ready tickets in priority, then board order, and skips tickets waiting for [dependencies](#ticket-dependencies), Agent or provider capacity. It persists In progress and the phase reservation together before workspace setup. An unusable assignment leaves the ticket in Ready with Retry setup. |
| In progress           | When planning is needed, a fresh Codex planner proposes a plan. The card shows an orange notification dot and Chat renders the Markdown plan and accepts feedback. Approve plan applies to the latest accepted revision. Implementation uses the same worktree and completed implementation goes to the merge queue.     |
| Done                  | Forge moves the ticket here after confirming its commit is in local main.                                                                                                                                                                                                                                                |

The serialized scheduler walks the assigned Agent's models in order. It skips
retired providers, unresolved models, selections incompatible with ticket
permissions, full providers, Ollama providers whose [health check](#named-agents)
does not report Healthy, and OpenAI while its reported Codex quota is exhausted.
A phase waits in the queue while its Agent is full or none of its usable
providers can accept work. The scheduler continues scanning the board and
reevaluates queued phases on subsequent passes. If no model is
usable, the phase exposes Retry setup. Before worktree or thread setup, the
scheduler persists the chosen model and routing with a reservation that counts
against both the [Agent's limit](#named-agents) and the
[provider's limit](foundation.md#model-providers).

Planning holds its reservation through tool calls, permission and input waits,
plan review and feedback, and releases it on approval. Implementation acquires
its own reservation and retains it through verification, merge retries and
rebases until Done. Pause, stop, retryable failures and restarts preserve
reservations. Archiving or abandoning work releases capacity once execution
settles. [Standalone chats](agents.md#interactive-agents) share each provider's
limit with ticket reservations. A chat claims capacity before dispatch and
holds it while launching, running, waiting for input, or uncertain after
dispatch. Proven setup failures and confirmed settlement release the chat's
claim and wake the scheduler. Lowering a provider limit preserves existing
claims and reservations and delays new work until usage falls below the limit.
A full provider rejects a chat submission with the reserving ticket's ID and
display key when a ticket holds a slot. The blocker opens over the
[Chats route](workspaces.md#project-chats), preserving the selection and draft.
When the preferred provider is full, a queued ticket keeps its assigned Agent
and tries that Agent's next eligible model in priority order. See
[provider admission](architecture.md#provider-admission).

The provider editor's [Release concurrency locks](foundation.md#model-providers)
also clears reservations on archived tickets. A released reservation no longer
counts against the provider or its named Agent; the board-wide In progress cap
still counts ticket statuses. Execution state, pins, pending cleanup, history,
plans and worktrees remain intact. Stale writes and startup recovery cannot restore
the released reservation. A later independently admitted phase can reserve again;
a queued continuation on an existing thread must reacquire capacity for its pinned
provider before dispatch.

**Stop all agents** durably stops ticket dispatch until explicitly resumed and
remains available while dispatch is stopped. `POST /api/board/settings/stop`
returns `settings`, `requested` (interrupt acknowledgments), `recovered`
(executions confirmed stopped or already inactive/missing), and `failed`
(unresolved executions, including acknowledged interrupts still running).
The dialog reports these separately. Board change notifications refresh outcomes.
Repeated Stop attempts reconcile unresolved executions without replaying input or
resetting Codex. Submissions cannot race the stop operation.

[Startup and stop reconciliation](agents.md#interactive-agents) persist settled
execution and invalidate approvals before ending execution tracking. This does
not release the phase reservation. See [execution recovery](agents.md#interactive-agents).
Stopped or missing
ticket executions become failed/recoverable even without a saved turn ID.
Plans, conversation history, branches and worktrees are retained. Interrupted
work is never automatically replayed or merged; unavailable runtimes retain
uncertain reservations and expose recovery failure for retry.

The ticket-list response derives optional `agentStatus: "queued" | "working"`
without storing it. Ready tickets without a workflow and workflows in `queued`
show a clock, including while dispatch is paused or capacity is exhausted.
Active workspace/thread setup and `dispatching` or `running` workflows show a spinner. A current
planner or implementer in `waiting` for input or permission requires attention.
Completed plans ready for review, failures, uncertain execution and unreadable
agent state also require attention. These cards have an orange background and
border, including on hover, and a solid orange dot labelled and titled “Action required”.
Attention takes precedence over the queued clock and working spinner.
Idle and merge-queued workflows without attention have no
status icon; Backlog and Done never show one. Git merge activity is excluded.
Ticket list and detail responses include an optional `assignee` with the
[Agent's name and avatar colour](#named-agents).
Notifications remain until the underlying condition resolves; opening or closing
a ticket does not dismiss them. Approving a plan clears its review notification
once implementation is queued. Resolved cards return to normal styling and show
the current queued/working indicator, or none when idle.
The board refreshes these fields on ticket or agent changes.
The noninteractive 16px indicators sit 12px from the bottom and right of the
ticket-open button. The attention dot is 8px, centered in that same slot. Status
icons have labels and tooltips “Agent queued” and “Agent working”. The working icon
remains static when reduced motion is requested.

Board dispatch settings apply across all projects and persist in SQLite.
Pause new tickets keeps Ready
tickets queued while in-progress tickets continue. The Board toolbar and Board
settings dialog share the pause and resume control state. Stop all agents requests
interruption of active ticket turns in parallel, reports any
failures, and holds ticket dispatch until explicitly resumed. Completed turns
and queued Git merges can still settle. Standalone chats can be started manually
after the stop request.

`maxInProgressTickets` is the board's own concurrency level and defaults to 3.
Every non-archived ticket whose status is In progress counts toward it, including
tickets awaiting plan approval, failed setups and merge retries: it is a durable
board-state count rather than an execution tracker, so [standalone
chats](agents.md#interactive-agents) never consume a slot. While the count reaches
the limit the scheduler leaves Ready tickets in Ready with their board position and
workflow record intact and admits the next one as a slot frees when work completes,
archives or is abandoned. The Board settings dialog exposes it as **In progress
tickets** on a slider offering 1–5 and 10. Changing the slider automatically
PATCHes `{maxInProgressTickets}` and wakes the scheduler. Lowering the limit interrupts
nothing: running work continues and new admissions resume once the count falls
below the limit.

The planner receives a short ticket instruction and uses native Codex Plan mode
for every turn. Forge saves completed plan items as numbered revisions. Followup
messages contain the owner's text, plus recommendation guidance when enabled.
The implementer receives the saved plan once, or the current ticket ID, title and
description when One shot starts implementation without a plan, with an
instruction to implement and commit on the worktree branch. No plan or approved
revision is fabricated for direct implementation.
The owner can add separate planning and implementation instructions in
the [Agents tab in Settings](foundation.md#forge-settings). Forge includes them in the respective
initial prompts when starting a ticket-agent conversation.
Planner and implementer histories are separate and Codex owns both. Forge records
turn identity and accepts a plan only from the current planning turn.

Forge checks the completed implementation turn and verifies the worktree is clean,
attached to the owned branch and has a new commit. It persists the candidate
before attempting the [squash merge](git-and-ci.md#manual-ticket-squash-merge). Git verifies the
candidate branch and the expected main SHA in a ref transaction that advances main
by one squashed commit and records its SHA on the workflow. If main has
diverged, Forge asks the implementer to rebase onto local main and retries with
the verified rebased commit. Up to three automatic rebase turns are allowed.
Forge recognizes candidates already reachable from main when resuming a merge.

### Quota recovery (Pending)

When a Forge-managed planning, implementation or rebase turn pinned to the assigned
agent's OpenAI provider fails with Codex's structured usage-limit error, the
workflow enters the durable `quota-wait` state instead of an ordinary failure.
Detection requires every signal: the agent view reports the usage-limit turn
failure mapped from Codex's `codexErrorInfo` `usageLimitExceeded`, the phase
thread is interrupted or failed, the failure's turn identity matches the tracked
turn so stale evidence from another turn never enters recovery, the ticket is a
non-archived In progress ticket, and the current phase's provider pin is OpenAI
kind. Standalone chats, Ollama failures, transient HTTP 429 rate-limit errors and
generic failures without that structured evidence stay outside quota recovery.
See [quota detection and recovery](agents.md#codex-quota-recovery).

A waiting ticket keeps its In progress board column, but the board card, ticket
details header and the active subtask row show **Pending** with the pause icon,
and the ticket Chat shows the quota notice while suppressing the generic
failed-turn toast. The notice identifies the exhausted windows from Codex's
`account/rateLimits/read` data by their reported durations of 300 and 10,080
minutes as the 5-hour limit and weekly limit, showing each window's reported
reset time in the viewer's local time with the exact timestamp beside it. When
Codex omits a window identity or reset time, the shared formatter says exactly
that. The quota summary is separate failure metadata, so it cannot overwrite
owner guidance.

The serialized scheduler runs the first quota read when the qualifying failure is
recorded, then checks every 15 minutes while at least one eligible ticket waits,
using one shared account read for the waits due in a cycle. Missing, failed or
inconclusive reads keep the ticket pending. Resume requires fresh data confirming
headroom below 100 percent for every saved window kind and no exhausted window;
a passed reset timestamp alone is insufficient. Confirmed headroom returns the
interrupted operation to normal scheduling exactly once per interruption, keeping
the worktree, saved plan, subtask position, reservation and conversation
history. Dispatch pause, Stop all, dependencies and preemption still control
when work starts.

When Forge can select a replacement server-side, the quota card offers
**Reassign to {name}**. The replacement is the first active agent other than the
current assignee in the same catalog order as the Agents tab, holding a
configured model on an active provider of kind `ollama`; temporary capacity and
worker health never change the label. With no qualified agent the card offers
**View ticket**, which opens that ticket's Chat. `POST
/api/tickets/:id/reassign-quota` accepts `{agentId, expectedThreadId?,
expectedTurnId?}`; the echoed interruption identity guards a stale action and a
mismatch returns a transition conflict. Reassignment queues the current phase
with the selected agent on a fresh thread in the same worktree, restricts that
phase's initial provider selection to Ollama providers, records an unnumbered
handoff history row when it retires an implementer, clears the quota
notification and preserves history and workspace progress. Duplicate clicks and
concurrent recovery are idempotent under workflow serialization. See
[quota reassignment](agents.md#codex-quota-recovery) and
[verification](development.md#quota-recovery-verification).

### Required merge check

The owner can select one required GitHub Actions workflow per project in Board
settings. Existing boards default to **None**. Discovery reads workflow files
declaring `push` from local `main`. A saved workflow that becomes unavailable
remains selected and can be cleared. Global dispatch controls continue to use
`/api/board/settings`.

| Method and path                          | Contract                                                                                                                                     |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/projects/:id/board/settings`   | Owner-only read of `requiredWorkflowPath`, eligible `workflows` with paths and names, and `unavailableReason`.                               |
| `PATCH /api/projects/:id/board/settings` | Owner-only, origin-checked update accepts `{requiredWorkflowPath}` with an eligible workflow path or `null`. The update wakes the scheduler. |

Scheduler merges and queued merge retries wait for a successful
[required pipeline](git-and-ci.md#required-github-actions-checks) on the exact
verified commit. A rebase produces a new candidate that needs its own check.
Ticket details show waiting, running, or blocked status, with a run ID in the
workflow API when allocated. A confirmed workflow failure can start a
[managed repair turn](agents.md#required-check-repair-turns). Forge allows up to
three automatic CI repairs per implementation attempt, independently of the
rebase budget. An unchanged repair commit, exhausted repairs, or an infrastructure
failure leaves the ticket blocked. The owner can send follow-up guidance or use
the merge retry action where eligible. A retry after infrastructure failure can
check the same verified commit. **Ticket actions → Merge branch into main** is
available as an [owner override](#recovering-ticket-work-from-ticket-actions).

### Pre-merge review

Review defaults off, including for existing tickets. In Details → Agent
Settings, **Enable review agent** reveals the **Reviewer** selector. Clearing
the checkbox hides the selector and preserves its saved choice. Backlog drafts
can omit the Reviewer. Moving an enabled ticket to Ready requires a selectable
named Reviewer. The checkbox and selector follow the ticket-stage settings
locks, and saved unavailable assignments remain visible when enabled. See
[ticket execution settings](#ticket-execution-settings) and
[Forge-wide Review agent instructions](foundation.md#forge-settings).

One shot, Planner + implementer, and Planner + subtasks all review the complete
committed branch after the final implementation candidate. Intermediate subtasks
advance without a Reviewer. The selected plan approval setting and the ticket's
tool permissions still govern planning and implementation. The scheduler runs
the [read-only Reviewer](agents.md#pre-merge-review-turns) after any needed rebase
and required CI. See the [Git merge gate](git-and-ci.md#pre-merge-review-gate).

A rejection starts a fresh thread for the configured Implementer on the same
worktree with the original scope, approved plan when present, and review
feedback identifying the blocking findings and scores below the merge
threshold. Completed subtasks stay complete. The Implementer must report
completion and produce a different clean commit, which goes through required
CI and review again. Forge queues up to three automatic review repairs per
workflow attempt, independently of CI repair and rebase budgets. An unchanged
repair or fourth rejection leaves the ticket In progress. Send follow-up
guidance in Chat to continue. For malformed responses or failed Reviewer turns,
use **Retry merge** to start a fresh review once the candidate is eligible. The
retry follows the scheduler's CI and review gates. To bypass review, use
**Ticket actions → Merge branch into main** and confirm the owner override.

Details shows the latest valid result in **Review** above the plan, including
on tickets without a plan. It shows **Approved** or **Changes requested**, the
reviewed candidate commit, and each summary beneath its **Correctness**,
**Maintainability**, **Performance**, or **Security** heading and score out of 100.
Current-format reviews show each finding's area, severity and blocking or
advisory status, and flag scores below 80. Historical reviews keep their recorded
verdict. Forge marks a result **Superseded** when it detects that the result
no longer applies to the pending candidate, base, or merge gate. The result survives
reloads and later failed review attempts. The saved verdict remains visible
after merge and worktree cleanup. See [review persistence](architecture.md#persistent-resources).

### Merge persistence and cleanup

Board moves and workflow changes are transactional. Dispatch intent is durable and
ambiguous turns are reconciled against Codex history without replaying input.
If Forge can prove a dispatch was never sent or Codex rejected the turn start,
the workflow records a retryable failure and its cause. The saved plan, branch
and chat remain available for owner follow-up. Without that proof, a missing turn
ID and the previous completed turn leave the attempt uncertain. A newly observed
active turn keeps its execution lock. See [task worktree recovery](workspaces.md#task-worktree-recovery).
Setup failures can be retried explicitly. Failed agent turns accept owner feedback
when the conversation is idle. Failed Git merges can be retried against the same
verified candidate. After recording Done, Forge removes the clean
[ticket worktree and its merged local branch](workspaces.md#merged-ticket-cleanup).
Done tickets with a recorded candidate are eligible for cleanup on startup,
including archived tickets. Cleanup preserves uncommitted changes and branches
whose tip changed, and pending cleanup is retried on startup. Chat history remains
readable through Codex.

The global Board settings option **Automatically sync main after ticket merges**
defaults off. When enabled, recording a ticket merge as Done queues an in-memory
[upstream sync](git-and-ci.md#sync-with-upstream) for its project, publishing the
merge commit recorded on local `main`. The automatic merge, the manual **Merge into
main** action and a restart that reconciles a recorded merge intent all queue it.
Sync failures do not undo Done or prevent cleanup; the Code page's **Sync main**
action is the retry path. Pending work is not persisted, so a restart can leave a
landed commit waiting for manual sync.

Browser contracts are exported from `@forge/contracts/tickets`:

| Route                                                               | Contract                                                                                                                                                                            |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST /api/tickets`                                             | Ordered active tickets with attention flags and optional derived `agentStatus` / create scope with optional `dependencyIds`, and required project ownership.                        |
| `GET /api/tickets/archived`                                         | Bounded archived page for a project: required `projectId`, optional `after` numeric cursor, `{items, nextCursor, parentEpics}`, at most 100 items.                                  |
| `GET /api/epics/archived`                                           | Bounded archived epic page for a project with the same cursor query and `{items, nextCursor}` shape.                                                                                |
| `GET/PATCH /api/tickets/:id`                                        | Read by ticket ID / edit scope, `dependencyIds` and references in Backlog.                                                                                                          |
| `POST /api/tickets/:id/archive`                                     | Archive an eligible ticket and return it with `archivedAt`. Safe to retry.                                                                                                          |
| `PATCH /api/tickets/:id/parent`                                     | Add, change or remove a ticket's parent epic at any stage, including archived tickets; requires `{ epicId: string \| null }`. Membership only.                                      |
| `POST /api/tickets/:id/move`                                        | Reorder, start Backlog, return Ready/In progress to Backlog, or abandon In progress to Ready, with optional beforeId.                                                               |
| `POST /api/tickets/:id/clear-plan`                                  | Clear plan and approval on a settled Backlog ticket; returns workflow. Idempotent.                                                                                                  |
| `GET /api/tickets/:id/model-options?phase=planning\|implementation` | Optional phase selects that phase's thread, routing snapshot or configured provider. Omission uses the current phase. Independent of repository readiness.                          |
| `GET /api/tickets/:id/workflow`                                     | Current plan revision, phase, execution state and Forge conversation/workspace IDs.                                                                                                 |
| `GET /api/tickets/:id/chat-threads`                                 | Owner-only ticket conversation index: Forge thread ID, phase, creation time when known, and optional subtask and handoff-predecessor metadata.                                      |
| `GET /api/tickets/:id/diff`                                         | Owner-only, no-store ticket change set and local checkout comparison; see [ticket diff review](workspaces.md#ticket-diff-review).                                                   |
| `POST /api/tickets/:id/approve`                                     | Approve the current idle plan with `{revision}`.                                                                                                                                    |
| `POST /api/tickets/:id/messages`                                    | Queue feedback, or steer implementation/rebase with `{text,expectedTurnId}`; Chat adds optional `expectedThreadId`, and a mismatch with the routed thread returns 409.              |
| `POST /api/tickets/:id/merge`                                       | Queue a legacy review candidate or retry a failed merge.                                                                                                                            |
| `POST /api/tickets/:id/reconcile`                                   | Reconcile uncertain execution, retry failed setup, or retry pending abandonment cleanup.                                                                                            |
| `POST /api/tickets/:id/reassign-quota`                              | Reassign one quota wait with `{agentId, expectedThreadId?, expectedTurnId?}`; requires an eligible Ollama-capable replacement and a matching interruption identity, otherwise 409.  |
| `GET/PATCH /api/board/settings`                                     | Read dispatch state and `maxInProgressTickets`, or set dispatch to `running` or `paused` or replace `maxInProgressTickets` with a positive integer. The update wakes the scheduler. |
| `POST /api/board/settings/stop`                                     | Stop ticket dispatch and return interruption request and failure counts.                                                                                                            |

### Ticket chat

The owner-only `GET /api/tickets/:id/chat-threads?preview=true` index includes
known execution status, model and provider metadata, and up to three recent
conversation excerpts per thread.

Ticket conversations reuse the private agent read, resume, interrupt, reply and
SSE APIs. Idle and failed ticket messages dispatch through the scheduler. Mutations require owner access and exact-origin
checks. Transition conflicts return 409. Board and ticket details refresh while
execution continues. Project boards and Backlog select a ticket with `?ticket=:id`. Details,
workflow, model options and cost load by ticket ID even outside active board
membership. Removed repository ticket APIs return not-found. The ticket modal has keyboard-accessible Details, Chat, History and Cost
tabs. While the ticket loads, the modal shows its key, section tabs, close button and
disabled actions menu. Placeholders mark the epic, title and selected section.
While the ticket chat loads, a **Loading history…** pill appears at the top and a
composer placeholder sits below the transcript. Messages appear as their data becomes
available. See [chat recovery](agents.md#interactive-agents).
The header's **Ticket actions** menu offers available checkpoint, merge, return and archive actions in that order. Unavailable actions are omitted and the ellipsis is disabled when none are available. Recovery results remain on the ticket. Details shows the complete latest saved plan below Description, including
after approval. The tabs share a row with the live execution label on the right.
The header epic link shows its icon and key, with the full title in its tooltip
and membership picker. The larger ticket title aligns with the Details tab content.
Agent Settings places the Project picker below the model
controls. While a plan awaits approval, Details offers Approve plan and
Request changes, which opens Chat. Chat opens by default once execution starts.
One scroll container shows the planner conversation and native Markdown plan
revisions chronologically. Both views render all saved sections and ordered subtask
fields, falling back to original Markdown for legacy plans. Assistant replies and
native plans in Chat support [Markdown tables](agents.md#interactive-agents)
in live updates and reopened history. Approve plan applies to
the latest completed plan only while planning is idle and no feedback is pending;
submitting feedback disables approval immediately and keeps the prior plan readable
through queued, running, and failed revisions. The saved
workflow revision remains the approval authority. Tickets with
[Auto-approve plan](#ticket-execution-settings) enabled skip this step: a valid new
proposal is approved when the scheduler processes the completed turn, and the plan
approval divider appears without owner input.
Chat places Approve plan beneath the plan, aligned to the right edge of its
message content, for both conversation plans and saved-plan fallback rendering.

Successful approval inserts a persistent **Plan approved · Implementation** divider,
with queued/setup status until the implementer starts. Chat opens at the ticket's
thread list: plain, non-clickable headings appear for Planner, Implementer and
Reviewer in workflow order, omitting empty phases. Full-width cards show attempt
status with a labeled icon, creation time, model and provider when known, and up
to three recent prompt or assistant excerpts in chronological order. Cards are native buttons sorted
oldest first by creation time, with the persisted workflow order for legacy
references lacking timestamps and the Forge thread ID as the final tie-breaker.
Implementation subtask threads form their own groups ordered by plan revision and
subtask number, placed at the group's first attempt among the direct Implementer
rows; ticket-level handoffs render directly under Implementer and subtask handoffs
nest one level deeper inside their group. Confirmed successors are labeled
**Handoff**. Every known attempt is selectable, including replaced Planners,
earlier Implementers and settled Reviewers; legacy records without grouping
metadata stay discoverable, and a missing transcript keeps its row visible with
**Back to threads** to return. Opening a row mounts exactly one transcript keyed
by its Forge thread ID, and returning to the list restores focus to the
originating row. Reading position, follow state and history recovery stay within
the selected transcript, the ticket-level draft survives row and tab changes, and
the index refreshes on workflow and chat invalidation while the list is visible. Only the
selected current thread receives [live updates](agents.md#following-chat-activity);
historical and completed conversations render without mutation controls.
Codex owns separate threads in the same worktree. The fresh implementer receives
the saved plan. Direct implementation can start without planner history or a
plan approval divider.
Historical requests are inactive. Only the current agent exposes reply and
interruption controls. Completed tickets and preview fixtures are read-only.
During an active turn, the composer button interrupts when the draft is empty or
contains only whitespace. A draft with text shows Send and can steer eligible turns.
The Chat composer shows a context ring for the current conversation when Codex
reports a sample, with the latest used token count, percentage and model context
limit. The last reported sample is retained across restarts.
The timeline preserves the reading position across tabs and execution phases and
uses the shared [chat following control](agents.md#following-chat-activity) to
follow new activity or indicate unseen messages while paused.
One composer uses a ticket-level draft key, retaining unsent
text across approval and modal reopening within the board's browser memory.

Messages during running implementation and rebase turns steer the known active
turn immediately through `turn/steer` with `expectedTurnId`; they retain the same
execution tracking and turn identity. The text item is the trimmed owner message.
A follow-up on a settled implementation or rebase thread sends only the trimmed
owner text on the same thread, including after scheduler restart. Forge requests
a missing or invalid report separately after settlement. Steering is serialized with ticket completion
and merge transitions. Stale turns, completed tickets and merge-queued submissions
are rejected. Ticket messages from Chat also carry the selected thread's
`expectedThreadId`; a mismatch with the routed thread returns 409 instead of
steering a successor. Failed or ambiguous steering is never replayed automatically;
the browser retains its draft and refreshes status. Planning messages remain limited
to idle/failed turns. Queued, dispatching and uncertain execution disable sending.
Structured input and permission requests retain their dedicated
reply controls. See the [agent protocol contract](agents.md#interactive-agents).

### Epics and grouped backlog

Owner-authorized `GET /api/tickets` accepts optional `includeArchived=true|false`,
defaulting to false. Malformed or repeated values return the existing 400
invalid-request response. Inclusion preserves the response shape and ordering
by position then ticket number. Done tickets include `completedAt` when Forge has
a recorded completion, using the Done transition in [ticket history](#ticket-history)
or the legacy workflow completion record. Archived tickets receive no workflow indicator
enrichment. Retained archives may take the collection beyond the 1,000 active-ticket
capacity. Routine board refreshes load only the active collection; archives load
through the bounded pages below when the project Backlog displays Show archived.
Epic-detail child lists retain
only non-archived children for active epics; archived-epic details retain every
current child.

Epics belong to a single project and have globally increasing `EPIC-n` keys, a trimmed 1–120 character title,
a plain-text description up to 4000 characters (default empty) and creation time.
They remain editable after completion. They never enter Kanban or scheduling.
No deletion, unarchive, nesting or custom epic ordering is supported. Archived
epics carry an `archivedAt` timestamp and remain readable by ID.

Owner-only `GET/POST /api/epics` list or create epics; `GET/PATCH /api/epics/:id`
read or edit an epic; owner-only `POST /api/epics/:id/archive` archives the epic
and its current children. Mutations require the configured origin. The epic list
accepts optional `includeArchived=true|false`, defaulting to false, with the same
400 invalid-request validation as the ticket list. Create and edit
accept `{title, description?}` and creation also requires `projectId`. Lists return `counts` by ticket status, `total`,
`done` and derived `complete`, computed in SQLite with one grouped count query and
zero ticket hydration or workflow enrichment; empty groups are zero-filled. Detail
responses add non-archived `children` in
ticket order, including Done children, read and enriched for only the selected
epic's children. Empty epics are incomplete; an epic is
complete only when all its non-archived children are Done. Archived children
never contribute. The selected epic and legacy archived deep links both use the
keyed `GET /api/epics/:id` read rather than the full list.

The owner-only `GET /api/tickets/archived` and `GET /api/epics/archived` routes
serve the bounded archive pages behind Show archived. Both require `projectId`
and accept an optional `after` query holding the last returned numeric key; both
return `{ items, nextCursor }` with at most 100 records and a nullable cursor
that is null on the final page. Malformed or repeated query values use the same
400 invalid-request handling. The ticket page also returns `parentEpics`
summarizing any archived parents its items reference, so archived children group
correctly even when their parent epic sits on a later page. Reads are indexed
keyset scans with a single lookahead row, backed by idempotent partial indexes
for the active list ordering, active children per epic and status, and the
per-project archived `(projectId, number)` cursor. The project Backlog starts
both streams from the first page when Show archived is enabled. After a
successful ticket or epic archive, both streams replay from the first page
through their own committed page depth, requesting at least one page and stopping
at the end of the stream. Each stream replaces its rows and continuation only
after its full replay succeeds. The ticket stream also replaces its parent epic
summaries. A failed replay retains the previous snapshot and shows a stream
error. The next archive action or an available footer retry starts that stream
again from the first page. Load more uses the committed continuation for each
stream with more pages, merges by ID, and preserves Backlog sorting.

A mutation refresh supersedes any pending archive load. Hiding Show archived,
leaving Backlog, or switching projects discards pending results and resets both
streams. No archive collection requests start while the filter is hidden.
Adding or moving an unfinished draft can change completion.

`POST /api/epics/:id/archive` archives the epic and every current unarchived child
ticket in one SQLite transaction, stamping the same `archivedAt` on each. It is
idempotent: repeats preserve the original timestamps, and empty epics can be
archived. Existing child archive timestamps, parent links, status, board
positions, history and workflow records are preserved. A read-only preflight runs
inside the ticket workflow serialization boundary and returns the 409
`ticket-conflict` response when any current unarchived child has unsettled work
(running, dispatching, uncertain, merge-queued or resetting) or an unresolved
manual merge or cleanup; the conflict leaves the epic and every child unarchived
and the owner can retry. Archive, ticket creation and parent changes share that
serialization boundary, so a concurrent assignment or creation cannot leave an
unarchived ticket attached to an archived epic.

Owner-only `PATCH /api/tickets/:id/parent` changes only a ticket's membership,
requiring `{ epicId: string | null }`. It works at every ticket stage, including
Done and archived tickets, whose parent can change while they remain archived. An
ID must name an active epic in the ticket's project; `null` detaches the ticket.
The route preserves status, completion time, board position, history and archive
state and serializes with the other membership writes. Direct attempts to assign
an archived, missing or other-project epic return the existing 400
invalid-request response. Scope-edit eligibility is unchanged.

Ticket create/edit accepts optional nullable `epicId`. Omission during editing
preserves membership, `null` removes it, and an existing epic ID assigns or moves
it. Unknown, archived or other-project epic IDs are rejected. Only non-archived
Backlog tickets can change scope or membership. Both persist atomically inside the
workflow serialization boundary shared with Ready transitions. Membership never
changes ticket positions.

Backlog hides archived epic groups unless Show archived is enabled, and archived
epic groups offer no Create ticket action; the inclusive epic list still backs
Backlog grouping and deep links, so archived epic links still open directly.
Backlog shows No epic first, then every visible epic in increasing numeric order,
including empty and completed epics. Each section has its own table and preserves
the selected Backlog filters and the sorting contract above, including archived children
when enabled. Collapsed sections remain collapsed across filter changes.
Completion counts still use only non-archived children. Headers show the epic icon, key,
title and a compact completion bar with the done and total counts. At widths of
600px and below, a 20px circular ring replaces the bar and visible counts;
empty epics show an empty ring. Each epic exposes one accessible progressbar
with completion values and the full “X / Y done” label at every width. Long
header titles truncate while disclosure and progress remain visible, and header
actions can wrap. Epic-detail child tables share the single-line row layout and
responsive progress. The title opens the epic and the adjacent
chevron collapses or expands its table. Disclosures have `aria-expanded`
and `aria-controls`; collapsed IDs use browser storage key
`forge.epics.collapsed.v1`, tolerating malformed or unavailable storage. Backlog
groups the supplied tickets into one bucket per section in a single pass and reads
those buckets in section order, so a collapsed epic renders no rows. Its table stays
mounted and hidden as the stable `aria-controls` target while its sort and row
construction are skipped; only expanded sections build ticket rows under the sorting
contract above. Live updates and mutations refresh tickets and epic summaries
together, preserving collapse state and unsaved dialog edits. Backlog list errors
clear after a successful refresh. Errors remain retryable in open dialogs.

Create epic opens an editable dialog; when creation starts from a home toolbar it
includes the required Project selector after Description, and epic creation from
a project Backlog uses that project without the selector. Existing epics open in a centered dialog
with inline title and description editing and a Child tickets table with
progress and links to all non-archived children, including Done, using the same
sorting contract as Backlog regardless of its filters. The Epic actions menu
offers Archive epic for active epics. A nested dialog confirms archiving the epic
and its current children in one operation and supports cancellation and retry.
Archived epics show the Archived status pill, disable title and description
editing and child creation, and retain every current child in the table. The status
shows Done when complete, In progress when any child is In progress or Done
and work remains, Ready for development when any remaining child is Ready
and work has yet to start, and Backlog otherwise. The URL
`/projects/:projectId/backlog?epic=EPIC-n` restores it on reload and Back/Forward. Ticket
creation offers an optional Epic selector. In ticket details, the header shows a
linked breadcrumb for an assigned epic. Ticket details can add, change or remove
the parent at any stage through the parent-only route, including on archived
tickets. Every parent selector excludes archived and other-project epics, even
when Show archived is on, and the creation editor clears a stale epic
preselection when the epic becomes unavailable. Create ticket in an epic header or its details
preselects that epic. Create ticket in No epic starts without an epic selected.
Creation and details use the [shared dropdown interaction contract](foundation.md#shared-selection-dropdowns).
Epic options show the existing decorative epic icon and key/title, and creation's
selected epic retains its icon. No epic is text-only. Missing selected epic data
falls back to its key. Details retains the linked breadcrumb, Add/Change trigger
and Remove epic action; each membership selection saves immediately. Typeahead
matches both keys and titles without adding a visible search field.
See [persistence](architecture.md#persistence-and-recovery)
and [database backup guidance](development.md#development-databases).

### Ticket dependencies

Ticket create and scope edit accept an optional `dependencyIds`: an array of
unique `TASK-*` keys naming the prerequisites that must be Done before the
ticket can start. Forge ticket keys are globally unique, so dependencies may
span projects. Omitting `dependencyIds` on create saves no dependencies.
Omitting it on `PATCH /api/tickets/:id` preserves the saved list; sending
`[]` clears it. A missing saved list behaves as an empty list. The contract
schema rejects duplicate keys; unknown keys, self-dependencies and cycles are
rejected with the existing 400 invalid-request response, and a rejected write
leaves saved scope and dependencies unchanged. Validation runs inside the same
serialized mutation path as scope edits and Ready transitions, so concurrent
edits cannot introduce a cycle.

Dependencies follow the existing scope-edit rules: they are editable at
creation and on unarchived, non-resetting Backlog tickets. Ready tickets show
their saved dependencies read-only and use the existing return-to-Backlog
workflow to change them. Declaring dependencies never reorders the board or
changes either ticket's position.

Persisted `status === "done"` is the sole completion condition; an archived
Done ticket satisfies a dependency. Newly selecting an archived unfinished
ticket is rejected. A reference saved while a prerequisite was unfinished and
later archived before Done is retained and keeps the dependent blocked until
the owner removes it or the prerequisite reaches Done. A saved reference that
can no longer be resolved blocks admission and remains visible by ID.

The dependency gate runs before the capacity check in the serialized scheduler
path: a Ready ticket with any prerequisite unfinished or unresolved is skipped
before it claims capacity, changes to In progress, or starts either planning
or implementation. The scheduler skips the blocked candidate and continues
scanning the board, so board position, the In progress limit and Agent and
provider capacity all remain subordinate to dependency eligibility. Moving or
reordering a blocked Ready ticket stays allowed and its position is retained.
When the last prerequisite reaches Done, the dependent is eligible on the next
normal scheduler pass, subject to existing dispatch and capacity limits.

The creation form and editable ticket details use a Dependencies multi-select
dropdown with an internal filter for ticket ID or title. Candidates are
unarchived, unfinished tickets in the same project, excluding the current
ticket. Candidate rows show the key, title and status, with at most 50 matches
listed at a time. The dropdown trigger shows selected ticket keys, and
previously saved dependencies outside the candidate pool remain visible and
removable. Each change in ticket details saves immediately through the scope
write. The creation form includes the selection when the ticket is created.
Read-only details list saved dependencies, and a Ready ticket with unfinished
or missing prerequisites adds a “Waiting for prerequisites” line naming them.
Unresolved saved references appear by ID.

### Docker containers

The [Settings](foundation.md#navigation) Docker containers tab follows Disk usage
and lists every running container in Forge's internal daemon, including unattributed
workloads. It shows name, short ID, image, state, ports, CPU, memory usage/limit,
network and block I/O, and process count. While open and visible, it polls 20
seconds after each completed request when idle and five seconds during an active
Docker operation. Starting a cleanup prompts an immediate read. Requests do not
overlap, and manual refresh is also available. Leaving the tab cancels requests and
polling. Unavailable Docker, missing or stale statistics and no running
containers are distinct states.

Owner-only routes (mutations also require the configured origin):

| Route                                           | Contract                                                                                  |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `GET /api/board/docker`                         | Availability, running summaries, latest statistics and latest cleanup operation.          |
| `POST /api/board/docker/containers/:id/cleanup` | Full 64-character Docker ID; returns operation with ID immediately (202).                 |
| `POST /api/board/docker/cleanup`                | Kill all and clean Docker; returns operation immediately (202).                           |
| `GET /api/board/docker/operations/:id`          | Progress, completion/partial failures, retained shared resources and remaining resources. |

One application-level reservation serializes Docker cleanup, the confirmed manual
[Docker storage reset](foundation.md#disk-usage) and ticket-completion resets, so
only one runs at a time. Overlapping manual requests return `docker-busy`,
`docker-reset-in-progress` or `docker-reset-pipeline-busy` (409) naming the
blocker; a blocked manual request performs no deletion, while ticket-completion
resets keep their durable retry. The confirmed manual reset additionally waits
for pipeline idleness; running nested containers are eligible for its removal.
Operations run independently of browser connections. The latest 100 operations
and up to 100 target snapshots for retry are held in memory; application restart
forgets them and rereads the daemon. Inspection output, environment variables,
credentials and bind paths are never returned. Errors name failed steps without
returning raw CLI output. Statistics may be stale; the last successful sample
time is displayed. Docker failures do not disable the existing Board controls.

Individual cleanup snapshots the container's image, Docker volumes and custom
networks before force-removing it (including anonymous volumes). It removes
named volumes, custom networks and all image tags only when remaining containers,
including stopped containers, do not reference them. Shared resources are
reported and retained; Docker also refuses in-use volume/network/image removal.
Already-removed resources succeed. Failed steps remain explicit and can be
retried; snapshots allow retries after the container has gone within this
application lifetime. Bind-mounted source directories and Forge data are never
deleted. Sibling resources and unattributable caches require global cleanup.

Kill all force-removes running and stopped containers, then runs
[`docker system prune -a --volumes --force`](https://docs.docker.com/reference/cli/docker/system/prune/)
and [`docker volume prune -a --force`](https://docs.docker.com/reference/cli/docker/volume/prune/).
This includes unused images, custom networks, build cache and named volumes.
It remains available with no running containers. The daemon stays running for
subsequent workloads. Cleanup rechecks and reports remaining containers, images,
volumes, networks and build cache. Agents can create workloads concurrently, so
completion does not promise an empty daemon. Docker workload data is disposable.
Both cleanup modes leave agent executions and dispatch settings unchanged;
Stop all agents remains a separate control.
Every committed transition into Done also starts a full reset of the shared
nested daemon. The supervisor checks the deletion roots and stops dockerd. After
shutdown it verifies that the deletion roots have no symlinks or mounts at or
below them, then removes the daemon's data root,
runtime state, pidfile and socket, and acknowledges only once the replacement
daemon's socket answers. The request is recorded in the same SQLite transaction
as the Done move, so a rolled-back transition enqueues nothing; pending requests
survive a Forge restart and drain in insertion order, one serialized cycle at a
time, replaying against the fresh daemon after startup. Workloads belonging to
other tickets are interrupted globally; agents recreate their Docker resources
after the daemon returns. A failed reset keeps the committed Done status and
merge result intact, retains the pending request and retries after a short
bounded delay. The reset only ever removes the fixed nested runtime targets;
`/data` (including workspace bind-mount contents and credentials) and host Docker
resources are never touched.

A confirmed **Reset Docker storage** under [Disk usage](foundation.md#disk-usage)
runs the same guarded stop, wipe, restart and readiness sequence on owner
confirmation, reports its measured reclaimed bytes through the same operation
API, and shares the reservation above.

See [deployment and storage](development.md#docker-workloads), the
[trust boundary](architecture.md) and [deferred execution attribution](agents.md).
This release adds no labels, ownership inference, attribution UI or automatic
ticket cleanup.

### Ticket execution settings

Each new phase pin captures the provider's current [automatic compaction threshold](foundation.md#model-providers), if set. Retries, linked implementation, retirement, and recovery retain the pinned value or its absence.

Tickets use the exported `TicketExecutionSettings` type and
`ticketExecutionSettingsSchema`, extending agent settings with optional `workflowPreset`
and boolean `skipPlanning`, `acceptRecommendations` and `autoApprovePlan`. The
explicit preset wins;
legacy `skipPlanning: true` resolves to `one-shot`; otherwise the resolved default
is `planner-subtasks`, including for existing tickets whose settings stay
implicit. `workflowPreset` remains optional in the API and storage.
Tickets accept optional `executionSettings: {plannerAgentId?, implementerAgentId?, permissions?, workflowPreset?, skipPlanning?, acceptRecommendations?, autoApprovePlan?, reviewEnabled?, reviewerAgentId?}`
on creation and return the saved selection on reads. New tickets save **Full
access** when permissions are omitted. An explicit choice takes precedence, and
existing tickets retain their saved settings. See [Codex permission modes](agents.md#codex-harness-and-lifecycle).
The optional review contract lives in `packages/contracts/src/tickets/review.ts`: `ticketReviewResponseSchema`
requires `outcome` as `approve` or `request-changes` plus `reviewAreas` with `correctness`, `maintainability`,
`performance` and `security`, where each area is an integer `score` from 0 through 100 and a nonblank summary of
at most 2,000 characters. `ticketReviewSchema` adds the bound `baseSha` and `candidateSha`, the `reviewedAt`
timestamp and the optional `superseded` marker, and the workflow projection carries it as `workflow.review`.
Owner-authorized `PATCH /api/tickets/:id/settings` replaces those settings independently of scope,
with exact-origin checks. The Planner and Implementer selectors save immediately
and can both select the same [Agent](#named-agents). In Details, Fields groups
Priority, Dependencies and Project directly above Agent Settings. When both
agent selectors fit side by side, Planner is on the left and Implementer is on the right.
Retired agents and agents with
unavailable providers remain visible where already assigned. The repository
multiselect saves its ordered selection independently. Workflow, Agent input and
Auto-approve plan save immediately in Backlog. Settings lock in Ready until the ticket
returns to Backlog
and cleanup finishes, except the Implementer, which the owner may change while a
ticket is In progress and no agent turn is running. Such a change retires the
current implementer thread, clears the implementation pin and reservation, and
re-queues the job so the new Agent resumes the same worktree on a fresh thread;
the replaced Agents stay in `previousImplementerIds`. One shot starts
implementation using a saved plan or the current ticket scope. All presets reuse
saved plans. Accept recommendations
applies to each dispatched turn, including feedback and rebase.

The **Auto-approve plan** checkbox appears beside Workflow in Agent Settings for
planning workflows only; One shot hides it and ignores the saved value, and
switching back to a planning workflow restores the saved preference. When enabled,
a newly completed, valid proposal is approved as soon as the scheduler processes
the completed turn, even with Ticket Details closed: the revision is saved with the
matching approval in one transition, the History timeline records Plan accepted
without an awaiting-approval milestone, and implementation
is queued through the existing scheduler so provider capacity and dispatch rules
still decide when the implementer starts. Planner + implementer receives the full
saved plan; Planner + subtasks starts with the first ordered subtask. Invalid,
missing or preset-incompatible proposals follow the existing manual failure path.
With the setting omitted or false, the manual review flow is unchanged, and ticket-wide
tool permissions still apply.

Drafts may omit assignees. Moving to Ready requires an Implementer assignment
and, when planning is needed, a Planner assignment. Dispatch checks current
model and provider availability for the assigned Agent.
Before external setup, each phase persists its own pin with the assignee ID,
provider identity, inference configuration, model and resolved thinking level.
Feedback and rebase reuse the corresponding pin after agent edits, provider edits,
or retirement. Public workflow summaries expose only provider identity and lock metadata.
See [migration and recovery](development.md#named-provider-upgrades) and
[Codex execution](agents.md#codex-harness-and-lifecycle).

### Named agents

Model provider health shows every active provider, including unused providers. The
visible tab refreshes health every 15 seconds and shows Healthy, Unhealthy, or Usage
limits reached. Named Ollama workers on the configured relay use fresh readiness
from each worker's local Ollama probe independently of inference capacity. Direct
Ollama endpoints use the model list check.
The scheduler uses the same checks and tries the next model in priority order
when a worker cannot accept a new reservation.
See the [health API](foundation.md#model-providers) and [relay upgrade](development.md#ollama-relay).

The Settings Agents tab at `/settings?view=agents` lists reusable configurations.
Each Agent has a stable UUID, name, `maxConcurrentTickets` and a nonempty, ordered `models` list. Each
entry selects a [provider](foundation.md#model-providers), model and optional
thinking level. Each Agent card shows its ordered model priority list. Create
agent and Edit open dialogs with controls for the name, avatar colour and symbol,
**Max concurrent tickets**, and ordered models. The Edit dialog offers an
Archive control with confirmation.
The symbol follows the agent onto tickets; existing agents default to Robot. Save applies
the limit and model changes together. Drag handles and their arrow keys reorder
the fallback list. The limit is a positive integer or unlimited and defaults to 1 for new
and existing Agents. The slider offers 1–5, 10 and unlimited; existing custom limits remain selectable.
Unlimited removes the Agent limit while provider limits still apply. The
board-wide In progress cap in [Agentic ticket board](#agentic-ticket-board) applies
on top of every Agent limit.
Planner and Implementer assignments share it across all
providers. Lowering it preserves current reservations and holds new work until
the count falls below the limit.
Choose an OpenAI model and supported thinking
level from the provider catalog, or leave thinking at the model default. Enter an
Ollama tag as text. Saving an Ollama Agent makes no network request to the provider.

Owner-only `GET/POST /api/task-agents` lists all records and creates a record
with status 201. The list returns every record, retired ones included, ordered by
saved display name using English collation with base sensitivity; agents whose
names compare equal are ordered by UUID ascending. Each agent keeps its saved
model fallback order, matching the [Model providers](foundation.md#model-providers)
name ordering contract.
`PATCH /api/task-agents/:id` replaces the name and model list
and preserves the saved limit when the request omits it.
`DELETE /api/task-agents/:id` retires a record with status 204. Mutations use the
existing exact-origin checks. Names are trimmed, 1–120 characters and unique among
active Agents ignoring case. Model identifiers are trimmed and 1–256 characters.
New Agents receive a random robot avatar colour from twelve presets. Edit an
Agent to choose another preset. A PATCH that omits `avatarColour` keeps the saved
colour. Agents saved before this field was added receive a stable preset based on
their ID. Board cards and backlog rows show
the avatar beside the activity indicator. The avatar follows the active phase
when planning and implementation have different assignees.
An invalid configuration returns 400, an unknown record returns 404, and an active
name collision or modification of a retired record returns 409. Retirement retains
the name on existing assignments and hides the Agent from the Agents tab and
new selections. Retiring a provider leaves its Agents visible for editing.
The [ticket history](#ticket-history) shows each saved display name in place of
the recorded assignment UUID, including after a rename or retirement.

### Ticket cost

The account-wide [weekly budget capacity methodology](agents.md#weekly-budget-capacity)
uses first-time Done timestamps recorded atomically with workflow updates. Archived
completions count; legacy completion timestamps are left unknown. Capacity appears
in Costs and does not constrain scheduling.

The [Costs page](agents.md#cost-and-usage) attributes each turn to the
ticket and phase at dispatch, including rebase turns on an implementation thread
and historical review turns. The ticket's Cost tab shows its recorded input with
the cached percentage, output and total tokens, and three metrics: estimated API cost
in USD, estimated weekly limit spent, and estimated effective USD cost. Token counts
include OpenAI and Ollama. The ticket and Costs views share the provider
cards for input, cached percentage, output and estimated cost. The phase table
shows aggregate tokens and turns. Its Estimated API cost column shows the OpenAI
cost or Ollama's OpenAI-equivalent estimate based on recorded usage. If recorded
turns include both providers in a phase, the cell labels both estimates. Weekly
limit spent and effective plan cost are based on OpenAI account quota. Planning,
implementation, review and rebase use the same summary contract as the ticket and
board totals. Standalone chats remain outside ticket totals.
Owner-only, project-independent `GET /api/tickets/:id/cost` returns only that
ticket’s summary, phase summaries and tracking start date. It accepts the same
rolling `range` query as the [Costs page](agents.md#cost-and-usage) and defaults
to `-7d`. The Cost tab uses the range from the page URL. Archived tickets, tickets
without repositories, and zero-usage tickets remain queryable. Invalid IDs return
400 and missing tickets return 404.

Costs links to `/costs?ticket=:ticketId`, opening over Costs. Backlog
links use `/projects/:projectId/backlog?ticket=:ticketId`. The details surface loads the
ticket by ID independently of the active board, including archived tickets.
Closing returns to the original page URL; reload and Back/Forward restore selection.
Missing tickets show errors. Archived panels retain
Details, Chat, History and Cost, with editing and execution controls read-only. Ticket actions remain visible but disabled.

- **Estimated API cost** prices uncached input, cached input and output using the
  dispatch snapshot's USD model rates. Unknown pricing or usage stays unavailable.
- **Weekly limit spent** attributes account-wide quota increases using API-cost
  increments as weights, including chats. Values retain full precision; display
  uses three significant figures. Bucket identity accompanies the summary.
- **Effective cost** multiplies weekly percentage / 100 by the saved monthly plan
  price converted to USD, divided by 4.33. This is a quota attribution estimate.

Known values sum before formatting; completeness indicators identify partial
amounts. Local equivalents use each turn's historical exchange rate and group
mixed currencies separately, with USD detail. Long-context, service-tier,
cache-write and tool fees remain outside the base API token estimate.

See [quota attribution](agents.md#quota-cost-attribution),
[billing settings and FX caching](development.md#cost-settings), and
[persistence boundaries](architecture.md#persistence-and-recovery).

### Ticket History

The read-only History tab uses the existing labelled panels, arrow/Home/End
navigation and remembered selection, between Chat and Cost. The timeline is a
chronological audit log grouped into top-level phase visits named after the board
status: Backlog, Ready for development, In progress and Done. Each phase header
is a keyboard-operable disclosure control showing the outcome of its latest
child; children form a nested, indented ordered list. While the ticket is Done,
subsequent activity, including Cleanup and Worktree cleaned up, appears inside
that Done phase even when the workspace was associated with an earlier visit.
In other statuses, a late event for an earlier visit renders as a continuation
group for that phase at the end of the log. Settled phases (completed or
stopped) start collapsed while working, failed, queued and action-required phases start
expanded; a phase that newly becomes working or failed opens automatically, and
reader expansion choices survive live updates and pagination. Cancellation
reads as Stopped, and subtask rows carry their assigned subtask number.
Completed steps stay green with a check, active work is blue with a spinner,
failures are red with a safe reason, actions are orange with a solid dot and
explicit label, queued work uses a muted clock, and cancellation a stopped
indicator. Reduced motion disables spinner rotation and chevron transitions;
text wraps on narrow screens.

Milestones include planning and revising-plan attempts, plan creation, plan
acceptance, awaiting approval, implementation, implemented candidates, merge
queue, rebase, merge, failure, retry, action requests/resumption, recovery,
cancellation and cleanup. The first saved proposal records Plan created; each
feedback revision opens its own Revising plan attempt whose work row checks when
the revision is saved, so plan validation adds no separate revision marker. Plan
accepted records manual approval or the auto-approve transition; a retained
approval copied during scheduling or reset creates no acceptance event, and
one-shot execution records no planning or approval events. A failed planning
attempt settles its own row failed and a retry opens a fresh attempt. Failures
survive retries. Leaving In progress cancels unfinished execution work.
Workspace cleanup can continue after the status changes. Approval,
feedback and recovery remain in the existing controls; history excludes scope and
settings edits, conversation/tool contents, plan text and private runtime identities.

Implementation recording follows the same rule: each fresh attempt opens one work
row and its outcome settles that row. Direct execution records a single
Implementing row, ordered work records one numbered Implementing subtask row per
assigned subtask, and a rebase records a Rebasing row that starts when the rebase
dispatches. Report-only clarifications and automatic incomplete-report follow-ups
continue the row already spinning; an owner-directed turn, a retry and a successor
Implementer each open a new one. Forge checks the current row when a verified
candidate is saved, when a successful report advances to the next subtask, and on
an accepted handoff, which appends a checked Handoff marker numbered with the
consecutive accepted-handoff count Forge used to evaluate the provider's max
handoffs limit, captured at write time so later limit edits or counter resets
cannot change the recorded label; see the
[managed Implementer completion report rules](agents.md#managed-implementer-completion-reports).
A rejected handoff follows the failure path instead, and owner-driven
reassignment of a running ticket records an unnumbered Handed off marker when it
retires the Implementer, as do legacy rows written before the count was saved.

`ticket_history` stores ordered event IDs, ticket ID, UTC timestamp, status visit,
milestone, outcome, optional revision and normalized reason. Creation and actual
status changes append events in the ticket transaction; reorder alone does not.
Workflow persistence appends milestones in the state transaction. Ticket
admission opens the In progress visit before workspace or agent setup; dispatch
and runtime observations then record activity in that visit without copying it
from Ready. Setup failure belongs to the admitted visit. Serialized state
comparisons and durable per-thread/turn observations suppress repeated polling and
recovery observations, while preserving repeated waits and distinct retries.
An injected persistence boundary records normalized agent activity during agent
synchronization, independently of browser selection. Original workspace visits and
execution identities associate cleanup/results with their attempt; abandoned or
superseded turns cannot advance the current timeline. See
[agent lifecycle](agents.md#ticket-history-recording) and
[persistence](architecture.md#persistence-and-recovery).

Storage initializes additively. Existing tickets, including archived tickets, get
one idempotent snapshot of their known current status at initialization time.
Older tickets therefore keep incomplete recordings, and the tab stays readable
without inventing earlier transitions or dates or marking a recording boundary.
History remains after plans clear, abandonment, worktree removal, archive and
application restart.

Owner-authorized `GET /api/tickets/:id/history?after=<eventId>` returns
`{recordedFrom,bootstrapped,events,outcomeUpdates,phaseOutcomes?,nextCursor?}`
using shared Zod contracts from `@forge/contracts/tickets`. The history service
projects milestone and status outcomes against the full recording before slicing
the page. It keys each contiguous status visit as a phase by its first event ID
and assigns all activity during Done to that Done phase. It stamps every event
with its `phaseId` and returns `phaseOutcomes` keyed by that
ID with the phase’s latest child outcome, falling back to its recorded status
row. The tab applies the response’s phase outcome to the group header, using the
latest loaded child only as a compatibility fallback for older responses.
Events are ascending by append ID, including when timestamps tie or a late
milestone refers to an earlier visit. Each page contains up to 100 events.
`nextCursor` identifies the last returned event when another page exists. Omitted
`after` starts at zero; invalid cursors return 400, missing tickets 404. Archived
tickets remain readable. Private attempt identities and runtime data are excluded.
On each returned page the history service projects recorded `agent-assigned`
reasons from their `Planner: <UUID>` or `Implementer: <UUID>` form to the
agent's current saved display name, resolved once per distinct recorded ID from
the [named Agents](#named-agents) records: a rename shows on the next fresh
read, and a retired Agent keeps its last saved name. A recorded ID with no
matching record shows `Planner: Unknown agent` or `Implementer: Unknown agent`
without exposing the UUID; removal keeps `Planner: removed` or
`Implementer: removed`. Stored events keep their original IDs, timestamps and
reasons.
`outcomeUpdates` carries the current outcomes of revisable rows at or before
the cursor, keyed by ID. The tab applies these updates in place, preserving row
order and reading position. On selection and after history changes, it follows
all remaining cursors automatically in request order. It has loading, empty
and retryable error states.

## Implementer completion and handover

Managed Implementers must return exactly one JSON object without surrounding prose or Markdown. Work and report-only turns request `status: "complete"` with an optional `summary` on the final assignment, `status: "incomplete"` with required `remaining` and optional `summary`, or `{"status":"handover","handover":"…"}` with required nonblank handover. Emergency reports request complete or handover. Forge accepts either `handover` or `handoff` independently as the handover status and as the single field carrying the notes. If the full reply fails validation, Forge also tries the last nonblank line as a standalone JSON object. Ordinary summary and remaining text are nonblank, trimmed and limited to 2,000 characters. Forge bounds handover text and rejects unknown fields and wrong types. Complete requires the full assignment to be finished and the required changes committed. Handover requests a fresh thread and can include research findings or unfinished edits. Incomplete requests continued work in the same thread. See the [managed turn contract](agents.md#managed-implementer-completion-reports) and [context handover](#implementation-context-handover).

A complete report requires a nonblank `summary` whenever another ordered subtask remains. Forge saves it with the subtask advance and supplies it to the next Implementer after restart or explicit retry. Prompts request at most 1,500 tokens for handover and next-subtask summaries, covering progress, next actions, decisions, blockers and verification results as applicable, and omitting code dumps, long logs and repeated plan text. Before saving or dispatching either field, Forge trims and truncates to 8,000 UTF-16 code units without splitting a surrogate pair. This estimates a 2,000-token cap at four code units per token.

With adequate headroom, Forge asks for report-only corrections on the same thread when a final answer is invalid or absent. Each correction lists the applicable validation rules for the reply and asks the agent to put the JSON object on the final line of the response, without Markdown fences or text after it. A valid incomplete report triggers an encouraging work follow-up in the same chat and workspace, up to three times over that chat's lifetime, including owner-guided turns and rebases. After the budget is exhausted, an incomplete report stops progression and asks for owner guidance. Consecutive invalid completion reports are counted against the pinned provider's max handoffs limit: the Nth consecutive invalid report makes Forge dispatch no correction, records the `invalid-report` completion failure and flags the ticket for attention. The same limit stops valid handoffs the same way: the Nth consecutive handoff report makes Forge dispatch no successor, records the handoff-loop completion failure and flags the ticket for attention. Any intervening progress (a valid complete report, a subtask advance or a merge) or owner guidance restarts the count, and owner guidance on a handoff-loop failure opens a fresh Implementer thread with the latest bounded handover. Emergency reports accept complete or handoff and do not trigger incomplete continuations; see [managed completion reports](agents.md#managed-implementer-completion-reports). Final completion still requires a verified Git candidate, and Done requires a successful merge. Merge retries require a verified candidate and explicit retry eligibility after a merge failure or exhausted divergence retries. Unresolved completion failures block merging.

# Agent scheduler metrics

The Agents tab shows queued ticket phases per Agent. The Model providers tab shows running and reserved ticket capacity per provider. The owner-only `GET /api/tickets/agent-metrics` returns sparse aggregate UUID/count rows with `Cache-Control: no-store`. It reads persisted ticket workflows, excludes standalone chats, and does not dispatch or probe providers. See [provider configuration](foundation.md#provider-overview) and [agent usage](agents.md#agent-usage-overview).

The [Agent queue section in Grafana](development.md#forge-metrics-and-dashboards) uses
the first observed queue entry for a phase through its committed running
transition. The clock survives a return to queued after dispatch deferral.
Pending ages include unassigned tickets whose provider is still being selected.
Historical waits without recorded queue timestamps are unavailable.

Provider cards show recorded token totals and relay sample ages. Hovering over an age shows the exact timestamp. When available, macOS GPU and memory usage appear as both values and bars.

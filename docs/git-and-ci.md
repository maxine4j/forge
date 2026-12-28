# Git hosting and CI

- Support project/repository creation and import; authenticated HTTPS clone,
  fetch, and push; file browsing with syntax highlighting; commit and branch
  views; diffs; PR comments, approvals, check status, and merging.
- Use system Git and its HTTP backend rather than implementing the Git protocol.
- Protect `main` across agent operations and external pushes; explicit owner
  commits through the repository editor are permitted under the [repository editor contract](workspaces.md#slice-2-integrated-manual-workspace-and-pr-review).
  Receive-side enforcement is required for hosted Git pushes.
- The [ticket merge queue](tickets.md#agentic-ticket-board) automatically attempts a
  squash merge into local main with expected-main compare-and-swap after implementation.
  If main has diverged, the Implementer rebases and Forge retries. Boards can
  require a [GitHub Actions check](#required-github-actions-checks).
- Forge is authoritative for Git and PRs. Manual pipelines can use bundled act
  or a configured GitHub Actions repository.

Use the local `~/repo/forgejo` source as a behavioural reference, especially Git
hosting, bounded diff responses, expected-head validation, and merge concurrency.
Forge remains a TypeScript implementation, not a Forgejo deployment or fork.

## Manual ticket squash merge

The [ticket actions merge](tickets.md#recovering-ticket-work-from-ticket-actions) checks that
the clean, attached ticket branch has commits beyond its recorded base. Forge
records the exact candidate before atomically verifying the ticket branch tip and
the expected local main ref. It advances local main by exactly one squashed commit
— the branch tip's tree with the previous main tip as its parent, authored and
committed with the Forge identity — using an atomic expected-main compare-and-swap,
and returns the candidate as `sha` and the landed commit as `workflow.mergedSha`. If main
already contains the candidate it records the same result without advancing the ref.
Divergence and stale refs require owner action. This path bypasses automated
rebase, completion reports, required CI and [pre-merge review](tickets.md#pre-merge-review).
The owner can confirm the action at any review stage, including after changes
are requested. Forge retains the saved review result.
Restart recovery verifies the recorded squash SHA is reachable from main and records the outcome without updating refs.
See [workspace safeguards](workspaces.md#ticket-recovery-workspaces).

## CI provider configuration

Use [Settings → CI providers](foundation.md#forge-settings) to save the
Forge-wide provider selection. Local act is the default. GitHub Actions uses
the account linked under Settings → Git. The destination repository's visibility
determines who can see pushed source. Use a private repository for private
source. The [linked account](foundation.md#account-login-and-application-access)
needs read and write access to the destination repository, permission to create
the generated branch and push workflow files (GitHub CLI login requests the
`workflow` scope), and read access to Actions runs and jobs. Enable Actions on
the destination and allow generated branches under its repository rules.

Settings saves validate the repository name locally. With GitHub Actions
selected, pipeline submission uses the linked account to read the destination
repository and list its Actions runs. An inaccessible repository or missing
Actions read access returns a specific HTTP 503 error before Forge creates a
run or pushes source. GitHub enforces push permissions and repository rules
when Forge creates the branch. See [the Pipelines UI](workspaces.md#pipelines)
and [verification](development.md#pipeline-verification).

### GitHub Actions dispatch and recovery

GitHub Actions submissions require a workflow declaring `push`. Forge captures
the repository and selected commit once, then creates a `forge-ci/<run ID>`
branch with a lease requiring an absent ref. GitHub evaluates the original YAML,
including push branch and path filters. Branch filters evaluate the generated
branch name. GitHub may start other eligible workflows for the same push. Forge
tracks the selected workflow and leaves the branch on GitHub.

Forge polls every ten seconds within the original 60-minute deadline, allowing
longer waits for rate limits and transient failures. It pins the run and attempt
only after matching the destination repository, workflow path, event, generated
branch and commit. Restart resumes observation from the saved intent without
repeating the push. If no matching run appears, the saved failure reports that
the deadline expired without a match.

Pipeline run and history responses include a provider and saved remote identity. Legacy records default to
`local-act`. The store can checkpoint the remote repository, branch, original
deadline and push phase before a remote operation, and the matched run ID and
attempt before reading job results. Ticket lookup for a managed workspace
branch uses the durable association described in [ticket history](tickets.md#ticket-history)
and is scoped to the project. See [SQLite persistence and recovery](architecture.md#persistence-and-recovery).

### Required GitHub Actions checks

A [board policy](tickets.md#required-merge-check) selects a workflow by path.
Forge reads that workflow from the verified candidate SHA and pushes exactly
that SHA to the configured destination. GitHub evaluates the branch and path
filters on the generated `forge-ci/<run ID>` push. Only a matching GitHub run
with conclusion `success` authorizes the automatic merge. Changes to the selected
workflow or destination invalidate earlier authorization. Clearing the workflow
removes the required CI gate. The scheduler still requires approval for
review-enabled tickets.

Forge persists the ticket, candidate, policy revision, destination and allocated
run ID before using the shared pipeline slot. If occupied, the ticket waits for
that slot. A persisted run awaiting its first push can resume dispatch. Once a
push could have occurred, recovery observes the generated branch and saved
remote identity within the original deadline. Cancellations, skips, timeouts,
missing runs and configuration or transport errors block the ticket. Confirmed
workflow failures can trigger [managed repairs](agents.md#required-check-repair-turns).
All submitted attempts remain in [Pipelines](workspaces.md#pipelines), with ticket
and required-check metadata, job and step results.

### Pre-merge review gate

After the final clean candidate is verified, the scheduler checks it against
local `main` and queues a rebase if the branches have diverged. It waits
for any required CI to pass on the verified candidate SHA before starting the
[Reviewer](agents.md#pre-merge-review-turns). With no required workflow,
the scheduler proceeds directly to review. A rebase, CI repair, or review repair
that produces a new candidate goes through the applicable CI and gets a fresh
review.

Forge approves when all four scores are at least 80 and no finding blocks.
Severity describes impact and disposition controls the gate. Forge always
records Critical findings as blocking. Advisory findings can appear on an
approval. Ticket Details identifies the findings and scores that blocked a
rejected result, and the Implementer receives those reasons with their evidence.

Forge persists the computed approval before merging. A retry can reuse it
when both the candidate tip and local `main` match the saved SHAs and the
approval still applies. Historical results retain their recorded verdict for
display. Scheduler merges require a review with structured findings, even when
the saved historical approval matches both SHAs. Git verifies both refs atomically when advancing
`main`. Forge persists the intended squash SHA before the update so startup
can reconcile a landed merge. The [ticket workflow](tickets.md#pre-merge-review)
owns retries and recovery.

### GitHub Actions logs

Forge never downloads or retains pipeline log output for GitHub Actions runs.
It stores run history, the matched repository, run ID and attempt, job IDs, the
run conclusion and normalized job/step states, and links matched runs to GitHub
with **Open in GitHub** at the run and job levels. A startup migration
(`pipeline-log-purge-v1`) drops the retired `pipeline_remote_logs` table, removes
historical act `diagnostics.jsonl` files and strips copied log output from legacy
stored repair prompts while preserving repair instructions and run references.

## Implementer remote tests

[Managed Implementers](agents.md#implementer-remote-test-tools) can submit
one outstanding Bash command per thread to the configured GitHub Actions
repository. Forge creates a synthetic commit parented to the worktree's
captured HEAD. The snapshot includes committed files, staged and unstaged
changes, deletions and non-ignored untracked files. Working files take
precedence over the index. Capture preserves the local worktree, index and
branch tip. Sparse checkouts, unresolved index conflicts, submodules and
embedded Git repositories are unsupported.

Forge adds a generated workflow at a collision-checked path and pushes a
create-only `forge-remote-tests/<jobId>` branch. The destination's visibility
applies to the whole snapshot. Other workflows eligible for that push may run.
Forge retains the branch under the [GitHub Actions branch policy](#github-actions-dispatch-and-recovery).
Remote tests have their own job records and cannot satisfy required merge
checks.

The command runs at the repository root on GitHub-hosted `ubuntu-24.04` with
Docker available, a pinned checkout, read-only contents permissions and
checkout credential persistence disabled. The command supplies any project
setup. The runner has 45 minutes and Forge has 60 minutes including queueing
and observation.

Forge observes the matching push run and attempt, then uses the linked
account's `gh` CLI to read the matched job log. The wrapper frames combined
stdout and stderr and records the exact Bash exit code. Forge removes runner
timestamps and the surrounding setup and annotations. Forge persists the job
metadata and exit code and downloads output on demand as a 64 KiB tail with a
truncation flag. Expired logs can leave the saved exit code available.

## Manual local pipelines

Discovery, validation, request and saved run failures use the application-wide
[shared notifications](foundation.md#shared-notifications). Unchanged polled run
failures do not repeat. Run status and job/step results remain in the view.

The Pipelines tab discovers `.github/workflows/*.yml` and `*.yaml` on the selected
local branch (default `main`), displaying names with filenames. Events come from
`on`; default selection is `workflow_dispatch`, then `push`, then the first event.
Dispatch inputs use defaults; required inputs without defaults prevent dispatch.
Payloads contain the ref, immutable commit and synthetic `forge/<project UUID>`
repository identity. Events requiring more context may fail. Custom payloads,
secrets, automatic triggers, merge gating and artifact browsing are out of scope.

One pipeline runs globally; overlaps return 409. Submission resolves and
revalidates branch/workflow/event before launch. The deadline is 60 minutes.
Checksum-verified act v0.2.97 uses only the internal daemon at
`unix:///run/forge/docker.sock`, mounted at `/var/run/docker.sock` inside runners.
No host socket or ambient Docker context is used. Ubuntu 20.04/22.04/24.04 labels
map explicitly to digest-pinned catthehacker images; `ubuntu-latest` maps to 24.04.
Unsupported labels, dynamic runner expressions, reusable workflow jobs and dynamic
matrices are rejected. Static matrices support include/exclude and at most 256 jobs.
Act images approximate GitHub runners; they do not reproduce every hosted capability.

Act starts from a private invocation/home/config/cache directory, with an
allowlisted environment and no ambient `.actrc`, `.env`, `.secrets`, `.vars`,
`.input`, Docker credentials, Forge GitHub or Codex account. Verbose environment
logging is disabled. Workflow host bind mounts and container options are restricted.
Private actions and GitHub services requiring credentials may fail.

Each run gets a disposable local clone of its commit under
`<dataDirectory>/artifacts/<runId>/source`, independent of editor/ticket worktrees.
Execution YAML comes from that commit with only its display name changed to
`forge-<runId>` to attribute act resources after crashes. This also changes
`github.workflow`. Local checkout optimization remains enabled; `actions/checkout`
uses the snapshot unless the workflow explicitly requests another repository/ref.
Act bind-mounts only the disposable source clone so workflows without a checkout
step also see the selected commit. Workflow changes to this clone are disposable.

SQLite persists run metadata, job dependencies, ordered job/step states, timestamps, matrix identity
and failure summaries. Step IDs/phases distinguish duplicate names and action
pre/post execution. Continued failures retain failed outcomes even if act succeeds.
Act's exit result determines overall success; missing status records never imply
success. Parsing follows the pinned release's structured logger/step/job fields.
Act output is parsed in memory to update job and step status; process output is
never persisted, and records over 64 KiB are discarded while subsequent status
events continue to be consumed.

Timeout/shutdown stops owned process groups and cleans attributed containers,
networks, volumes and disposable source. Restart interrupts unfinished runs and
reconciles cleanup without replay. Resource removal tolerates resources already
removed by act and briefly retries Docker removal failures before deferring
cleanup to startup. Shared image caches and act's shared tool cache may remain.
Repository and account data
are preserved. [Settings disk cleanup](foundation.md#disk-usage) can remove old run
files and orphaned pipeline directories. Board Docker cleanup may terminate a pipeline and act's failure
settles that run. See [storage](architecture.md#persistence-and-recovery),
[verification](development.md#pipeline-verification) and
[workspace UI](workspaces.md#pipelines).

## Pipeline API

Owner-authorized browser-safe contracts live in `@forge/contracts/pipelines`:

| Route                                          | Behavior                                                                     |
| ---------------------------------------------- | ---------------------------------------------------------------------------- |
| `GET /api/projects/:id/pipelines?branch=main`  | Commit, workflows, provider-eligible events and validation messages          |
| `POST /api/projects/:id/pipeline-runs`         | `{branch, workflowPath, event}`; 202 persisted run; matching origin required |
| `GET /api/projects/:id/pipeline-runs?offset=0` | 20 recent runs with provider and remote identity, plus `hasMore`             |
| `GET /api/projects/:id/pipeline-runs/:runId`   | Project-scoped provider, remote identity, and job/step states                |

Run and job states are returned from the saved record; older runs may lack
dependency metadata. Matched GitHub runs carry the repository, run ID and job IDs
the UI uses to build **Open in GitHub** links.

Invalid/stale selections return 400, overlaps 409, missing runs 404 and unavailable
Docker 503. The UI polls selected active runs every ten seconds for GitHub Actions
and every two seconds for local runs, stopping on terminal state or navigation.
Text labels accompany colors; empty/invalid workflows,
unavailable Docker and execution failures have visible messages.

## Sync with upstream

The global Board settings option can request a normal sync after a ticket merge
is recorded as Done, publishing the merge commit Forge recorded on local `main`.
This applies across projects only when the configured `upstream` default branch is
`main` and local `main` still contains that commit. See
[merge persistence and cleanup](tickets.md#merge-persistence-and-cleanup) for
failure and restart behavior.

The owner can sync any ready repository with a Git remote named `upstream`
through its [Code page](workspaces.md#slice-2-integrated-manual-workspace-and-pr-review).
The [project API](foundation.md#repositories-and-imports) exposes eligibility
from actual remote presence so Code can show the action before checking drift.
The configured upstream URL must satisfy the same credential-free HTTPS,
port 443 and configured host restrictions as imports. GitHub HTTPS requests use
`gh auth git-credential`, scoped to `github.com`, and the persistent account in
`<dataDirectory>/github` via `GH_CONFIG_DIR`. Remote comparison, fetch, and push
all use this authenticated transport, which excludes ambient GitHub tokens.
Credentials remain in the helper rather than being copied into arguments,
remote URLs, or application storage. [GitHub login](foundation.md#account-login-and-application-access)
requests the additional `workflow` scope for workflow-file pushes.

Owner-only `GET /api/projects/:id/repository/upstream-sync` reports `ready`
with `branch`, ahead and behind counts, `unavailable` if the comparison failed, or
`unconfigured` when upstream is absent. Git discovers upstream's live symbolic
`HEAD` with `ls-remote --symref`, validates its branch and
fetches missing objects without updating branch refs. Counts compare the two
commit graphs for the same-named local branch. Missing/invalid symbolic HEAD,
missing remote or local branches, and unreadable remotes are unavailable; no
branch is guessed or created. `POST` to the same route requires the configured
browser origin and returns `{head, branch}` on success. Normal sync accepts an
empty body or object and compares fresh refs. One sync can run at a time globally.

Each operation captures the URL, branch and observed heads, using that target
consistently even if configuration changes during the operation. Sync fast-forwards
the local branch or creates a clean two-parent merge in the bare repository,
then pushes if upstream needs commits. Forge updates the local branch with an
expected-head check and upstream with a normal push, never a force push. Forge's
own symbolic HEAD remains unchanged. Conflicts and
unrelated histories leave both branch refs untouched. If a push fails after
the local update, Forge reports the partial result and retains the local head.
A retry compares the current refs again. Restart never replays a push.

The same POST accepts `{"force":true}` for **Force sync**. Forge resolves its
own default branch from its symbolic HEAD and replaces that branch's commit with
the upstream default branch's observed commit, even when the branch names differ.
Force sync can remove Forge-only commits from the default branch's history. It
uses the expected-head check, requires both default branches to exist, and
shares the normal sync lock. It performs no merge or upstream push.

The API reports fixed errors for conflicts, concurrent changes or sync
(409), unavailable refs or comparison (503), a failed push (502), and
unconfigured projects (404). Push failure has a distinct error code when
the local branch was updated. Error codes use the `upstream-sync-` prefix:
`unconfigured`, `unavailable`, `busy`, `conflict`, `changed`, `push-failed`, and
`push-failed-local-updated`. There is no GitHub-specific sync API.

### Upstream conflict recovery

A content conflict between related histories on the same local and upstream
default branch adds an opaque `recoveryId` to the existing conflict response.
The offer captures the configured upstream identity, branch and both heads.
Unrelated histories and different default branches still return the ordinary
conflict response. Dismissing the Code confirmation leaves both refs untouched.

Owner-only `GET /api/projects/:id/repository/upstream-sync/recovery` returns the
latest recovery state or JSON `null`. The state contains the offer ID, branch,
phase and the Forge chat ID once allocated. `POST` at the same path takes
`{recoveryId, agentId}` and requires the configured browser origin. Forge
revalidates the offer, pins the selected named Agent and claims one recovery
per repository. Duplicate starts for the active offer return the same recovery.
Both sync modes are blocked for that repository during recovery. Ordinary sync
on other repositories still uses the global sync lock.

Code reads recovery status on entry, on return to the foreground, and when the
owner syncs, starts recovery or opens the recovery dialog. It polls every three
seconds while recovery is active and stops polling when it settles. The Code
dialog can be closed and reopened through **Resolving conflicts**.
Forge accepts only a valid complete report from the
[assigned turn](agents.md#upstream-conflict-recovery-turns). It verifies a
[clean owned checkout](workspaces.md#upstream-conflict-recovery-checkouts),
upstream ancestry, the saved heads and the shared default branch. Forge updates
the local ref with its expected head, then pushes the verified SHA through the
authenticated transport. The non-force push checks the advertised upstream head,
including when upstream has moved backward. Success appears after the push.
A rejection after the local update retains the local tip and reports partial
publication.

After a restart Forge reconciles the turn, retains its conversation and checkout,
and reports interruption or uncertain publication. It never replays the push.
A new recovery requires a fresh conflict from **Sync**.

# 0007 — Merge automation is a fail-closed happy path inside the server-side ruleset

Status: Accepted (2026-06-23), amended 2026-07-27 — cancelled-row supersession; amended 2026-08-03 — cron backstop + stall reporting; amended 2026-08-05 — order-agnostic green-sibling supersession + non-forgiveness reason logging; amended 2026-08-15 — failure rows stay unforgiven, and a check that judges mutable PR metadata must read it live; amended 2026-08-15 — supersession is one shared implementation the PR watcher applies too; amended 2026-08-16 — the watcher's stall detector reads the last settled `mergeStateStatus`; amended 2026-08-17 — deploy-preview commit statuses are excluded from the merge decision; amended 2026-08-17 — that exclusion is one shared implementation the PR watcher applies too, `mergeStateStatus` included; amended 2026-08-17 — no workflow re-derives greenness: renovate-ai-merge delegates to the gate too; amended 2026-08-20 — renovate-ai-merge no longer merges at all, so this workflow and the stack script are the only automatic merge paths into `main`; amended 2026-08-22 — supersession is a relaxation of JUDGEMENT, not a claim made to GitHub, so the stack merge path repaints the cancelled required rows it forgave; amended 2026-08-22 — the watcher resolves cancelled lineage through the head's workflow-run set, the gate's own numeric key; amended 2026-09-05 — the merge loop's routing moves from workflow shell to `packages/harness/src/automerge-loop.mjs`; the workflow is one `node` line; amended 2026-09-11 — the `workflow_run` trigger list is every workflow that runs on a PR head, and the cron's bound is GitHub's measured delivery interval; amended 2026-09-20 — GitHub reads the newest check suite per required name, the repaint targets only that row and depends on the merge PAT's Actions permission, measurable by a permission-probe dispatch; the watcher names the held layer and row; amended 2026-10-29 — a `failure` row is forgiven by a LATER `success` run of the same workflow on the same head (ordered supersession, the run id as the order), one shared rule for the gate, the watcher and the stack's sibling-layer read; the 2026-08-15 never-forgiven ruling is superseded; amended 2026-11-27 — a merge refused with `Merge already in progress` is followed by a read of the pull request, and one found merged is finished instead of failed; amended 2026-11-28 — a merge refused because the pull request conflicts with the default branch is a notice and no failure, except on the release pull request; amended 2026-11-30 — a merge GitHub's gateway answered with a 5xx is followed by a read of the pull request and of the default branch, and a pull request whose changes reached `main` but which stayed open is merged once more under a subject that says so; amended 2026-11-30 — the watcher leaves the moment a pull request turns approved and green to the rail, and asks for a hand only after seven polls unmerged; amended 2026-12-04 — a merge the branch policy refused is followed by a read of the required checks and of the head's rows, and a required check with no row is a notice and no failure, except on the release pull request; amended 2026-12-06 — green rows are a green head only when every workflow run on the head is finished and shows its rows; amended 2026-12-06 — the watcher asks the same of its own head before a line that asks a hand to merge, settling a run its rollup does not carry by that run's job list; amended 2026-12-06 — `pr-title.yml` drops its concurrency group, so the retitle recovery no longer leaves a cancelled row; amended 2026-12-09 — the watcher's wait before `automerge stalled` is five polls and two per layer of the stack, at most twenty, seven for a pull request in no stack; amended 2026-12-13 — a stack refused for a cancelled required check whose repaint re-ran every run it chose is a notice and no failure, and a repaint that chose nothing or lost one re-run stays red; amended 2026-12-14 — the `pull_request_review` trigger, the rule that green rows wait for every run to show its rows and the permission-probe dispatch retire: a review changes none of the gate's inputs, the ruleset already refuses a merge whose required row is missing, and one re-run after a token renewal measures the PAT; amended 2026-12-14 — nothing runs after a merge: GitHub's delete-branch-on-merge setting deletes the head branch, and the rail no longer runs the finish script; amended 2026-12-15 — a merge refused because the pull request and the default branch both changed one workflow file is a notice and no failure, read after the token-scope refusal and after a branch-policy refusal with every required check present; either refusal with no such file stays red; amended 2026-12-20 — a pull request in which a commit carries an update reader's patch is never merged by the automation; amended 2026-12-21 — GitHub's own auto-merge lands an approved pull request that is in no stack, the sweep handles native stacks alone, and the rules for a refused merge of any other pull request retire with it; amended 2026-12-21 — a calling repository turns on the same auto-merge job with an input of the shared review and sweeps its stacks by calling the shared `automerge.yml`; amended 2026-12-24 — both merge paths write with a token of the release App and no longer with the maintainer's PAT, and a review's approval does not wait for that token; amended 2026-12-26 — the release pull request lands by a fast-forward of the default branch and no longer by auto-merge (ADR-0041); amended 2027-01-01 — this repository was created with GitHub's auto-merge off, and a maintainer merged each pull request by hand until the setting was turned on later that day; amended 2027-01-01 — a stack that waits for a review conversation is held before its gates, with a notice and no failure

## Context

The server-side ruleset (ADR-0078) requires a pull request and the unfiltered
`check` status before `main` can move. Matchwire also wants the normal path to
merge automatically after the AI review verdict (ADR-0004) and all checks are
green. The maintainer declined to stand outside the ruleset to override an
AI false positive (2026-12-12): a verdict the AI got wrong is answered on the
pull request, with a new head and a new review.

The workflow needs two different GitHub capabilities. Check-state reads must
see the Checks API completely; the merge write must trigger push-to-main
workflows such as release-please. The release App's token can perform the merge
but holds no Checks permission, while the default `GITHUB_TOKEN` can read the
rows but its writes do not trigger downstream workflows.

The merge driver and the PR watcher share a paging rule. They used to disagree when a page limit truncated the list of open pull requests. A watched PR's own opt-out label is a reason that belongs to that row alone, so the watcher never recommends merging its own PR over a base that has not settled.

The merge decision asks whether any judged row exists at all. Zero judged rows never counts as green, because a status that nobody graded says nothing.

The merge gate and the stack merge driver read a paged list through one loop, because deleting the driver's own copy of that loop once left every script test green.

## Decision

Two paths merge an AI-approved pull request inside the hard ruleset. GitHub's
own auto-merge lands one that is in no stack.
`.github/workflows/automerge.yml`, called the sweep below, lands a native stack
whole:

- The sweep merges a stack only when every open layer is a non-draft PR with
  `claude-approved` and no `do-not-merge`, `hold`, or `wip` label.
- Where a rule of the target branch requires review conversations to be resolved,
  the sweep merges a stack only when no open layer has an unresolved one. It looks
  before it judges any layer's checks.
- Neither path merges a pull request in which a commit carries the trailer of an
  update reader's patch (`Update-Reader-Patch:`, spelled in
  `approval-convention.mjs`), or one whose commits it cannot read on one page:
  the stack driver reads each layer's commits, and `automerge-enable.mjs` reads
  those of a pull request in no stack. Such a pull request
  holds code that a model wrote from an outsider's text, so the maintainer
  merges it in person (ADR-0209).
- The sweep reads check runs and combined status with `GITHUB_TOKEN` under explicit
  `checks: read` and `statuses: read` permissions.
- It requires the current trusted native PASS receipt (ADR-0004) in addition to checks.
  Claude Review executes on the default SHA; its DCO association supplies the PR
  subject. Missing head-attached review checks never replace receipt admission.
  The check gate judges a head's rows and is never approval.
- It submits the asynchronous stack merge, pinned to the top layer's evaluated
  head (ADR-0150), as the release App (ADR-0041). The job mints a token from the
  App's key, `RELEASE_APP_KEY`, and its ID, `RELEASE_APP_ID`, which the `release`
  environment holds; that environment admits runs on `main` only, and the job runs in it with
  `deployment: false`, so no run writes a deployment record. The token is for the
  repository of the run alone and asks for Contents, Pull requests, Workflows and
  Actions. The step names no `owner`: a `schedule` event names no repository, and
  an owner without one would ask for every repository of the installation. Nothing stands in
  for the token: when it cannot be minted, the run goes red
  instead of merging with a token whose push starts no other workflow. The
  App's merge triggers push-to-main workflows normally. Nothing runs after the merge:
  GitHub's delete-branch-on-merge setting deletes the head branch (ADR-0076).
- **GitHub's own auto-merge lands a pull request that is in no stack.** After a
  PASS, the `auto-merge` job of `claude-review.yml` runs
  `packages/harness/src/automerge-enable.mjs`, which calls
  `gh pr merge --auto --squash --match-head-commit <reviewed-head>` with a token
  that the job mints in the same way, without Actions. It does so only for an open, non-draft pull
  request to the default branch that still has the reviewed head and base, is in
  no stack and carries no update reader's patch. It reads with `GITHUB_TOKEN` and
  uses the App's token for its two writes alone, so a missing token or a spent quota
  withholds an approval only when an earlier auto-merge must be turned off first.
  For the same reason the step runs after a red mint step too: an approval that
  waited for the App would, on the day the App breaks, also be withheld from the
  pull request that repairs it. Without the App's token the step allows the approval
  and is refused at the write, because `gh` then has no token, or in a called run the
  job's own, which is read-only; the
  pull request is then approved and open, and a person merges it. GitHub then merges when the required
  checks pass, so a check stops this merge only when the ruleset requires it or
  a required check waits for it (ADR-0078). A hold label does not keep
  auto-merge off: the required `do-not-merge` check holds the merge, and the
  pull request lands when the label goes. GitHub keeps auto-merge on across a
  push, a force push included, and drops it when the pull request becomes a
  draft. So the same job turns it off when the new head carries a reader's patch
  or commits it cannot read, and when the pull request no longer targets the
  default branch. The review approval App writes its approval only after the job
  knows that no earlier auto-merge can land the head wrongly (ADR-0004,
  ADR-0209). Nothing else lands a pull request in no stack. One on which
  auto-merge could not be turned on stays open, and the watcher reports it as
  `automerge stalled` (below). The release App's pull request gets no review, so
  that job never runs for it, and auto-merge is not used for it: a squash lands
  on whatever the default branch is at that moment, and a release must hold
  exactly the commits its notes list. The last step of `release.yml`'s
  `pull-request` job turns auto-merge off where it is on and moves `main` to
  the pull request's head without force, which GitHub accepts only as a
  fast-forward and only when the ruleset would accept a merge of that head. It
  acts on no other author's pull request, and it approves nothing (ADR-0041).
  One whose App approval was withheld has the
  `claude-approved` label and green checks and stays `BLOCKED`, because the
  ruleset takes that status from the App alone; rerun its review run
  (`gh run rerun <run>`). A calling repository turns on the same job by
  passing `auto-merge: true` to the shared `claude-review.yml`, and sweeps its
  own stacks by calling the shared `automerge.yml`. Both read the App's ID and key
  from the caller's own `release` environment, and the caller passes the key by name. A called run reaches
  `automerge-enable.mjs` from the called file's own commit (ADR-0250) and the
  sweep as the harness's bin `mw-automerge-loop`.
- With `packages/harness/src/automerge-stack.mjs` for native stacks, these are
  the ONLY automatic merge paths into `main` beside Renovate's own (ADR-0209)
  and the fast-forward of the release pull request (ADR-0041).
  The AI advisory on major dependency updates
  used to be a second one — a model's verdict on third-party release notes
  merged them — stopped merging on 2026-08-20 and retired on 2026-12-13 (0008).
- The approval and the hold are also checks a ruleset can require. The review
  decides the `claude-approved` commit status for the head it judged
  (ADR-0004), and `.github/workflows/merge-hold.yml` runs `merge-hold.mjs` on
  every pull request event: its `do-not-merge` job is red while a hold label
  is on the pull request, and its `approval-status` job decides the status for
  the three heads the review does not judge: a changed base (red), a Renovate
  update only Renovate wrote (green, ADR-0209) and a release that only the
  release App wrote and that moves only the version (green, ADR-0041). Neither
  job writes the status.
  Each of the two workflows has an `approval-app` job that writes it as the
  review approval App, from the environment `review-approval`, and that App is
  the status's one writer (ADR-0004). The `approval-app` job of
  `merge-hold.yml` is a merge-hold job like the other two, so its row is set
  aside the same way. The hold labels and the merge-hold jobs are spelled
  once, in `approval-convention.mjs`. Once the ruleset requires both
  (ADR-0078), a manual merge past a missing approval or a hold is refused
  server-side, and nothing in this workflow's path changes until then.
- **One run at a time, and at most one waiting behind it**. The
  workflow declares a `concurrency` group every start shares, with
  `cancel-in-progress: false`: a start that arrives while a run is in flight
  waits, and a newer arrival replaces the one waiting — which GitHub does for
  any group, whatever `cancel-in-progress` says (ADR-0189). The triggers below
  start a run per completed workflow per pull request head, and every run
  judges EVERY open stack, so parallel runs would be the same work many
  times over. Measured while the sweep also merged pull requests in no stack: 3,220 starts in the 24 hours to 2026-11-16 12:00 UTC (3,209 of
  them `workflow_run`), 300 in one 57-minute stretch with up to 34 in flight
  at once, each a checkout, an install and a full sweep of about forty
  seconds. They also collided: seven runs created in one second all went for
  the same pull request, and GitHub refused the losers in its own words,
  `Merge already in progress`. Folded, the same 300 starts would have run
  about 60 times.
  **The last green check is still followed by a run**: the last start to
  arrive has nothing to replace it, so it runs once the run in flight ends,
  and because every run judges every open stack it sees whatever the
  starts it replaced would have seen. The price is that the last start waits
  for the run in flight — one sweep, thirty to forty seconds, in the ordinary
  case, and for as long as a stack merge that run has submitted takes to merge
  (84 to 120 seconds measured, the job's ten minutes at most), during which no
  other stack merges either; in parallel they did not wait. A run that
  was replaced while waiting stays in the Actions list as `cancelled` without
  ever starting a job: it leaves no check-run row, the gate excludes its own
  job's row by name in any case, and the daily failure reader counts only
  `failure` and `timed_out`. The run in flight is never cancelled, because it
  may be partway through its merges or polling a stack merge it submitted.
  The job itself carries no `if:` and no group of its own: a run whose only
  job is skipped still replaces the waiting run, and the run it replaced can
  be the one the last green check started. The job installs only `@matchwire/harness`'s runtime dependencies — two
  packages instead of the workspace's 230, still from the lockfile, without
  lifecycle scripts and without a store cache.
  `scripts/workflow-concurrency.test.mjs` runs every start the workflow
  declares through GitHub's queue: the run in flight is never cancelled, a
  third sweep replaces the one waiting, and the last sweep to arrive runs every step of the job.
  `scripts/workflow-automerge.test.mjs` walks the imports of the scripts
  the job runs against that package's `dependencies`.
- It triggers on the `workflow_run` completion
  of EVERY workflow that runs on a pull request's head: the
  `on.workflow_run.workflows` list in `automerge.yml` names each workflow
  whose `on:` carries `pull_request` or `pull_request_target`, plus the trusted
  Claude Review workflow whose native receipt is the approval authority. A reviewer
  derives the set from the repository alone —
  `grep -lE '^\s*pull_request(_target)?:' .github/workflows/*.yml`, then
  each file's `name:` — and a PR that adds such a workflow adds its name in
  the same diff. The list is that wide
  because the gate judges every check run on a layer's head, required or not
  (`GREEN_CONCLUSIONS` below), so the last green transition can come from
  any of them: over twelve landings on 2026-09-10/11 it was `Mutation` five
  times, `E2E` three, and the non-required `PR title` (re-run by a retitle)
  four. A workflow missing from the list leaves a ready stack waiting
  until the sweep. PLUS a scheduled sweep (cron) as the backstop for
  whatever the event triggers still miss. Commit statuses (deploy previews)
  complete without firing any `workflow_run` event — the 2026-08-03 PR
  #1800 stall, an hour until a human noticed — but they are excluded from
  the merge decision (below), so that class does not reach the sweep. The
  sweep's bound is the delivery interval GitHub actually grants, not the
  `*/10` written in the file: over 2026-09-08..10 the schedule fired 7
  times a day, two to five hours apart, against more than a thousand
  `workflow_run` starts a day, so a missed trigger waits hours, which is
  why the trigger list, not the cron, has to be complete.
  `packages/harness/src/watch-pr.mjs` reports the same condition (OPEN + mergeable +
  approved + every JUDGED check green + no opt-out label, persisting for
  five polls and two more per layer of the stack, at most twenty — seven for
  a pull request in no stack, which counts as one layer) as an actionable
  `automerge stalled` event, so an attending
  orchestrator finishes the merge within minutes instead of the cron bound.
  The wait grows with the layers because the rail judges a stack one layer
  after another before it merges any of it (ADR-0150). At the watcher's
  thirty seconds the report comes this long after the pull request turned
  ready:

  | Shape                | Polls | Seconds after ready |
  | -------------------- | ----- | ------------------- |
  | No stack             | 7     | 180 to 210          |
  | Stack of two         | 9     | 240 to 270          |
  | Stack of three       | 11    | 300 to 330          |
  | Stack of four        | 13    | 360 to 390          |
  | Stack of eight or up | 20    | 570 to 600          |

  Each is past the time the rail has been measured to take at that size.
  Between 2026-11-30T10:18Z and 2026-12-08T15:40Z the rail merged a stack of
  two eight times, 95 to 183 seconds after it turned ready (95, 101, 114,
  150, 151, 164, 174, 183), and a stack of three twice, in 151 and 226
  seconds; on the one stack of four, 252 seconds in, the rail had judged
  every layer and not yet sent its merge when a hand's merge reached `main`. In that
  run the gate's verdicts took 108 seconds and the approval reads 90, about
  fifty seconds a layer, which two polls cover; one poll a layer would report
  a stack of three 210 to 240 seconds in, around the 226 measured. The layer
  count is the size the stack had when the watch began, read once with its
  membership, and not the layers still open: a stack whose lower layers have
  merged waits the longer way, and the wait does not move while it is being
  counted. Twenty polls is the ceiling — the ten minutes
  a merge line waits on a run, below — because a stack may hold fifty layers
  and the formula alone would then keep a stalled one unreported for
  fifty-two minutes; no stack of five or more has been measured. For a pull
  request in no stack, seven polls are past the time the rail ordinarily takes: over
  the 139 pull requests merged between 2026-11-26T20:58Z and
  2026-11-30T03:24Z the rail's merge came a median 56 seconds after the last
  check, within 64 seconds nine times in ten and at most 89 seconds for a
  pull request in no stack (two carried by one run that waited out a quota
  took 95 and 336), and 96 to 139 seconds for the five stacks, whose merge
  is asynchronous (ADR-0150). All of these were measured while the sweep merged
  pull requests in no stack as well; the wait for those stays as it was, and how
  long GitHub's auto-merge takes has not been measured against it. A report that came sooner would hand out its
  recipe while the rail's merge was still on its way. For the same reason the
  moment the pull request TURNS ready — `mergeStateStatus` settling on
  `CLEAN` with the approval and the green already there — is a line in the
  watcher's output and no event (ADR-0087): the rail is about to merge, and a
  loop woken there has nothing to decide. In that window, under a watcher that still ended its watch on that change, 16 of the 139
  landings were a hand merging one to four seconds ahead of the rail or in
  the same second; the loop transcripts kept for its last day show nine hand
  merges, each three to seven seconds after the watcher exited on
  `BLOCKED -> CLEAN`, and no `automerge stalled` line at all, while another
  loop woken by the same line started its watch again and let the rail merge. A hand was
  needed twice in the 139 (a pull request the rail kept skipping for an
  ambiguous DCO association, and one merged over a red check with
  `--admin`). Mergeable is `CLEAN`, or `UNSTABLE` while a non-green deploy
  preview accounts for it (see the exclusion below). CLEAN there means the
  last SETTLED `mergeStateStatus`
  (ADR-0087): GitHub answers `UNKNOWN` while it recomputes mergeability
  after every push to the base, and a streak that reset on those polls
  never reached the threshold at all on a repository whose `main` moves
  every few minutes — the stall detector would then never have fired on
  exactly the busy repositories the cron backstop exists for. The streak
  spans such a window; the stall is declared only on a poll that carries a
  settled value, so the recipe is never handed out for a pull request whose
  mergeability is still being recomputed.
  Stacked pull requests route to the Stacks merge instead of
  `gh pr merge` (ADR-0150).

Green/not-green judgment lives in the tested script
`packages/harness/src/automerge-gate.mjs`; `packages/harness/src/automerge-loop.mjs` lists
the stacks, starts `automerge-stack.mjs` for each and accumulates failures, and
the workflow's `run:` is one `node` line. The gate is fail-closed:

- Any `gh` error, unparsable payload, pagination/count disagreement, or unknown
  state blocks the merge. A blocked merge has two exits: 1 when the gate could
  judge and the head is not mergeable now, 3 when a read stayed unanswered
  (below) and nobody could tell.
- A check run is green only when completed with conclusion `success`,
  `neutral`, or `skipped`. Every other status or conclusion blocks.
- After excluding the gate's own run, zero visible check runs blocks even if
  the combined status is empty/success-like.
- Same-named check runs from different suites remain separate rows and every
  row is judged; one green row cannot shadow a red peer.
- A `cancelled`
  check run is forgiven when any **other** run (order-agnostic — run-id order
  does not matter) of the **same workflow** on the same head SHA concluded
  `success` or `skipped`. The lineage is resolved through workflow runs
  (`check_suite_id` → run, matched on `workflow_id`), never by check-run
  name — so a green row still cannot shadow a red same-named row from
  another workflow. This absolves only the fossil a `cancel-in-progress`
  concurrency group leaves when one workflow starts twice for one SHA: both
  runs executed the same code under the same workflow definition, a
  cancelled run carries no failure evidence that ordering could hide, and a
  workflow whose job conditions all reject this event can conclude `skipped`
  without producing a success, so requiring a `success` sibling — or a newer one —
  would block stacks indefinitely, as it did on 2026-08-05. Any
  other non-green conclusion, a cancelled run without a `success`/`skipped`
  sibling (`neutral` does not forgive), an unresolvable lineage, or any
  failure of the extra `/actions/runs` query (read under `actions: read`)
  still blocks. A head with no cancelled or failed row makes no
  `/actions/runs` query.
- **A second supersession, narrower and ORDERED**: a `failure`
  check run is forgiven when a **later** run — a larger run id, the number
  GitHub assigns in creation order and every read path already carries — of
  the **same workflow** on the same head SHA concluded `success`. The same
  workflow judged the same code again, after the failure, and passed.
  This provides the same evidence as a successful `gh run rerun`, even
  when the original failure remains visible. GitHub evaluates the newest
  check suite per required name and workflow (ADR-0078). Before the gate
  adopted this rule, changing a title with `gh pr edit --title` triggered a
  passing `pr-title.yml` run on `edited`, yet the gate and watcher still
  reported `check FAILED` for a head GitHub called CLEAN. The run ID only
  approximates the suite order. On the
  2026-09-20 stack the two orders counted different cancelled rows (5 against 2). If the gate
  reports green while the ruleset rejects a required check, the rejection
  names no cancelled row for the stack driver to rerun. The merge call
  with `GATE_TOKEN` exposes the refusal. In the reverse case the gate waits. The rollup-derived paths carry no suite id at all, which is
  why the proxy and not the suite order is the shared key. "A green
  row never shadows a red one" keeps its real form: a green run from BEFORE
  the failure is not a newer verdict and forgives nothing, a green run of
  another workflow is no verdict on this one, a later run that also failed —
  or only `skipped`, having judged nothing — forgives nothing, and a failed
  row or candidate the caller cannot place in time (no numeric order) is
  fail-closed as `unresolvable-order`. `failure` is the only conclusion this
  arm forgives (`timed_out`, `action_required`, `startup_failure`, `neutral`
  are no fossil at all). The order is the run id and never `created_at`,
  because the rollup-derived paths (the watcher's degradation and the stack's
  sibling-layer read) carry no timestamp and do carry the run id in
  `detailsUrl`; the gate, the watcher and the layer read therefore judge a
  failed row from one rule (`isSuccessorRun` in
  `packages/harness/src/supersede-cancelled.mjs`), and the watcher's deferral asks that
  same function which runs can still forgive a fossil — a failed row waits
  only on a LATER run of its workflow that has not concluded, under the same
  `MAX_DEFER_POLLS` bound as a cancelled one. A title fixed with
  `gh pr edit --title` therefore clears on its own once the edited run
  passes.
- **The supersession rule has exactly one implementation**
  (`packages/harness/src/supersede-cancelled.mjs`), because the same fossils are classified
  in three places: the merge gate, the Gate 2 watcher (`packages/harness/src/watch-pr.mjs`,
  ADR-0087) and the stack's sibling-layer read (`packages/harness/src/layer-checks.mjs`).
  Before the rule was shared, the watcher reported a forgiven row
  as a failed check. The module takes OPAQUE lineage keys and each caller adapts its own
  payload shape to them — REST snake_case for the gate, the GraphQL rollup for
  the watcher — so the rule cannot fork while the shapes stay different. **The gate and the
  watcher now key on the same numeric lineage**: each reads
  `/actions/runs?head_sha=` and matches `workflow_id`/`id`, and the rollup's
  `detailsUrl` run id is demoted to a HANDLE the watcher looks a fossil up
  with — a fossil whose run that set does not carry has no lineage and stays
  fail-closed. The weaker key this paragraph used to describe — the rollup's
  `workflowName` plus that run id — survives only as the watcher's DEGRADATION,
  taken with one `warn:` line when the run set cannot be read. It errs in both
  directions (two workflow files sharing a display name read as one; a run that
  left no rollup row is invisible), and the second of those was not merely a
  narrowing: a successor GitHub had created but not started leaves NO rollup row,
  so the watcher reported a fossil as a failed check while the run that killed it
  was already queued. The watcher's read is METERED rather than free, because it
  polls for a day and a fossil stays in the rollup forever: at most one read per
  POLL, none at all on a poll carrying no cancelled or failed row, and none
  once every fossil on the head is forgiven — forgiveness never reverses, so a
  settled head is never asked again, and a fossil the head grows later re-opens
  it exactly once. The per-poll ceiling is reached only while some fossil
  lineage stays unforgiven, which normally ends the watch on the same poll; the
  case that runs it for a day is a genuinely cancelled or failed fossil that the
  loop acknowledged with `--ack-standing` when it started the watch again,
  and spending one read a poll there is what still notices a run that forgives it. It is made with the
  ambient `gh` credential of the machine the watch runs on rather than the
  gate's `GATE_TOKEN`, because the watcher REPORTS and merges nothing — an
  unreadable run set costs it the degradation above, never a merge. The gate's
  key, the one a merge rests on, is unchanged.
- **That forgiveness is a relaxation of JUDGEMENT, not a claim made to GitHub —
  so the merge path repaints what the gate forgave**. The
  gate judges every row and forgives a cancelled one with a green sibling.
  GitHub's required-check evaluation makes the opposite reduction — one row per
  context NAME and emitting WORKFLOW, and that row is the one in the workflow's
  **newest check suite** carrying the name, not the highest run id, check-run
  id or completion time — and reads a cancelled row as not-green. That it
  wants every workflow's row green is observed in one refused merge and
  otherwise inferred (ADR-0078). The suite order is the measured one: on the
  2026-09-20 stack (#4331–#4333) only it reproduces GitHub's `2 of 9 required
status checks are cancelled` (run-id order gives 5, check-run-id and
  completion-time order give 0), and the count is the FIRST layer the stack
  merge judges bottom-up, so a rejection's number describes one layer, not the
  stack. That stack fixes the ORDER and says nothing about the pairing with the
  workflow: on #4331, the layer the count describes, no required name was
  emitted by two workflows whose newest rows disagreed, so the count is 2 with
  or without the pairing (on #4332 the two readings part — 3 by name alone, 4
  with `check` counted per workflow — but GitHub reported no count for that
  layer). The pairing rests on GitHub's own record of a refused merge, kept
  with what was observed and what is inferred in ADR-0078, which holds the rule for the
  required-context set. Both are right about their own question and neither can move:
  name-deduping the gate would delete the no-shadow invariant above (several
  workflows can publish a job of one name, as four once did with `check`) and would land
  looser than the server, which keeps a row per workflow, and GitHub's
  reduction is not ours to change. What that leaves is a stack every tool calls
  ready and a server-side merge that keeps refusing it — `3 of 4 required
status checks are cancelled.`, three times, with no failing check and no
  re-review to explain it. Six layers waited for a maintainer to request
  24 reruns by hand. The disagreement is therefore closed on the WORLD, not on the
  verdict: `packages/harness/src/automerge-stack.mjs` (ADR-0150), when a merge rejection's
  wording names a cancelled REQUIRED check, prints a manual `gh run rerun`
  recipe unconditionally and re-runs the forgiven fossils once, so the row
  GitHub reads becomes the green attempt. `automerge-gate.mjs` is not touched —
  no verdict changes anywhere. The pull-request watcher (`packages/harness/src/watch-pr.mjs`)
  names the same state from the other side: a sibling layer whose only blemish
  is a forgiven cancelled row under a required name is reported as `held … —
#<layer> cancelled required row on #<layer>: <name>` on the sibling-hold
  cadence, never as `no change` (it read the base branch's required set once,
  and reports nothing of this kind when that read fails — it merges nothing, so
  the fail-open direction costs the old silence).
  The repaint set is the smallest one that can explain the rejection, its rule
  lives in `packages/harness/src/repaint-cancelled.mjs`, and every fence fails CLOSED: an
  unreadable input repaints NOTHING and leaves the recipe standing.
  - Only rows whose NAME is a required context of the branch being merged into
    (read from `repos/{repo}/rules/branches/{branch}`) — a cancelled row GitHub
    does not require can never be the cause of the rejection.
  - Only rows the supersession above already forgave, decided by calling that
    same shared module ONE HEAD SHA AT A TIME, as the gate applies it: a
    cancelled row with no green sibling is one whose content nobody has watched
    pass, and it must keep blocking. Pooling a stack's heads would let a green
    run on one layer's commit forgive a fossil on another's — a second, looser
    copy of the rule this decision requires to have exactly one.
  - Never a workflow whose source spells `claude-approved`. `claude-review.yml`
    strips the label at the top of its job, so re-running it would destroy the
    approval the merge condition reads. The exclusion is DERIVED by scanning
    `.github/workflows/` rather than spelled by name, so a future workflow that
    writes the label is excluded the day it reaches `main`.
  - Only `run_attempt === 1`, and never at all above 50 candidate runs — the cap
    declines the whole pass rather than truncating to a prefix, because a head
    that cancelled dozens of required runs is a state this rule did not model. A
    repainted run becomes attempt 2 and is never repainted again, which is the
    single fence that stops the scheduled cron backstop from re-firing forever
    on one head SHA.
  - Only a fossil in the NEWEST check suite of its name and workflow on that
    head — the row GitHub reads (ADR-0078). A cancelled row shadowed by a newer green suite of
    the same name and workflow is never the rejection's cause, so re-running it
    spends a CI round on nothing; another workflow's newer green row of the
    name shadows nothing, because on the rule ADR-0078 records GitHub reads
    that workflow's row as well as this one. A row whose workflow cannot be
    read from its suite is ranked against every row of its name, the narrower
    reading. Of the fence's measurement: of the twelve runs a hand re-ran on
    2026-09-20, five moved GitHub's verdict and seven did not. The driver hands
    the rule EVERY check-run row of the head for this, not only the cancelled
    ones, and each excluded row is logged as `not-newest-suite`. Because the
    order was measured on one stack, the fence carries an insurance: when it
    selects nothing on a head where some run already sits at attempt 2 — this
    mechanism (or a hand) fired once and the merge is still refused — the
    attempt-1 rows it excluded are repainted after all, and the log says so.
    A wrong order then costs one extra round instead of a wedge, and the attempt
    fence still bounds a head at two rounds.
  - Re-evaluation is left to the existing `workflow_run` trigger and that cron
    rather than waited on in process, which would hold one pull request for a
    whole extra CI round on top of the 900-second poll budget. Correctness never
    rests on the re-trigger, because the cron bounds it.
  - The driver's exit code says whether the refusal was answered.
    When the repaint chose at least one run and every `gh run rerun` went
    through, `automerge-stack.mjs` exits 5 instead of 4, after the same
    `FAILED:` line, recipe, per-row reasons and per-run lines as before; the
    loop's reading of that code is the entry on the stack refusal below. No
    target (a read that stopped the pass, the cap, no forgiven row) or a single
    failed re-run is exit 4, as before.
  - The re-runs are fired with the ambient merge token the script already holds and NOT
    by granting `actions: write` to a workflow token — that permission also
    deletes runs and their logs, refused here for the same reason as in the entry
    below. **The merge token therefore has to carry Actions write itself** (the
    maintainer's ruling of 2026-09-20), and `automerge.yml` asks for it when it mints
    the token. `gh run rerun` reads the run before
    it posts, and a token without the permission dies on that read with an HTTP 403
    — which is what every one
    of the twelve re-runs did under the PAT of 2026-09-20, the first real rejection since this
    repaint merged on 2026-08-22 (zero of the hundred Auto-merge failures in
    between had reached it). A failed re-run is logged per target with gh's own
    stderr reason on the same line and degrades to the recipe, which a human
    runs with a token that can. The EVIDENCE reads split the other way and run
    under the gate's `GITHUB_TOKEN`, not the merge token: that one holds no
    Checks permission, which is the premise this whole decision
    already rests on, so a repaint that inherited the merge token would read
    nothing, decline every target, and shrink the pass to a recipe with no run
    ids in it. That failure is silent and permanent, so the token is pinned by a
    test rather than by a comment. No `permissions:` block changes —
    `checks: read` and `actions: read` are already granted above.
  - Whether the token holds the permission needs no separate measurement. The mint
    step asks for Actions by name, and GitHub refuses to mint a token with a
    permission that the App does not hold, so an App that loses it turns every
    run of the workflow red at that step. A re-run made with the App's token has not
    been seen yet.

- **A `failure` row is forgiven only by a LATER `success` run of its own
  workflow, never order-agnostically and never by a workflow allowlist**. The 2026-08-15 ruling held that such a row
  was never to be forgiven and the exception never widened to cover one: the
  cancelled exception rests on a cancelled run carrying no failure
  evidence that ordering could hide, a failure row carries exactly that
  evidence, and forgiving one because a green SIBLING exists would replace "a
  green row never shadows a red one" with "a green row may shadow a red one
  from these workflows" — a per-workflow trust list the gate cannot verify. Its
  answer was to make the red row recoverable (a re-run re-judges it) rather
  than excuse it. The revised rule requires evidence from a later run. The same
  workflow must pass on the same head after the failure. The gate verifies
  the order of the two runs. The ordering the 2026-08-15 ruling feared
  would hide failure evidence is exactly what the arm enforces: a green run
  from before the failure still forgives nothing.
- **A check that judges mutable pull-request metadata reads that metadata at
  run time, never from the frozen event payload**. This is the
  corollary that makes the rule above survivable. Because the gate judges every
  row on the head SHA, the general recovery for a red row is to re-run it — and
  that recovery works for every check except one that re-reads a payload
  captured when the run was queued. Such a check re-reaches its old verdict
  forever, so a title fixed with `gh pr edit` left a row that could only be
  cleared by moving the head SHA (measured on #2341: ~30 minutes; 6 of 41
  recent SHAs carried both a red and a green `commitlint` row). Payload reads
  of IMMUTABLE fields — a PR's number — are unaffected.
  `.github/workflows/pr-title.yml` reads the title through the API under
  `pull-requests: read`, so a re-run, or the fresh run that
  `gh pr edit --title` starts on `edited`, judges the corrected title on the
  current head without a new commit.
  A read that fails takes the job down with it, so the check still fails
  closed; publishing the verdict as a commit status instead — where the newest
  write per context wins — was rejected because a fork PR's token cannot write
  one, which would fail OPEN.
- **Commit statuses are judged except the ephemeral deploy previews**
  . Railway's pull-request preview deploy is the commit-status
  producer besides the approval (`claude-approved`, judged like any status),
  writing the contexts `matchwire-dev - <service>`; the
  gate drops that prefix from the merge decision and rolls up what remains,
  where an empty remainder counts as success exactly as an empty list always
  did. Every other producer still blocks on `failure`, `error`, or `pending`,
  and a state the rollup does not recognise blocks too, so the fail-closed
  stance is untouched for everything this repository controls. What justifies
  the carve-out is the object of the judgment: the preview grades an EPHEMERAL
  ENVIRONMENT, not the diff. `main`'s ruleset requires `cla`, `db-int`,
  `check` and the other CI contexts, and has never included Railway — so a red
  preview left GitHub itself reporting `MERGEABLE` while this gate alone
  refused, measured on #2490, whose preview Postgres was cloned with zero
  credentials and took a whole stack down with it. The signal that carve-out
  costs is real and is named under Consequences.
- **That exclusion also has exactly one implementation**
  (`packages/harness/src/deploy-preview.mjs`), for the same reason supersession does and
  after the same failure: the gate stopped judging previews while the Gate 2
  watcher went on reading a red one as a failed check. The two implementations of supersession had
  drifted the same way. The module takes an OPAQUE CONTEXT NAME and each
  caller adapts its payload — REST's `status.context` for the gate, the GraphQL
  rollup's `StatusContext.context` for the watcher. Unlike the lineage keys,
  these two are equally faithful, because both payloads spell one string
  identically; there is therefore no weaker-key allowance here, and neither
  caller may loosen the match to compensate for a shape it does not have. What
  each caller DOES with a preview stays its own: the gate drops it from the
  combined-status roll-up, the watcher from the rows feeding `check FAILED` and
  the stall detector.
- **The watcher's exclusion reaches `mergeStateStatus`, and admitting
  `UNSTABLE` there is conditional**. Excluding the rows alone would
  have changed nothing for the stall, because GitHub's own roll-up counts the
  previews the gate ignores: #2490 read `MERGEABLE` + `UNSTABLE` with 25/25
  check-runs green and three previews red, so a detector testing for `CLEAN`
  alone stays silent on exactly the pull requests this gate now merges. The
  watcher therefore admits `UNSTABLE`, but only while a non-green preview
  EXPLAINS it and every judged row is green. Both halves of that guard carry
  weight: an `UNSTABLE` left by a red non-required check run is one the gate itself would refuse, and it keeps refusing here,
  as do `BLOCKED`, `DIRTY`, and `BEHIND`. This is a deliberate widening of a
  report the orchestrator merges on, and the widening is bounded by the
  watcher having judged every row it did not exclude.
- **The gate judges the rows that exist; a required context with NO row is
  the ruleset's to stop and the watcher's to name**. Every verdict
  above — `GREEN_CONCLUSIONS`, supersession, the zero-judged-rows floor — is a
  claim about check runs the head carries. A head whose required fan-in job
  was never created therefore passes here, and the stack merge that follows is
  refused by the ruleset. The gate does not learn the required set:
  the ruleset enforces it on every merge whatever this gate says, so a copy
  here could add no safety, only a second place for the set to be wrong.
  Naming the missing context is `packages/harness/src/watch-pr.mjs`'s
  `required check missing` event (ADR-0087), and the recovery — re-running
  the whole run once — is the attending loop's (`DELIVERY.md` Gate 2).
- **Green rows and green statuses are a green head; the gate does not wait for
  every workflow run to show its rows**. A re-run takes that workflow's rows off the head's list for
  seconds, minutes during an incident, and the gate answered `green` twice on
  PR 6836 in that window. The ruleset refused both merges, for a required row
  that was not green, and it refuses every merge whose required row is not
  green whatever the gate says, so the wait added no safety on a required
  row. On a non-required row the window can let a merge through a red that is
  not yet visible again; that is the cost this record accepts, beside the
  reads the rule made on every green head (`/actions/runs?head_sha=` and one
  job count per rowless run) and the watcher's wait before a line that asks a
  hand to merge. The watcher prints its lines off the rollup it reads, and
  the stack driver it names passes the gate per layer.

  The window is not a rare race, and the ruleset is no stop inside it for a
  row it does not require. A re-run of the failed jobs is asked for
  when the run ends, and the end of the run is what starts `Auto-merge`, so
  the gate reads in the window whenever the only red row of an approved head
  is re-run: on PR 7777 the re-run of a red `vrt` started nine seconds after
  the first attempt ended, the gate read the list two seconds later, and the
  pull request merged with `vrt` red. The re-run takes the rows of the jobs
  that succeeded off the list as well, and GitHub puts those back, still
  green: within eleven seconds in the trial below, and before the merge on
  PR 7777, so a required row that had succeeded did not hold that merge.
  The rule that follows: a row whose red must never reach `main` sits under a
  required context. `vrt` sits under `check`, whose fan-in waits for it
  (ADR-0227), so a red `vrt` is a red `check`, and a re-run of `vrt` runs
  `check` again. A planted pull request with a red `vrt` read
  `mergeable_state` `blocked` in each of 46 readings over the 92 seconds
  after its re-run, the first of them one second after it, when the list
  held no row of the workflow and the gate found no red row but the hold's;
  `check` had no row in any of those readings, because the fan-in waits for
  `vrt`. A head whose `vrt`
  alone is red and whose `check` is green reads `unstable` (PR 7481), which
  GitHub merges. The rows that stay outside the required set keep the
  accepted cost above.

- **No workflow re-derives greenness of its own**. Every workflow that
  gates on greenness asks this one: the stack driver that `automerge.yml` starts
  calls `packages/harness/src/automerge-gate.mjs` and acts on nothing but its exit code, and
  the AI advisory on major updates did the same until it retired on 2026-12-13 (0008).
  The gate names a head and no pull request, and judges rows alone: the stack driver calls it for each layer and admits each
  layer's receipt itself, once, after it reads the layer list again (0087), and
  a reader that judges a head no review touched calls it too (whoever carries
  an update pull request, 0209). The advisory spent seven
  weeks proving why. It carried a `gh pr checks --json bucket`
  rollup in shell — byte-identical to a line we had already removed from
  `automerge.yml` — under `GITHUB_TOKEN`, whose GraphQL rollup that query returns
  EMPTY for. Its emptiness test therefore skipped every candidate on every run,
  so no major dependency update has ever been auto-merged, and 200 runs of the
  workflow show zero judgments to contradict that reading. A judgment that cannot
  be reached is worse than a wrong one: it fails silently, and the deploy-preview
  exclusion it also lacked was only the second-order defect. The permissions a
  caller must grant follow from the gate's endpoints, not from the caller's own
  needs — `checks: read`, `statuses: read`, and `actions: read` — and a missing
  one is the same silent skip wearing a different mask, which is why the set is
  derived from the gate's source in a test rather than restated by hand.
- Every input row and count is logged before the verdict so a merge can be
  reconstructed from the run log — including, for every cancelled row that is
  **not** forgiven, a one-line reason (unresolvable lineage with the suite
  id, or no green sibling with the workflow id), so a blocked supersession is
  never silent.
- **The loop that finds the stacks is a tested script too**.
  `packages/harness/src/automerge-loop.mjs` reads the open pull requests against
  the default branch once and starts the stack driver for each non-draft row that
  carries a `stack`. That row is the stack's bottom, because it targets the
  default branch. A row in no stack costs nothing more than its place in the
  list. A row whose `stack` cannot be read is an `::error::` and a failure: taken
  for "no stack", it would leave a stack waiting with nothing said.
  `PR_LIST_LIMIT` is 100 because that is the largest page the pull request list
  serves, the largest window that still costs one round trip; a window
  that fills up is a `::warning::` rather than an error, since nothing is
  mis-merged and the overflow waits one cron interval. Failures accumulate and
  land on the run's exit status at the end (ADR-0115: a failed action is never a
  silent skip), so one stack's refusal never strands the other ready stacks until
  the next trigger. A list that cannot be read is an `::error::` and exit 1, never
  an empty list and a green run.
- **One stack refusal is not a failure: a cancelled required check the
  repaint answered in full**. Before this rule the stack
  driver's repaint was advisory and the run was red whatever it did. From
  2026-10-03 to 2026-12-11 the red runs of this workflow (2,000, every log
  read) held five that reached the repaint, and in all five it chose one to
  four runs, every re-run went through, the log already said `the next
automerge trigger re-evaluates`, and a later run of the rail merged the
  stack with no hand, 41 seconds to about seven hours later. The red run
  announced a repair that had already happened, filled the round-opening read
  of red runs (ADR-0262) and opened an issue each time, though the rail was not
  broken. So when `automerge-stack.mjs` exits 5,
  the loop counts no failure for that pull request and prints one `::notice::`
  — the stack, its bottom pull request, that GitHub refused it for a
  cancelled required check, that the driver re-ran every run it chose, and
  that the next trigger re-evaluates — and goes on to the next stack.
  Everything else stays the failure it was: a repaint that chose nothing,
  stopped on a read, hit the cap or lost one of its re-runs, and every other
  refusal except the one in the next entry. The repeat is bounded by the fences that were already there: a
  re-run moves its run to attempt 2, which the rule never chooses again, so a
  second refusal on the same head can choose only what the insurance widens to,
  and a third finds nothing and is red. One head yields at most two such
  notices before a red run says what the repaint could not fix. What this
  changes is the colour of a run and its annotation: the gate, the
  forgiveness rule, the target set and the merge are untouched, and no read or
  write is added.
- **A stack that waits for a review conversation is no failure either, and it is
  held before its gates**. `main` requires every review conversation to be
  resolved (`required_review_thread_resolution`), and GitHub refuses the merge
  of a stack while one is open. On 2027-01-01, between 06:01 and 08:22 UTC, 47
  runs ended red on such a refusal of one stack. Nothing was broken, and each
  run judged all four layers again before it was refused. So once every layer
  has passed the label, draft and head checks, `automerge-stack.mjs` reads the
  review threads of all open layers in one GraphQL request
  (`packages/harness/src/open-conversations.ts`). Every unresolved thread counts,
  an outdated one too. With none open it goes on and reads nothing more. With one
  open it reads the rules of the branch that the bottom layer targets. If a
  `pull_request` rule there requires resolution, the driver prints one
  `::notice::` with the stack, the pull requests and how many conversations each
  has open, and exits 1, which the loop already counts as "not ready". If no
  rule requires it, the driver goes on.
  A conversation can also be opened after that read. When the whole refusal is
  `A conversation must be resolved before this pull request can be merged.`, the
  driver reads the threads again. It ends with the same notice if one is open,
  and with exit 4 if none is. When GitHub names another reason beside that
  sentence, the run is red, because the other reason can be a real failure.
- **A read GitHub transiently failed to answer is read again, and one still
  unanswered is a red run**. Every read from the candidate list up
  to the merge — the loop's list, every read of the gate, the review admission
  except the download of its receipt, and the stack driver's bottom pull request,
  open list, review conversations, branch rules and layer commits — goes
  through the bounded reader (`packages/harness/src/github-read.ts`), whose
  `transient` is the one definition of a failure worth reading again: a 5xx, or no
  response at all. The receipt's zip download (`packages/harness/src/review-receipt.ts`)
  asks again on its own instead: on each of its two hosts, GitHub's
  API and the artifact storage it redirects to, a request that rejects before
  any response gets one fresh request to the same URL, within the download's
  single fifteen-second limit. A response of any status, a timeout or a body
  cut short is not asked again, and an API request still unanswered after its
  second try is the same transient failure and the same red run.
  The loop's list is one REST read of `repos/{repo}/pulls` under the merge token,
  whose quota every repository of the App's installation shares.
  Such a read is repeated at most twice, after pauses of two and five seconds
  (`packages/harness/src/read-retry.ts`), and every pause of one run — the
  loop and the gate and stack-driver processes it starts — is drawn from one
  sixty-second budget: once it is spent a transient failure is not retried at
  all, so retrying never adds more than a minute of waiting to a run — a
  minute every other stack spends behind it, one run at a time (above). The
  budget bounds the pauses, not the attempts — a read that hangs is cut by the
  reader itself after thirty seconds, and that silence is a transient failure
  like any other. A read still unanswered after that fails its stack: the gate
  and the stack driver exit 3 instead of their quiet 1, and the loop names the
  stack and the read in an `::error::`, goes on to the other stacks, and exits 1
  at the end. A quiet skip in a green run would leave an approved, green stack
  waiting for the sweep with nothing red to say so. A 4xx, a count that disagrees
  and a malformed payload stay the quiet skip, because those are answers about the
  request and reading again does not change them. The review conversations and the
  branch rules are the exception: any failure of these two reads is exit 3. If the
  merge token lacked a permission for them, a quiet skip would hold every stack on
  green runs, and nobody would be told. An exhausted quota is not
  retried here either; it has its own rule (below). A refused write is
  never written again — not the stack merge submit, not the repaint's re-run: it
  carries GitHub's own sentence, and that sentence is the evidence.
- **An exhausted quota at the list is waited out when its reset is near, and is
  a red run when it is not**. The list is a REST read under the merge
  token. The bounded reader tells an exhausted quota apart by the response's headers
  (`quotaExhausted` in `github-read.ts`, beside `transient`) and carries the
  time it may be read again. When that time is known and no more than five
  minutes away, the loop prints one `::notice::` naming the reset and the
  seconds, waits until two seconds past the reset — the runner's clock and
  GitHub's need not agree — and reads the list once more; the run then goes on as
  if nothing had happened, and is green with the notice as its annotation. While
  it waits it reads nothing, `/rate_limit` included (the watcher's rule,
  ADR-0087). The wait happens once per run, is not drawn from the sixty-second
  pause budget and is not written to its ledger. Waiting is safe where the
  5xx pauses had to be bounded to a minute, because with that quota at
  zero no run can read the list: the runs queued behind this one (above) would
  have stopped on the same answer, so no stack loses a merge to the wait. Five
  minutes is what the job's ten-minute limit leaves after the start-up, one
  sweep, the pause budget and a stack merge's poll.
  A quota that cannot be waited out — the reset is unknown, it is more than
  five minutes away, or the quota is still exhausted after the one wait — is one
  `::error::` and exit 1: `automerge: candidate list unreadable: GitHub quota
exhausted; retry no earlier than <time>` followed by the reason it was not
  waited. A quota that runs out after the list is not waited out: the stack driver's own
  reads are under the same token, so it exits 3, and the loop names each stack it
  left unread and ends red. The gate and the review admission read under
  `GITHUB_TOKEN`, whose spent quota is their quiet "not ready". The red run
  announces that the rail has been held for longer than a wait
  covers, and the next trigger or the sweep picks the stacks up. The evidence: on
  2026-11-26 the quota ran out at 23:26:34Z and reset at 23:29:53Z, and three runs
  each ended red on the list with 172, 151 and at least 21 seconds left to the
  reset. Eight days earlier sixteen runs had ended on the same line within twenty
  minutes.

The ruleset remains the security boundary: it blocks a push of a commit that is
in no pull request, force pushes, branch deletion, and red-check merges
(ADR-0078 says what it counts as a pull request's merge). Automerge never weakens or
bypasses it.

## Alternatives considered

- **Use the merge token for check reads too** — the App would need one more
  permission, and a token without it is refused by the Checks API, which could be
  mistaken for an empty, green result.
- **Merge with the maintainer's PAT** — the way until 2026-12-24. It expires on a
  date, and every merge stops on that day, the repair's included. It also shares
  the quota of the maintainer's own `gh`.
- **Withhold the approval when the App's token cannot be minted** — the job would
  stop at the red step, and no reviewed pull request could be merged by anyone,
  because the ruleset takes the approval from the approval App alone (ADR-0004).
- **Use `GITHUB_TOKEN` for the merge write** — the merge succeeds but the
  resulting push does not trigger release and other push workflows.
- **Keep the approval out of the required checks, so that one maintainer can
  override an AI mistake** — the maintainer declined that override
  (2026-12-12): a standing bypass is the gap the ruleset exists to close, and
  an AI false positive is answered on the pull request instead. The approval
  is therefore a commit status the ruleset can require.
- **A formal approving review from a bot** — a bot approval does not provide
  the intended human-review semantics (ADR-0004). The label and the status
  carry the verdict instead.
- **Put all judgment in workflow shell** — hides error handling and pagination
  behavior in an untested YAML fragment. A script gives one tested decision
  function shared with diagnostics.
- **Keep the loop in workflow shell and guard it with a test that reads the
  YAML** (the retired `automerge-workflow.test.mjs`) — retired by ADR-0220:
  the routing lives in `packages/harness/src/automerge-loop.mjs` under `node --test`, and
  the workflow file is held by zizmor, actionlint and review.
- **Keep the sweep merging pull requests in no stack beside GitHub's
  auto-merge** — a second path for a pull request on which auto-merge
  could not be turned on. But two paths would race for every other one, and a
  merge the sweep writes itself needs its own reading of each refusal: another
  merge under way, a gateway that answers late, a conflict, a required check with
  no row and a workflow file both sides changed. The watcher already reports the
  pull request that stays open.
- **Start a run only for a completion that can change a merge decision**
  — filtering `workflow_run` by conclusion, or the job by an `if:`.
  A cancelled completion CAN be the last one on a head: the gate forgives a
  cancelled row when a green sibling run of the same workflow exists, in
  either order, so when the green run finishes first and its duplicate is
  cancelled afterwards the head's last completion is `cancelled`, and the
  repaint of a stack rejected for a cancelled required row is re-evaluated
  from the same starts. Once the runs are folded the filter would save almost
  nothing, and as a job `if:` it would be wrong: a skipped run still replaces
  the run waiting in the group.
- **Fold with `cancel-in-progress: true`** — a new start would cut
  the run in flight partway through its merges, or while it polls a stack
  merge it has already submitted.
- **Fold at the job instead of the workflow** — the same folding,
  with every waiting run already holding a job.
- **Keep a stack refusal the repaint answered in full red** — no
  code changes, but the red run carries nothing the log does not already say,
  and on every measured one the rail merged the stack with no hand.
- **Repaint before submitting the stack merge** — no refusal at all,
  but it reads the rules, every layer's rows and its run list on every stack
  attempt instead of only after a refusal, on the quota whose exhaustion is
  the largest cause of red runs here, and a wrong newest-suite guess
  still falls back to the refusal.
- **Look for open conversations after the gates, or only after a refusal** —
  every run would judge all the layers again while the stack waits, which spends
  the quota of reads for nothing.
- **Hold a stack for an open conversation whatever the branch requires** —
  other repositories run this driver, and an open conversation would start to
  block merges that their rules allow.
- **Read classic branch protection for the requirement too** — the rules
  endpoint is documented for rulesets alone. Where classic protection requires
  resolution, the refusal still ends in the notice, after the layers were judged.
- **Count a refusal that names a conversation and another reason as the same
  wait** — the notice would hide the other reason.
- **Leave outdated threads out** — GitHub's documentation asks for all
  conversations to be resolved and names no exception. If GitHub did ignore
  them, counting them costs a wait with a visible notice and never a wrong merge.
- **Count a repaint that lost some of its re-runs as answered** — a
  run left cancelled keeps the stack refused, so the notice would announce a
  repair that did not happen.
- **Have the job start itself again when a read stays unanswered**
  — needs `actions: write` on the token, which this decision refuses for the
  repaint already. The red run is the announcement, and the next trigger or the
  sweep is the retry.
- **Rely on automation without a server-side ruleset** — leaves direct pushes
  and manual red-check merges possible. ADR-0078 provides the hard boundary.
- **Widen supersession to failure rows for payload-derived checks**
  — needs a workflow allowlist the gate cannot verify, and inverts the
  "a green row never shadows a red one" rule that the whole gate rests on. It
  also only masks the symptom: the check would still be judging stale input.
  Still rejected in that form. The current rule differs on both counts.
  It compares the order of runs within one workflow. Each check reads live
  input, so a later success reflects a fresh evaluation. An order-agnostic
  failure arm ("any green sibling forgives a failure") was rejected again for
  the reason above: it would hide a newer red behind an older green.
- **Publish the title verdict as a commit status rather than a check run**
  — statuses are last-write-wins per context, so a new run would
  overwrite the old red one. Rejected: a fork PR's `GITHUB_TOKEN` is read-only
  and cannot write a status, so the check would fail OPEN — fatal for a
  fail-closed gate — and a green check run beside a red status splits the
  signal.
- **Let the failing job conclude `cancelled` so the existing exception
  forgives it** — disguises a failure as a cancellation and destroys
  the "a cancelled run carries no failure evidence" premise repo-wide.
- **Promote the Railway preview contexts to required ruleset checks**
  — the inverse reading, and it only becomes coherent once preview
  creation is trustworthy. Against today's behaviour it makes every pull
  request permanently red instead of occasionally, which is strictly worse.
- **Stop reading the combined status altogether** — with the only
  producer excluded the read is empty anyway, so the verdict is identical
  today. Rejected because deleting the mechanism also deletes the fail-closed
  reflex toward the NEXT status producer, which would then arrive unjudged.
- **Let the watcher keep its own copy of the exclusion**
  — the predicate is one `startsWith` and duplicating it looks cheap. When we kept two copies of the supersession rule, the files diverged
  as soon as one side changed.
- **Mirror the row exclusion and leave the stall detector on `CLEAN`**
  — PR #2490 reads `UNSTABLE` precisely because a preview is red, so the
  stall would stay silent on the pull requests the ADR names, and the edit
  would look like a fix while behaving like a no-op.
- **Admit any `UNSTABLE` once every judged row is green**
  — simpler than requiring a non-green preview to explain it, and measurably
  wrong in the fail-open direction: it would hand out a merge recipe for a
  pull request whose `UNSTABLE` this watcher cannot see the cause of.
- **Have the watcher call `automerge-gate.mjs` rather than classify rows
  itself** — one implementation of the whole verdict, not
  just the predicate. Rejected on the watcher's budget and permissions: the
  gate makes several REST calls per invocation, needs the Checks API, and this
  process polls one pull request for up to a day.
- **Match the five measured contexts exactly instead of the prefix**
  — stricter, but it fails in the expensive direction: adding a dev
  service would make an unknown status block every open pull request. The
  prefix is the dev project's own boundary, and an identity pin over the five
  measured contexts plus two near-misses keeps it from silently widening.
- **Name-dedupe the gate so it agrees with GitHub's evaluation** —
  the direct way to end the disagreement, and it deletes the invariant the whole
  gate rests on. When several workflows publish a job of one name, keeping
  only the latest row per name lets a green row shadow a red same-named one from
  another workflow — a reduction further than GitHub's own, which keeps one row
  per workflow (ADR-0078). The reduction we can safely change is GitHub's INPUT, not the
  gate's judgment.
- **Print the manual re-run recipe and stop there** — the floor, and
  it is kept unconditionally: the recipe prints before any automatic re-run and
  survives every fence that could not be built. Rejected only as the WHOLE
  answer. One stack needed 24 manual commands across six layers.
- **Wait in-process for the re-runs and re-submit the merge** — the
  complete form of the issue's proposal. Rejected: a whole CI round on top of the
  900-second poll budget, with the job holding one pull request throughout, to
  buy something two existing triggers already provide (`workflow_run` on the
  repainted run, and the cron backstop above).
- **Fix the collision at the source — rename the four `check` jobs**
  — rejected; the adjudication and its four reasons live in ADR-0078, which holds the rule for
  the required-context set. The reason that belongs here is the one about this
  gate: the rename removes no rejection, because one cancelled `ci.yml` run
  alone turns three required contexts cancelled with no name collision involved.
- **Stop the drift gates from cancelling their own runs** — adopted,
  and it is the source repair this gate's supersession was always a downstream
  patch for. Three of the four workflows then emitting `check` were cheap drift
  gates whose `concurrency` group bought no useful cancellation at all, so they
  stopped declaring one (ADR-0189). They are now steps of `ci.yml`'s
  lanes and emit no row of their own. What remains is `ci.yml` and `e2e.yml`, which
  keep cancelling a pull request's superseded runs as a spend decision — so
  the repainting below stays, with a smaller population to repaint.
- **Re-run the release pull request's red runs once from the sweep** — built
  while the release head ran every lane, and removed with the lanes that made
  it worth having (ADR-0041): the five runs it turned green over 2026-11-25 to
  2026-12-02 were `e2e` and `db-int-backend`, and of the lanes that still run
  there only `supply-chain` was red, on its second attempt too, which kept the
  sweep red. A red on the head that a re-run would turn — one `check-tests`
  download in the 37 heads before that week — waits for the next releasable
  merge, unannounced.
- **Lengthen the watcher's wait and keep waking the loop when a pull request
  turns ready** — no hand in the kept transcripts followed the
  stall line, so the wait alone removes none of them; the wake is what they
  followed.
- **Only tell the loop not to merge on that wake** — no code, but
  the wake stays, one per merge with nothing to decide (29 in the day of
  kept transcripts), and the same sentence was already read both ways.
- **Have the watcher read the `Auto-merge` runs and stay quiet while one is
  queued or running** — about 4,100 runs in 3.6 days, one every 75
  seconds, so at busy hours one is always queued and a rail that keeps
  skipping the pull request would never be reported; telling those apart
  needs the workflow's name, which differs per consumer repository.
- **Five polls** — 120 to 150 seconds clears every measured pull request in no stack but the quota wait's two and overlaps three of the five stacks (122, 129 and 139 seconds).
- **One wait for every pull request, stacked or not** — one
  constant, but at seven polls the report overtook the rail on one stack of
  two in eight (183 seconds), one stack of three in two (226) and the stack of
  four; thirteen polls cover the stack of four and report a stalled pull
  request in no stack three minutes later, where 110 such landings took at
  most 79 seconds.
- **One longer constant for stacks** — no formula, but any one
  number waits too long on a stack of two or too little on a stack of five.
- **Leave Workflows out of the merge token** — a leaked token could then rewrite
  no workflow file. But GitHub refuses a merge that has to write a workflow file
  that neither side holds, a case seen twice in eleven weeks under the PAT, and
  such a pull request waits for a hand. The price is what a leaked token could do
  until the job ends and revokes it: `main` still takes no commit that is in no
  pull request and no head that is not green (ADR-0078),
  but the token could tag a commit whose workflow files it wrote (ADR-0041), or
  push a branch whose new workflow reads every secret that no environment
  restricts (ADR-0209). The organization's owner created the App with this
  permission, and both jobs ask for it. So no
  dependency code runs in these jobs before the token is minted, except the pinned
  actions that check out and set up the tools, and an install without scripts.
- **End a run that hit an exhausted quota green, with the reason on a line**
  — the last trigger to hit it would leave approved, green stacks
  waiting for the next completion or the sweep with nothing red to
  say so. The same risk led us to reject silent handling of a 5xx.
- **Wait for the reset however far away it is** — up to an hour of
  one run holding a runner past the job's limit, while nothing red says the
  rail is held.
- **Wait out a quota inside the stack driver too** — the one wait per
  run would have to be shared between processes, for a quota that runs out in the
  few reads after a list that was still answered. The red run names the stacks,
  and the next run waits at its list.
- **Read the list under `GITHUB_TOKEN`** — a quota of its own, away
  from the maintainer's `gh`, but a fifth of the size and shared with every other
  job.
- **Self-heal inside the workflow with `actions: write`** — that
  permission also allows deleting workflow runs and their logs, the very
  artifacts this ADR requires for reconstruction, on a workflow file supplied
  by the PR head. An operator-run helper achieves the same effect with no new
  workflow permission.

## Consequences

- The ordinary green, AI-approved PR merges without human polling, and
  downstream release workflows still run.
- A token/API visibility regression blocks merges rather than converting
  missing evidence into success.
- No one merges past the review once the ruleset requires its status: the
  maintainer is not a bypass actor (ADR-0078), and the only escape is an org
  admin disabling the ruleset, which is audited.
- A red row is cleared either by a LATER success of its own workflow on the
  same head or by re-running it in place, so the gate can stay
  strict about every other red row without wedging pull requests. The
  obligation this puts on new checks is narrow but real: a check whose PASS/FAIL VERDICT depends on mutable
  PR metadata must fetch that metadata at run time, or it is a latent merge
  stall no matter how correct its verdict. The scope is deliberately the
  verdict, not every payload read — a job-level `if:` that skips a job based
  on event metadata is evaluated before any step can run, so it _cannot_ read
  live. A skipped job reports a `skipped` row, which this gate counts as green;
  workflows that use such conditions must subscribe to the events that can
  change the condition. Required jobs cannot use this exemption (ADR-0078).
- A pull request whose head predates this change still runs the old workflow
  file on a re-run (a `pull_request` run takes the workflow from the PR head),
  so its stale red rows clear the old way — by moving the head SHA — until it
  rebases.
- The re-run recovery used to trade a `failure` row for a `cancelled` one:
  the re-run and the edit-triggered run shared a `cancel-in-progress` group,
  so one of them was cancelled by design, which this gate survived only
  because it forgives a cancelled row with a green sibling. `pr-title.yml`
  now runs without a concurrency group (ADR-0189), so both runs finish, each
  judging the title it read at run time, and the recovery leaves no
  cancelled row. The group's purpose, a stale title's red not outliving a
  fix, now rests on that run-time read and on the ordered arm above: the
  only red left is one whose read fell in the one to three seconds before its
  verdict while the title changed, and the edit's own run, a later `success`
  of the same workflow on the same head, forgives it. The
  recovery therefore leaves nothing that could wedge `commitlint`, which the
  ruleset requires.
- **Excluding the deploy previews gives up the only pull-request-lane signal
  that watched a container start**, and this entry exists to name
  that loss rather than to wave it past. A pull request that genuinely
  breaks startup — a bad `startCommand` in `railway/*.json`, bad Railway-side
  variable wiring, a failing `preDeployCommand` — now merges green. Nothing in
  the pull-request lane takes that job over, and the reason is narrower than
  "CI runs nothing": no lane there ever runs the application's own image.
  `db-int` boots only Postgres service containers,
  `vrt` starts the web app as a bare `pnpm dev` process, and `docker.yml`
  builds the images without ever running one (its `compose-config` job asserts
  only what `compose.yaml` declares). No pull-request lane reads
  `railway/*.json` at all, so `startCommand`, `preDeployCommand`, and the
  Railway-side variables are unexercised there by construction. The surviving
  verification is deferred rather than
  equivalent, and it lives in `deploy-prod.yml`. That workflow triggers on a
  pushed `v*` tag — the release-please release merge — never on a merge to
  `main`, so a startup break stays unobserved for the whole window between the
  two. Within it the coverage splits: `rc-verify` boots the web and backend
  images against an ephemeral migrated Postgres and probes `/`, `/signin`,
  `/api/health`, and `/health` BEFORE any prod mutation, but it does so from
  its own `docker run` line, so it exercises neither `startCommand` nor
  `preDeployCommand` and never boots worker or docs at all. It runs on every
  tag and on a manual run (ADR-0035). The job that does
  observe the real Railway start path — deployment status per service, then
  the public endpoints — is `smoke`, and `needs: promote` puts it AFTER prod's
  schema has been migrated and `production` fast-forwarded, with no automatic
  rollback (ADR-0035). So the residue is a real window with a real blast
  radius, accepted deliberately because the alternative on offer today is a
  permanently red gate. Closing that window requires a separate
  infrastructure check with access to a Railway dev-project token (ADR-0035 keeps `RAILWAY_TOKEN` out of
  this repository, and ADR-0095 already puts this class of post-apply
  reconciliation there).
- **The watcher applies the exclusion too, and what it stops saying it stops
  saying deliberately**. The fork this entry recorded as
  pending is closed: the predicate is shared, and running the watcher against
  #2490 itself shows the three `check FAILED` wakes for red Railway previews
  gone and its failing set empty. The stall arriving in their place is shown
  on that pull request's captured payload rather than against the live
  pull request, which merged before the change shipped. Those wakes are no
  loss to mourn — no lane in this repository can act on a preview, and the
  infrastructure check would need its own Railway credentials — but they were the
  last place a red preview was said out loud in the pull-request lane, so
  every excluded row is now named in the watcher's log with its state, exactly
  as the gate names one before its verdict. What is genuinely spent is a slice
  of fail-closed margin, and it is spent on the second half: an unstacked
  stall's recipe is `gh pr merge`, which does not re-run this gate, so
  admitting `UNSTABLE` widens a report an orchestrator acts on. The bound is
  that the watcher has judged every row it did not exclude, and that a
  non-green preview must account for the `UNSTABLE` — never the value being
  trusted on its own. A stacked stall routes to `automerge-stack.mjs`, which
  calls this gate per layer, so that path keeps the full check.
- **A stack rejected for cancelled required rows now unblocks itself within one
  cron interval**, where before it waited for a human to notice a red
  automerge run and re-run each fossil by hand. The price is one CI round per
  repainted run, spent only after a rejection has already happened, and it is
  bounded by `run_attempt === 1`: the same head SHA is repainted at most once,
  whatever the cron does afterwards. The residue this does NOT close is a repaint
  that is itself cancelled without a push — the fossil then sits at attempt 2 and
  the mechanism declines forever, leaving the recipe and the red run to carry it.
  That is deliberate: one loop fence is readable, two are not. The refusal
  that the repaint answered in full leaves a `::notice::` on a green run
  instead of a red one, so such refusals are counted from the
  notices, and the red run is left to the refusals it could not answer.
- **A stack that waits for a review conversation leaves no red run**. The notice
  on each run names the pull requests. GitHub Actions has no trigger for a resolved
  conversation, so the stack merges on the next completed workflow, on the
  schedule or on a run started by hand.
- **The repaint works only while the merge token carries Actions write**.
  From 2026-08-22 to 2026-09-20 the PAT of that time could not read a run, so the
  repaint had never re-run anything and the merge waited for a hand each time, and
  nothing in the tree showed it. Now `automerge.yml` names the permission, and an
  App without it is a red mint step. A re-run that is still refused costs one log
  line per target, with gh's reason, and the recipe.
- **A pull request in no stack that GitHub does not merge leaves no red run**
  . Auto-merge waits without a word while a required context has no row
  , while the branch conflicts with the default branch, or when it was
  never turned on. The watcher names the missing context, the conflict and the
  stall; without a watcher, the trace is the open pull request and its
  `mergeStateStatus` in the list every round counts. The release pull
  request, which nobody watches, is the exception: the run that lands it ends
  red when its head cannot merge within ten minutes (ADR-0041). One that stays
  open because no green CI run on the default branch came to rebuild it is
  found in that list and by no red run. Nothing in this workflow re-runs the run that owed a missing row.
  Doing so would put one more recovery behind the merge token's Actions permission.
- **A pull request whose workflow change collides with one on the default
  branch needs a merge token with Workflows**. When the pull request and the
  default branch both changed one workflow file, the squash has to write a file
  that neither side holds, and GitHub asks the merge token for that permission.
  The PAT did not have it: #7507 was refused so on 2026-12-15, while #7516
  and #7522, whose squash wrote the head's own file, were merged by the same token
  within the hour. The App's token has it. No such collision has been merged with it
  yet. If one is refused, it merges when its owner brings the branch up to the default
  branch, or by the hand `DELIVERY.md` Gate 2 prescribes after the watcher's
  `automerge stalled`.
- **An attending loop learns of a rail that is not coming two minutes later
  than three polls would tell it**. That happened once in the 139
  landings, and that hand came 601 seconds after the last check.
- Both paths depend on the release App's key and ID in the `release`
  environment: without them no stack merges, every run is red until they are
  back, and auto-merge cannot be turned on for any other pull request, whose review
  and approval go on. Its `auto-merge` job is red inside a run that ends green,
  because the job may not fail the run; the watcher's `automerge stalled` is what
  announces it. A run
  started by hand on any branch but `main` is refused by the environment before
  its first step.
- **A run can take five minutes longer while it waits for a quota**.
  Runs that start while one waits fold behind it as always; a repository that
  consumes this loop without folding its starts has each concurrent run wait for
  itself, which costs runner minutes and nothing else. An exhaustion longer than
  five minutes turns every run red until the last five minutes before the reset.

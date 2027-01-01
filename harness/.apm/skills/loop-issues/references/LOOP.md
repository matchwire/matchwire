# LOOP.md — matchwire backlog execution loop

You are the driver. Take one issue through selection, a draft, approval,
implementation and merge. Verify the result, record it and select the next
issue. Use `loop-issues` to run this procedure. Only `loop-issues --parallel` lets you
own more than one unit at once.

Read ADR numbers in this procedure against the public matchwire ledger.
Read `/name` as a skill invocation (`$name` in Codex). Use `agent-runtime`
for delegation, waits and tracker writes.

## Issue intake

Validate the invocation in the target checkout on entry, handoff,
resume, scheduled starts and changes of target (ADR-0239).

- **Loop.** Require one scope URL or one seed.
  [Resolve a scope](ISSUES.md#resolve-a-scope) says which URLs work and when to
  stop. Keep the filing and grouping options in `loop-issues`. For
  `--file-into`, require the exact value `new-label`.
- **Direct calls.** Only `next` may select without a scope. An untargeted
  `unit` delegates to `next`. Otherwise `unit`, `spec` and `ship-issue`
  require one issue URL or number of this repository. `ship-issue` also
  accepts the exact name of a branch that a maintainer assigned.

[GitHub Issues as the tracker](ISSUES.md) says how to resolve a URL, whose
issues the loop may carry, and how to read or change a state. Reject PR
URLs and URLs of another host or repository. Stop and explain the problem
if that guide is missing or an input is malformed, conflicting or
unsupported. Never turn an invalid target into an omitted one. Check
before scheduled recording, selection, claims, setup or writes.

## Each iteration (one unit)

### 1. Read the current state

Run `just main-sync` first (ADR-0179), then `just progress-compact`.
Read all of `just progress-tail`, `git log --oneline -15` and `AGENTS.md`.
Do not read archives or transcripts to reconstruct the work.

### 2. Select and claim the issue

Resume work you own even at `--max-units 0`. Quality sweeps retain their
ownership of starts and replays. Start a new unit only if the limit allows.

Pass the scope and this run's held issues from Gate 1 to `/next` every
iteration. It decides eligibility. If nothing is ready, follow step 7,
subject to the slot rules in `loop-issues`.

Claim the issue as [Claim a unit](ISSUES.md#claim-a-unit) says. If another
driver holds it, reselect. For a due check, move Todo to In Progress and
dispatch `/unit <issue> check`. It needs no claim and no start, even at zero.

### 3. Assign the draft and build to separate agents

Use two fresh children per unit. Never implement in the driver session.
Use `agent-runtime` to dispatch and exchange messages. On every wake,
handle maintainer messages first and run the four checks in §Liveness,
starting with the work this run owns.

Children use their own worktrees (`/unit` step 3). They must not switch
branches or commit in yours. If one does, restore only changes you can
attribute to that child. Never use `reset --hard`.

Relay an issue filed during a child's work. If it covers what the child
is about to write, the child exits with `verdict: DUPLICATE` (ADR-0180).

#### Draft

Send `/unit <issue> draft` with the claim's branch and record.
The drafter returns the draft paths and a short summary.
When `AGENTS.md` selects an external plan policy, use it on every
handoff and restart. Pass its record to the builder and judge.
Bind approval to the exact revision and renew it for changed scope.
Otherwise use the local plan.

For external research with no implementation PR, follow the plan
policy for acceptance and opening the completion PR at Gate 2.

#### Gate 1 — spec approval

Ask the maintainer to approve, change or hold the draft. Include the
summary, decisions and committed path. Follow `agent-runtime` §Asking the
maintainer and `/unit` step 5 for exclusions. Wait for approval before
the build unless the run explicitly uses `--autonomous` (ADR-0079).

In an autonomous run, apply the holds in `loop-issues` and the approval
rules for the proposed change in the checkout's `AGENTS.md`. Resolve
wording consistency during implementation. A consistency check alone
requires no approval.

- **Proceed.** Accept the draft's recommendations. Comment the decisions
  on the issue for step 7 and dispatch the build.
- **Hold.** Comment the reason and the decision that remains. Return
  the issue to Todo. Keep the
  pushed draft and the claim record. Add the issue to this run's held set
  in the continuation context. Continue selecting. `/next` skips held issues (ADR-0223).

#### Build

Send `/unit <issue> build` with the approved spec.
Give children only their procedure and the facts of the assignment:
worktree, phase, filing state and destination, the exit line from
`unit` step 9 and the branches of other active units in this run.
Update the builders when that set changes (ADR-0184).

Collect the result, PRs, newly unblocked issues, learning and decisions
posted to the issue. You watch CI after the builder opens the PR.

### 4. Gate 2 — watch the PR through merge

Follow the merge rules in this checkout's `AGENTS.md` for the changed
files. Merge only with approval and passing checks on the current head of each
PR. Leave any PR with failed checks open. For `do-not-merge` follow `ship-issue` step 6 and `/unit` steps 6–7.
In autonomous runs, carry each PR up to the limit of that authority.

When a PR opens, set `REPO` to its base repository (`owner/repo`) for the
watch. Start `node packages/harness/src/watch-pr.mjs <n>` through the
runtime in the harness source tree or `pnpm exec mw-watch-pr <n>` with
the installed package. Read stack membership from GitHub.
For stacks, use an ordinary watch on the lowest open layer you own.
Start that representative first and use `--layer-only` for followers.
Retain its identity. Before restarting or promoting a watch, reconcile
membership and join the handles you own. Do not restart while any handle
is unknown (ADR-0087).

Read the exit as described in §Liveness. Use `--ack-standing` only for
standing events. Choose the action below from the watcher's report.

#### Approval and checks

- `approval withheld`: read the review. Fix and push again, or escalate.
  For several affected layers use `ship-issue` step 8.
- `check FAILED` or `merge blocked by acknowledged standing checks`:
  read the failed steps. Fix failures caused by the change in one push.
  `checks unsettled` gives only a partial list.
- `required check missing`: rerun the named `attempt=1` run once with
  `gh run rerun`. If unnamed, use the workflow for that check. If no run
  exists on this head, close and reopen the PR once. Escalate if unresolved.
- `review blocked` or `claude-approved is red`: the latest review of the
  head has ended and does not approve it. Act on the reason in the line
  (ADR-0087):
  - `no successful receipt`: the named review run left no verdict. If
    that run failed or was cancelled, follow "A review run without a
    verdict" below. The line then gives `gh run rerun <id> --failed`. If
    it succeeded, start the `DCO` run of this head again once.
  - `native review run missing`, `belongs to another head` or
    `does not match current PR/base/diff`: no review judged this head on
    its current base. Start the `DCO` run of this head again once.
  - `review admitted`: the review passed and its status was not written.
    Rerun the review run that the line names (ADR-0007).
  - The same run and attempt as before, after you started a run again,
    whatever the reason: the line is the old review's, read before the
    new one started. Start the watch again and run nothing a second time.
  - Any other reason: escalate with the line.
- `required check missing: claude-approved`: the review writes this status
  from its own run. Rerun nothing while a review of the PR is queued or
  running. The watch prints one line and waits. Otherwise act on the
  review's state in the summary line as for `review blocked` above. For a
  verdict that is not PASS, follow `approval withheld`.

If the log shows an external service error and the diff changes neither
the failing step nor what it calls, rerun the failed jobs yourself with
`gh run rerun <id> --failed`. Respect any reset time. Space retries through
the runtime and continue other work. At close, report unresolved run IDs,
service errors and attempt times.

For a review run without a verdict, read the last SDK result in the
annotation of the run that the line names:

- 429: wait for the stated reset, then run `gh run rerun <id> --failed`.
- 401: reissue `CLAUDE_CODE_OAUTH_TOKEN`.
- No result or at most one turn in seconds: the model never started.
  Rerun after this infrastructure failure.
- Investigate the diff only if the model ran and returned unusable
  output. Split again into a stack only if review ran out of turns
  (ADR-0004).

#### Branches and stacks

- `DIRTY`, or `BEHIND` when the target branch requires an up-to-date
  head: merge `origin/main` as `ship-issue` step 6 says.
  If an ADR or design number you added
  collides in this repository, choose the next free number and update
  its references in code, tests, spec and PR body. Follow `ship-issue`
  step 4 before the push. For a stack use
  `ship-issue` step 7 in the unit worktree (ADR-0150).
- When `main` advances, compare the PR and `origin/main` from their merge
  base. For shared files merge it and rerun their gates even if GitHub
  reports `CLEAN` (ADR-0184).
- A stacked layer is still a draft: run `gh pr ready <n>`.
- If `mergeStateStatus UNKNOWN` persists, follow `ship-issue` step 7.

#### Merge outcomes

- `automerge stalled`: confirm approval, passing checks and `CLEAN`.
  If the checkout reserves the merge for a maintainer, request it through
  `agent-runtime` and include the current plan for each affected environment
  when merging applies the change. Otherwise run `gh pr merge <n> --squash --match-head-commit <checked-sha>`
  for one PR. For a stack use
  `node packages/harness/src/automerge-stack.mjs <bottom>` in the source
  tree or `pnpm exec mw-automerge-stack <bottom>` with the installed package.
  Check merge authority for every layer first.
- On any other event with approval, passing checks and `CLEAN`, restart
  the watch and let automation merge (ADR-0007).
- Labelled `claude-approved`, required checks green, still `BLOCKED`: the
  review App's approval is missing. Rerun the review run (ADR-0007).
- `terminal merged`: go to step 5. Investigate `closed-without-merge`
  or `error`.

### 5. Verify and record completion

For external plans, complete the policy's verification and archive
steps before recording completion or cleaning up.

1. Run `compound-learning` on the repair context from the builder's
   report, or on your own for a red that you repaired at Gate 2. On the
   second occurrence of a lesson, promote it to its permanent home.
   Prefer an existing sentence (ADR-0264).
   Use the unit PR while open and record `learning promoted → <file>`.
   After merge, file an issue.
2. Run `just progress-append done <key> <PR URL> '<summary>' --issue-url <issue URL> …`
   with about 300 characters (ADR-0110). Then
   [finish the unit](ISSUES.md#finish-a-unit) on GitHub. File any later
   check that the spec names (`/spec`).
3. Only after merge and builder completion run
   `just worktree-clean <qualified-name> <qualified-branch>`. Report a
   refusal and continue. Retry exit 3 later (ADR-0074).

### 6. Continue

Use the runtime to wait for `--interval`, then return to step 1.
Read the current invocation again as `agent-runtime` directs.

### 7. Close

Report completed issues and PRs, filings, deferrals and holds with reasons.
Include the issues in scope that wait for an outside event, with the day
to check or, for one In Progress without a day, the event.
For an autonomous run include every decision posted on an issue. Give the
question, options, choice and reason so the maintainer can reverse it.
Unless the maintainer stopped the run, end by asking for held decisions
in one message (ADR-0079).

## Liveness

Bind continuation and waits through `agent-runtime` before first dispatch.
Keep a supported way to resume each unattended window. After interruption
recover from external state (ADR-0087).

### Self-heal on every wake

**(a) Resume this run's work.** Match the retained units to their claims,
branches and PRs before selecting. Resume the same builder through
`agent-runtime` (`unit` step 6). For a merged PR without a ledger entry
resume at step 5.

**(b) Check the runtime.** Reconcile continuation, child status and
expected watches. The branch shows what a child produced. Use native
child status or evidence of both no process and no new transcript to
decide whether to send a resume message. Neither permits killing or cleanup.
If a gate lacks `EXIT=` while turbo or vitest lives, wait for the result
and child resumption before redispatch. Remind an overlong builder of its
exit line and take over its PR watch.

**(c) Check the question.** If waiting on the maintainer, confirm that
they could see the question.

**(d) Run `just main-sync` again.** Main can change while you wait.

### Watch exits and outages

An exit ends the watch even without a `terminal` line. Reconcile missing
details before restarting. Exit 0 means merged, 3 closed, 4 error, 5 budget
and 6 event. Exit 2 means invalid usage and no watch started.

For quota errors suspend affected connections through `agent-runtime`.
For other connection outages, retry through the runtime. If still blocked, record missing
writes with `just progress-append pending <dep> '<what>'`, end with a
visible question and arrange an authorized runtime retry.
Stop selecting. Continue unaffected Gate 2 watches. On recovery mark each
`pending` entry `resolved` first.

### Stops and waits

- On stop, cancel this run's waits via `agent-runtime`. Start nothing
  again and ignore queued wakes until the maintainer personally confirms.
  A stop naming the current task ends selection only. Keep each active
  unit until its PR merges or closes (ADR-0058).
- Declare every wait and what will end it. Start authorized continuation
  before asking a human. Make the visible question the last action
  (ADR-0079). For waits only you can end, use `--budget-minutes`,
  `--budget-polls` or a bounded settle poll. Recover lost handles on wake.
- Keep the input on machine wakes. Append `[wakeup]` to scheduled prompts.
  Use `agent-runtime` for timed waits.

### Parallel drivers

Coordinate through reservations and `/unit` step 6 build claims.
The neighbour scan finds two issues about the same work (`/unit` step 2,
ADR-0180). On `verdict: DUPLICATE` add the other issue as a
blocker, return this one to Todo, keep its claim record and reselect.

## Invariants

- Never batch issues. Keep the scope and filing destination and state
  from `loop-issues`.
- Use runbooks and scripts from synced main or the unit worktree. Share
  the main checkout path only after a successful sync this turn. If refused,
  read `git show origin/main:<path>`, run scripts from the unit and include
  the refusal in the next ask. Never force a reset, checkout or stash.
  If the recipe is stale, run `pnpm exec mw-sync-main-checkout` with the
  installed package or `node packages/harness/src/sync-main-checkout.mjs`
  in the source checkout. If that source is stale, run
  `git fetch origin && git show origin/main:packages/harness/src/sync-main-checkout.mjs | node --input-type=module -`
  (ADR-0179).
- Resolve conflicting results by comparing measured inputs. To check input
  membership, test membership directly instead of matching output text.
- Keep waits responsive. No blocking sleep of 60 seconds or more.
- Never delete or weaken tests to pass. Follow `/unit` step 7 for judging
  and `/verify` (ADR-0057).
- Only `just progress-append` writes results to `PROGRESS.md`. Use `done`,
  `pending` and `loop-end`. Record `loop-end` at every exit. Keep waits and
  instructions out of the ledger. `just progress-compact` keeps a rolling
  tail (ADR-0110).

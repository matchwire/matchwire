# 0078 — Server-side merge gate: GitHub Team plan + branch rulesets

Status: Accepted (2026-07-03), amended 2026-08-22 — the four jobs then named `check` keep the shared name, and a workflow emitting a required context must not cancel its own runs; amended 2026-12-04 — the three drift gates are steps of `ci.yml`'s lanes, so `check` has one producer, and a step of a `check-*` lane enters the required set; amended 2026-12-26 — a push that moves `main` to the green head of an open pull request is that pull request's merge and is accepted; a commit that is in no pull request is still refused (ADR-0041)

## Context

Workflow automation cannot be the security boundary for `main`: a write-scoped
token could bypass an in-workflow gate with a direct push, and matchwire-infra's
`main` controls the path to production `tofu apply`. Both repositories are
private and use GitHub Team, which makes branch rulesets available. The hard
boundary must be server-side and independent of the AI-review/automerge happy
path (ADR-0004/0007).

## Decision

An active branch ruleset guards `main` on both private repositories: require a pull request
(`required_approving_review_count: 0`), block deletion and force pushes,
require linear history, and require a set of status checks. No bypass actors;
the escape hatch is an org admin temporarily disabling the ruleset in the UI
(audited). The rulesets and organization settings are managed as IaC in
matchwire-infra (its ADR-0008), covered by its weekly drift detection.

**The admission criterion for a required context is that it reports on every
PR**, because a check that never reports leaves the PR pending forever — a
path-filtered or `types: [labeled]`-only workflow can therefore never be
required. The canonical context inventory is matchwire-infra's
`environments/dev/github-rulesets.tf`; the repository ruleset API reports the
currently applied set. Keep the applied values and run evidence in the change's
completion record, rather than duplicating an inventory here. Add contexts only
after every open PR head runs them successfully, through the infra plan/merge/
apply path, then read back the ruleset. Workflow wiring alone is not an applied
server-side gate.
A job skipped by a job-level `if:`
still reports (GitHub counts a skipped job as success), so a label-gated job
in an otherwise unfiltered workflow does not deadlock; a workflow that never
triggers does.

The automatic merges (ADR-0007) run _inside_ the hard gate: merging a PR is not
a direct push, so GitHub's auto-merge and the stack merge, both made as the
release App, work, while a push to `main` of a commit that is in no pull request
— from any token — is rejected server-side.

**What the ruleset counts as a pull request's merge.** The rule "require a pull
request" asks that the commits arriving on `main` come through a pull request,
not that the merge button is used. Moving `main` without force to the head of
an open pull request that targets `main` is accepted when a merge of that head
would be: every required context is green on the head, and the move is a
fast-forward, so the history stays linear. GitHub then shows the pull request
as merged with the head as its merge commit. No bypass actor is involved, and
the ruleset names none. `release.yml` lands the release App's pull request
this way (ADR-0041), because a squash lands on whatever `main` is at that
moment and a release must hold exactly the commits its notes list.

This was read on 2026-12-26 in a private repository of the organization that
carried the same rule types as `main` here and no bypass actor: a commit in no
pull request was refused, by `git push` and by the API, also with a green
status on it; the head of an open pull request was refused while its required
status was missing, pending or failing; the same head was accepted once the
status was green; and a green head was refused after the default branch had
gained a commit. The pusher in that reading was a person who administers the
repository and whom the ruleset does not let bypass, not an App. The first
release after the change is the first reading on this repository's ruleset
with the release App's token. If GitHub refuses that move, the step ends red
with GitHub's answer, `main` does not move and nothing is released, and the
change is reverted through a pull request. For a PR in no stack the required set is also the whole of what
stops the merge: GitHub's auto-merge waits for the required contexts and for no
other check. A check whose red must never reach `main` is therefore required
itself, or is a job that a required fan-in waits for.

## Alternatives considered

- Making this repo public (rulesets, secret-scanning push protection, and
  CodeQL without private-repository entitlements) — a separate publication
  decision and not a solution for matchwire-infra, which must remain private
  (its ADR-0003).
- Environment protection rules — protect deployments, not the integrity of
  every `main` update, and do not replace a branch ruleset.
- **Renaming the jobs named `check` so each reports its own context.**
  Rejected while four workflows emitted it, on four grounds, and the first
  settles it alone. The fan-in in `ci.yml` is now the one job named
  `check`, so no collision is left to rename away; the grounds below are
  written for that shape. The blast radius is
  narrower than ADR-0007 once claimed: `packages/harness/src/judged-rows.mjs` decides which
  rows are judged by row shape rather than by any job name, so it does not move.
  The ruleset and every historical check row still do.
  - The rename removes no rejection, because one cancelled `ci.yml` run turns
    `check` and `db-int` cancelled together — so the
    cancelled-required merge rejection (ADR-0007) outlives a tree with no name
    collision left in it.
  - The one name is machinery, not an accident. A single ruleset entry named
    `check` makes every `check-*` lane required through the fan-in, which is
    red unless every lane succeeded, and a new drift gate joins the required
    set as a step of a `check-*` lane, with no matchwire-infra apply at all.
    Splitting the name spends that property.
  - Renaming without revising the ruleset silently drops every `check-*`
    lane, and the drift gates among their steps, out of the server-side
    required set. Nothing reports the loss; the boundary this ADR draws just
    gets smaller.
  - Renaming with the ruleset is a two-phase cross-repository change, and
    between the phases no workflow reports the required context `check` — the
    deadlock the admission criterion above exists to forbid.
- Requiring an approving review or a formal AI APPROVE — a solo maintainer
  cannot approve their own PRs, and ADR-0004 deliberately keeps the AI verdict
  a label and a commit status, not a review. Residual risk, recorded honestly:
  the ruleset blocks a push of a commit in no pull request, force pushes and
  red-check merges, not a
  fully compromised owner PAT that opens and merges its own PR. A workflow on a
  branch of this repository runs its own definitions, but it cannot read the
  release App's key, which makes the merge token: the `release` environment
  holds the key and admits only the default branch. Such a workflow can ask for
  `statuses: write` and write a `claude-approved` status as GitHub Actions, but the ruleset does not
  count it: it names the dedicated GitHub App `matchwire-review-approval` as
  the status's source, and that App is the status's one writer, from a job
  that names the environment `review-approval`, which admits only the default
  branch (ADR-0004). No workflow of this repository writes the status with
  `GITHUB_TOKEN`.

## Consequences

- The required set is also the force-merge floor. `vrt` and the harness lane are
  under it without being named in it: the fan-in `check` waits for both
  (ADR-0227). A red on a non-required lane whose cause is cost or quota — an
  artifact-store refusal, a budget stop, every open PR red alike — may be admin-merged once the required contexts are
  green (maintainer ruling 2026-08-26). `check` accepts no
  `--admin` override (`Repository rule violations found`, #2946), so a red
  `check` is always repaired.

- A push to `main` of a commit that is in no pull request, or of a pull
  request's head that is not green, is rejected on both repos; an infra
  `tofu apply` can only be reached through a merged PR.
- A token that can write contents can land the green head of an open pull
  request without the merge button, as a fast-forward. It lands nothing that a
  merge of that pull request could not land, so the required contexts,
  `claude-approved` among them, still decide.
- Every required context assumes its workflow stays unfiltered. Path-filtering
  a workflow whose job is required deadlocks every PR that misses the filter.
  Check the canonical infra inventory and applied branch rules before changing
  a workflow or its check-run name; coordinate any ruleset change through the
  plan/merge/apply path in the Decision above.
- `check` is **one job**, `ci.yml`'s fan-in over the `check-*` lanes, and a
  generated-artifact gate enters the required set as a step of one of those
  lanes (`docs/db`'s, which needs a database, is a step of the one
  `db-int` job). Multiple workflows can still report the
  same required context, so a second emitter would join the gate without an
  infra change, while a path-filtered emitter can deadlock PRs. GitHub matches the CHECK-RUN name:
  a job's `name:` when set, its id otherwise. Expressions, matrix suffixes and
  skipped matrix expansion can change that name; review the resolved names
  and confirm actual check-run output instead of assuming a job id identifies
  every emitter. The workflow-contract walk and its registry/mirror retired
  under ADR-0220; neither is a current guard or a second required inventory.
- When several workflows emit one required name (four did before CI consolidation), the
  rule this repository works from is: GitHub reads the name once per emitting workflow — the row in
  that workflow's newest check suite on the head — and the requirement is met
  only when every one of those rows is green. One half of it is observed: the
  three drift gates' green `check` rows did not carry a head past a failing
  `ci.yml` `check`. The rest — the same for a cancelled row, the same with the
  roles reversed, and that nothing else enters the reading — is inference from
  that case and the records around it. The ruleset matches by name alone (no
  entry carries an `integration_id`), so the name says which rows are read,
  not how many must pass. What the rule rests on:
  - **Observed, in one case.** On #5953 (rule suite `5041111991`, evaluated
    2026-11-11T08:37:34Z) `ci.yml`'s `check` had concluded `failure` at
    08:08:28Z, while `agents-sync.yml`, `db-docs.yml` and `llms.yml` each held
    a green `check`, all three in check suites newer than CI's. GitHub
    recorded `Required status check "check" is failing.` The same record also
    fails `required_linear_history` — it evaluates the test merge commit — as
    a separate rule evaluation with its own wording. Once the re-run `check`
    was green, the next record of that head (rule suite `5041737206`,
    09:14:51Z) passes `required_status_checks`, and the PR merged.
  - **Consistent with it.** `6 of 9 required status checks are cancelled.` on
    #6008 (2026-11-13) is a count `check` has to be part of, at a moment when
    the three drift gates' `check` rows and an older CI suite's were green: a
    green row somewhere does not satisfy the name. Of the 600 most recently
    merged heads, none merged while the newest CI suite's `check` was not
    green, and 29 merged with a cancelled older CI suite beside a green newer
    one: within one workflow, the newest suite is the one read (ADR-0007).
  - **Inferred, not observed.** That the reading is symmetric — a red drift
    gate beside a green `ci.yml` has no record in that month — and that
    "newest suite per name and workflow, all green" is the whole rule. Only
    three candidates were compared (the newest suite of the name; the newest
    suite per name and workflow; any green row), and of those it alone fits
    every record of the month to 2026-11-15 that any of them explains. #5953
    by itself does not separate it from "the row of the name that completed
    last": CI's failure was also the last of the four `check` rows to
    complete. That reading is set aside only by the 2026-09-20 stack, where
    completion order reproduces none of GitHub's count (ADR-0007). It does not
    explain 31 records,
    `2 of 9 required status checks are expected.`, all against one head tied
    to no PR, whose nine rows read green; their cause is unknown, and the
    `check` finding does not rest on them.
  - **To measure again:**
    `gh api "repos/<owner>/<repo>/rulesets/rule-suites?ref=refs/heads/main&time_period=month&rule_suite_result=fail"`
    lists GitHub's refused evaluations; each suite's `rule_evaluations` holds
    the `required_status_checks` wording, its `after_sha` is a merge commit
    whose second parent is the PR head, and that head's check suites and
    workflow runs (re-runs included), read as they stood at the suite's
    `pushed_at`, are the rows GitHub had in front of it. The next head whose
    only red is one workflow's `check` adds a second observation.
- A required job can report green having measured **nothing**. GitHub counts
  a skipped job as success, and a skipped dependency or forgiven step can
  leave the required name in place without executing the intended check.
  A required job therefore carries no `if:`, `continue-on-error:`, `needs:`,
  `strategy:` or reusable-workflow `uses:` body, and forgives no step. Review
  must also confirm that the commands execute the intended check: shell and
  environment settings can suppress execution without changing the job name.
  Two shapes stand outside that list, each because something else judges: a
  fan-in (`check`) carries `needs:` and `if: !cancelled()` and is red
  unless every lane succeeded, and on the release PR's head `e2e` is skipped
  and `db-int` skips its suites step by step, where the required `db-int` is
  red unless the diff is the version alone (ADR-0041).
  These rules remain in force, held by review since ADR-0220. Actionlint and
  zizmor cover their own workflow properties; their success does not prove
  that a required check measured its intended behavior.
- The exclusions below explain admission decisions, not a second inventory
  of the applied ruleset:
  - `claude-review` — the review runs on the default branch's revision after
    DCO completes, so its run leaves no row on the PR head. The AI verdict
    enters the required set instead as the `claude-approved` commit status that
    the review approval App writes for the head the review judged (ADR-0004),
    with the source pinned to that App; the hold enters as `merge-hold.yml`'s
    `do-not-merge` job, which runs on every PR and is red while a hold label is
    on it (ADR-0007).
    No job may be named `claude-approved`: a required name is met by a check
    run of that name as well as by the status. There is no human override past
    the approval: the maintainer declined a standing bypass (2026-12-12), so a
    PR the AI got wrong is answered with a new head and a new review. Both
    contexts join the set by the admission path above, after each has been
    seen on live PRs.
  - `vrt` — the deciding question for a candidate context is **whether a red run
    can mean anything other than a defect**. `db-int`, the PostgreSQL 18 migration
    replay included, is red only when something is broken. Required contexts in a
    GitHub ruleset are static, with no exemption by label, so a check that can be
    red on correct work needs a way to be green inside the same PR. `vrt` has one.
    It is no entry of its own and is under the required `check`, whose
    fan-in waits for it (ADR-0227). A `vrt` diff is also the correct output of an
    intentional UI change, so a red there can mean something other than a defect.
    The PR that changes the screen therefore carries the new baselines, which are
    committed PNGs that CI never writes back, and its `vrt` is green against them.
    The "this diff is intended" judgement is made where those PNGs are reviewed,
    and a red `vrt` does not reach `main`.
  - `sbom-scan` — it fails on newly disclosed CVEs by design (ADR-0040), so
    requiring it would freeze every unrelated PR until the advisory clears. Its
    red stops a native stack, whose gate judges every row, and no other merge.
- ADR-0004 supplies the AI verdict and ADR-0007 supplies the automated happy
  path; this ruleset is the independent server-side enforcement boundary.

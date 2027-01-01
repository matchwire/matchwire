---
name: unit
description: Drive one unit end-to-end — spec → implement → verify → PR — then stop. Run in a fresh session.
argument-hint: "[<issue URL or number>] [draft|build|check]"
disable-model-invocation: false
---

# Work on one issue

Run this skill in a fresh session. Choose your assignment before you
change anything. The driver coordinates the loop and owns the merge.

- **`draft` (steps 1–5).** Prepare the spec and issue for approval.
  Push the draft, report the choices to the driver and stop before approval.
- **`build` (steps 6–9).** Start with an approved spec. Claim the build,
  implement it and open the PRs. Report the review and any holds.
  Leave CI and merge to the driver.
- **No phase.** With the maintainer present in a fresh CLI session,
  run all nine steps. Get approvals as you go. You own CI, merge
  and the completion record (ADR-0058).
- **`check`.** For a due check, update the tracker as described below
  and stop. Skip the nine steps.

## Before any phase

Follow the target checkout's `AGENTS.md` index to `LOOP.md` §Issue intake.
Read `agent-runtime` and the indexed rules for `unit` and `ship-issue`.
If the link or the guidance is missing, say so and stop before setup.

If `AGENTS.md` selects an external plan policy, apply it at each step
that reads or writes a plan, including research and restarts. Resolve
the paths below in the selected checkout. Keep implementation, build
claims and public evidence in the target. Otherwise use local plans.

Use `next` if you have no target. Work from the issue, `docs/`, `prd/`,
`specs/` and untracked `PROGRESS.md`. Read and change issues as
[GitHub Issues as the tracker](../loop-issues/references/ISSUES.md) says.
Never rebuild a unit from chat (ADR-0110).

### Check a later event

For `check` or an issue whose Start date has arrived, move the issue
from Todo to In Progress unless the caller already did. Read what the
issue comment names. The comment and state are the record. Write no
spec, PR or ledger entry (ADR-0239).

- **Passed.** Set Done. If the issue still has work of its own, remove the
  Start date and set Todo.
- **Still waiting.** Comment what you read, how many times the date has
  moved and the new date. Set that date and Todo. From the third
  move on, report the count.
- **Failed.** Comment the evidence, remove the Start date and set Todo. The
  next run can pick up the repair as an ordinary unit.

### Research-only units

Use the research plan in the spec template. Map each criterion to a plan
section. Give the judge a report in an issue comment and the issues you
filed for improvements. Skip `verify` and evaluations.

## 1. Check the blockers

Read the indexed spec policy and the issue, including any `Type`, its blockers
and `docs/research` references. If any blocker fails the test in `next`,
report it and stop.

## 2. Test the assumptions and look for related work

### What is already true?

Fetch `origin/main`. Read the blockers' merged specs and actual code.
Treat facts in the issue as hypotheses. Only the maintainer's words
approve a ruling.

Read the cited paths, reproduce the evidence and run
`git log --since=<issue createdAt> --oneline origin/main -- <paths>`.
If a premise fails, stop designing. Measure the scope again and correct
the facts in the spec.

### Which files and callers depend on the change?

Find the implementations, consumers at each boundary and every fixture
that embeds a shape you widen. Include affected `@ts-expect-error` lines.

If `graphify` is installed and the checkout that you search has a
`graphify-out/graph.json`, also run `graphify affected "<name or path>"`
there. It lists indirect callers too. The graph can be old and misses some
callers, so still do every text search below. An empty answer or an error
proves nothing. If either is missing, use the text searches alone and leave
graphify out of your report. Never install it or build a graph (ADR-0156).

- **Adding a member to a counted set?** This includes a new tool, route,
  table or generator, and a new arm, kind or vocabulary string in one.
  Run `git grep -lF` across the repo for a sibling's name or string.
  Include every registry you find in the spec before the first push.
- **Changing a rule?** Look for its nouns in `docs/decisions`, comments
  at the start of files and descriptions of coverage. An ADR may name
  the behavior without naming the identifier.
- **Removing something?** Search for its identifier, path, column and
  behavior. For separate words, run `git grep -iE '<first>.{0,60}<second>'`
  and repeat in reverse order. Read the whole procedure that contains it
  and every procedure that calls it. Before changing a sentence's subject,
  find out who actually performed the action.

A search can miss matches. Account for ignored paths, sort both inputs to
`comm` and avoid `\b` with `git grep -E`. Confirm the inventory with an
independent method. Zero hits alone prove nothing.

### What will catch a mistake?

Limit new automatic checks of this kind to shipped code and executable
scripts. Add no pin, census or count of the text of a workflow, config,
document or prompt. Follow the indexed rules for retiring tests before
removing an existing check on text (ADR-0264).

- Make a permanent guard walk the files (`readdirSync`). A grep cannot
  establish coverage. The guard catches only the tokens it bans.
- Plant a match to check spelling. Match words that the wire format
  requires. A caller can rename its own variables.
- Check the exact keys of the returned object at every depth. Check the
  exact list that defines the walk once. An empty walk passes `toEqual([])`.
- If the PR adds or changes behavior, reproduce the break once before
  saying that a guard catches it or assigning a case to that guard.
  Watch the guard fail and record the result in the PR body. Leave the
  probe out of the permanent tests (ADR-0264).

### Is someone already doing this?

Scan all three sources before setup, regardless of title scores (ADR-0180).

1. **Active work.** Include every open issue whose status has the
   category `started`.
2. **Recent issues.** Include everything filed in this repository during
   the six hours before the scan.
3. **Open PRs.** In every repository the local rules require, compare the
   files of all open PRs with the paths you plan to change.

Run `node packages/harness/src/neighbor-scan.mjs` (installed package:
`pnpm exec mw-neighbor-scan`). Follow the stdin contract printed on exit 2.
Give a one-line judgement per candidate in `notes` and your `verdict`.
Replace the template's scan section with the exact output outside fences.
Report the repositories reached even if no paths match.

If a source fails, continue. Report its missing scope and reason with
`SCAN-UNAVAILABLE` and UTC time, `FILED-UNAVAILABLE` or `PROBE-UNAVAILABLE`.
Scan readable rows separately because `unavailable` hides them. Act on
duplicates even in partial results.

Before drafting a filing, apply `seed-issue` §New issues.
Keep the destination and `--file-as` state from `loop-issues`. Just before
filing, repeat the scan with the proposed issue as target (`"seat":"filing"`).

On `DUPLICATE` or a relay naming the same work, stop.

- For the unit, report the collision and write nothing.
- For a proposed filing, comment on the existing issue and file nothing.

If you stall, report the issue, stage and what you need.

## 3. Prepare the worktree

Create the worktree from the claim record the driver gave you, with only
the setup the local rules require. Without a driver, claim the issue
first (`ISSUES.md` §Claim a unit). Reuse the worktree in build. Never
recreate the branch. Run
`scripts/*.mjs` only from this worktree (ADR-0179).

## 4. Check whether you need a PRD

For `Type: PRD`, run `prd` if `prd/<slug>.md` is missing. For external
plans, use that policy's PRD path and approval process instead. Otherwise
go straight to step 5.

## 5. Draft the spec and stop for approval

Use `spec` for the filename and criteria. Base the plan on what the
blockers actually built. Include Alternatives. In a `--parallel` run,
include `## Paths to touch` as defined in `loop-issues`.

- For a new CI job, check, hook, tool or standing rule, describe a break
  that happened here and that no existing guard catches. Name the end
  condition and who reads it (ADR-0264).
- For criteria that need a later event, follow `spec`.
- If the maintainer excluded something, leave it out entirely. Present
  a reduced version only as an explicit open question.
- Decide the split now using the limits in step 6. Several stacked layers
  that take hours of serial work make a size L unit. Split the issue unless
  the draft explains why the parts cannot merge separately.

Before the first spec commit, require the plan checkout's suite that calls
`checkSpecsScan` to pass.

**Full run.** Get approval now.

**Draft only.** Commit and push the draft. Return the paths and a summary
that lets the maintainer decide without opening the draft. Stop here.

For each decision in a draft or build report, give the options, choice
and reason. If only the maintainer can decide, use the brief in
`agent-runtime` §Asking the maintainer. When the maintainer is away,
name the hold condition in `loop-issues` that applies (ADR-0079).

## 6. Claim the build and implement the approved spec

For external plans, verify the committed approval and both heads
before claiming. Follow the policy for drift, rescans and reapproval.

### Who owns the build?

Use the issue's canonical key for `<key>`. Before writing, look for `chore: claim <key> build` in
`git log --oneline origin/main..HEAD` on the unit branch (ADR-0075).

- **Your claim.** Resume on the same branch.
- **Another builder's claim or work commits without a claim.** Report
  the collision, write nothing and stop. The age of the commits cannot
  establish ownership.
- **Unclaimed draft.** Run
  `git commit --allow-empty -s -m "chore: claim <key> build [<session id>]"`
  and push it. A rejected push means that another builder came first.

### Does the plan still fit?

If the draft scan is over 48 hours old, replace it by repeating the
draft scan in step 2. Run
`git diff $(git merge-base origin/main HEAD)..origin/main -- <the spec's paths>`.
Compare every criterion with current `origin/main`. Drop criteria already
met and say so in the PR body. If `main` decided the opposite, escalate
under `agent-runtime` §Asking the maintainer (ADR-0079).

Implement with `ship-issue`. Use its step 4 and local rules for push
checks, the full check and when to update baselines.

### How large can a layer be?

Count changed lines only in `.ts`, `.tsx`, `.js`, `.mjs`, `.cjs`, `.sh`,
`.sql`, `.yml` and `.yaml` files. Keep each layer to about 600 lines or
fewer. Use stacked PRs for several layers. Each layer must stand on its
own. Include a required document in or below the layer that depends on it.
After drafting, split again only if review runs out of turns (`LOOP.md` Gate 2).

For a deletion-only PR, exclude deleted lines from the count. Carry one
parent or one issue. Split by file group past about 100 rows in the
per-test table or 2,500 deleted lines (ADR-0264).

### Which other changes touch these files?

For each other active unit the driver reports in this run, use
`comm -12` on both branches'
sorted `git diff --name-only origin/main...HEAD` lists. For every overlap
run `just merged-gates HEAD '<gate>' '<their branch>'` for the checks on
those files. See its usage for Turbo and exit codes. Report the other
unit, files, gate and exit code in the PR body even on failure. A clean
`git merge-tree` tells you only that the files merge (ADR-0184).

### When do you open the PR?

For research with only an external plan, review the deliverables in
step 7 and hand them to the merge owner under that policy. Skip an
empty implementation PR.

For a single PR, go to step 7 first. Once the full check passes, open
the PR under `ship-issue` step 6. Only a stack can open earlier, with a
hold. Apply the review hold under `ship-issue` step 6.

## 7. Get an independent review and run the full check

For external plans, give the judge the proposed PR body and separate
access to the approved revision. Record results under that policy.

Have a fresh subagent run `review` against the diff, acceptance criteria
and spec declarations. Block on contradictions with applicable product
canon or design rules. Judge a native stack once as a series.

1. Commit before planting a probe. `git restore` can erase uncommitted
   work without a trace in `git status`.
2. For each round, require only the checks that `review` runs. Point to
   the existing guard that fails on the same break. Add a test, check,
   tool branch or rule only if none does. If no real instance exists in
   the tree, describe the gap in the PR body and leave it open. A planted
   probe does not count as an instance (ADR-0264).
3. If rounds disprove only the previous wording, stop iterating. State
   a mechanical rule and run it over the category. If every blocker would
   expand the guard, stop and describe the gap in the PR body.
4. After the last round, run `pnpm check` once. Never run the judge and
   full check together. Never delete tests to pass. Follow local rules
   for retiring passing tests in a deletion-only PR. Apply local `verify`
   and evaluation rules. Report what you ran.

### How do you know the check finished?

Use the exit status of the command itself. A pipeline reports the last
command, even when filtering `git commit`. Never use `PIPESTATUS`.

```sh
LOG=/tmp/check-<issue number>.log; pnpm check > $LOG 2>&1; RC=$?; echo "EXIT=$RC" >> $LOG; exit $RC
```

Require exit 0. In Codex use the runtime's long-command result. As a Claude Code child, run the check as one
foreground command with `timeout: 600000`. If the shell disconnects,
poll the log for `EXIT=`. Never restart a running check.
Wait on any other process by its exit status or its PID: `wait <PID>` in
the shell that started it, `kill -0 <PID>` from a later shell. Never poll
`pgrep -f <name>`. It also matches any other shell whose command line
names the process, such as an earlier wait, and on Linux the waiting
shell itself (ADR-0211).

The check stops at the first failure. Rerun each failed test alone.
If it fails alone, fix it in this change. Have the judge review each fix
separately, then rerun the whole check. If it passes alone, record it in
the PR body as a suspected flake with the one-minute load average that
`uptime` showed after the failed check, and leave it to CI (ADR-0272).

### Who releases the hold?

Start the judge before releasing `do-not-merge`. Clear the review reason
once you have addressed the last round and local checks pass. Never
hold for CI. If you cannot start a judge, keep the hold and put
`judge not started` in your exit line. The driver starts one first.

When the runtime's permission check refuses a fault that the judge wants
to plant, nobody tries it another way. The author's own fault counts
instead if a log shows that the named test failed on it and the judge has
read that log. Say in the PR body that the judge planted no fault of its
own for that behaviour and why. Clear the hold as usual once no blocking
finding is left. A new or changed behaviour with no such log keeps the
hold. Name it in your report (ADR-0264).

## 8. Respect your limits throughout

Follow `AGENTS.md`. Never merge as a builder.
Stop and confirm before any irreversible action.

## 9. Report and stop

Follow `ship-issue` step 6 for the spec. For an external plan pass
the latest revisions, evidence and remaining work to the merge owner.

After verified repair, follow local rules for learning. Report tracker
state under `agent-runtime` §Tracker writes. Include the decisions made
during your phase in the format from step 5. Promote a repeated lesson
under `LOOP.md` step 5. End your report with a one-line ledger entry of
about 300 characters (done / newly-unblocked / learning). Never commit `PROGRESS.md`.

- **Build only.** Stop with every layer's PR open and the last judgement
  returned. Remove `do-not-merge` once every reason clears. Report any
  exception from step 7 on the exit line. The driver owns CI, merge and
  completion of the issue.
- **Full run.** Complete Gate 2 and `LOOP.md` step 5 as merge owner.
  Stop after one unit.

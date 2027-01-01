---
name: ship-issue
description: Ship one issue as a PR following the repo's spec-first, conventional-commit, DCO-signed, CI-gated flow.
argument-hint: <issue URL or number, or an assigned branch>
disable-model-invocation: false
---

# Ship one issue

Use this skill to prepare an issue's branch, commits and PR. One issue
normally has one branch and one PR. For a stack, treat all layers as
one series (`docs/spec-driven-development.md` §Layout).

- **Builder with a driver.** Use steps 1–6 with `unit`. Hand the open PRs to
  the driver at `unit` step 9. Never merge. If assigned fixes for a stack,
  use step 8.
- **Driver.** Follow [Deliver one issue](references/DELIVERY.md). Watch CI
  and own the merge in step 7. Use its Gate 2 to respond to events. Use step 8 for findings across layers.
- **Shipping the issue yourself.** Follow all applicable steps. Keep the
  approvals and independent review required by `unit`.

## Before you start

Apply [Issue intake](references/DELIVERY.md#issue-intake) and the local rules
that the target checkout's `AGENTS.md` indexes for `ship-issue`. If a guide or
required rule is missing, explain the gap and stop before acting.

If `AGENTS.md` selects an external plan policy, use it for all plan
operations and public evidence. Otherwise keep plans local.

Start from one of these two inputs (ADR-0075):

- **An issue of this repository.** Its branch is
  `feature/gh-<repository id>-<number>`. The PR refers to the issue.
- **A branch name that a maintainer assigned** for work planned elsewhere.
  Use the exact name and take the task from the maintainer's words. Name no
  tracker, key or private link in a commit, branch, spec or PR.

## 1. Work on the issue branch

If `just worktree` already put you on the issue branch, stay there.
For an issue, claim it and create the worktree as
[GitHub Issues as the tracker](references/ISSUES.md#claim-a-unit)
says. For an assigned branch, run `just worktree <name> <branch>`.
Never check out `main` first. Another worktree uses it.

## 2. Record the plan

Apply `docs/spec-driven-development.md` §When to write a spec. Use
`add-adr` for a durable decision.

## 3. Implement the change

Match the style of the surrounding code. Follow step 6 for any spec.

## 4. Verify locally

Run these checks before **every push** on **every layer**.

1. Apply the local shipping rules for generators, prerequisites,
   formatting and images. Follow their instructions for where and when
   to get baselines, including for later pushes.
2. Run the checks that `review` runs in this checkout and any extra lanes
   that the local rules require for the diff. Require them all to pass.
3. For an existing PR, require `gh pr view <n> --json state` to return
   `OPEN`. Stop on any other result. Pushing after merge recreates the
   deleted branch.

### When must the full check pass?

- **One PR.** Follow `unit` step 7 for review and the full check. Require
  that run of `pnpm check` to pass locally before opening the PR.
- **Stack.** Run the full check once on the top layer. CI checks every
  layer. Only a stack can open before the full run passes. Keep it held
  under step 6 while judgement finishes (ADR-0227).
- **Update to an open PR.** After the checks for every push, leave the
  remaining checks to CI.

## 5. Sign off the commit and check the title

Use Conventional Commits and sign off for the DCO.

```sh
git commit -s -m "type(scope): subject"
```

Use the subject as the PR title. GitHub adds the PR number to the squash
subject on `main`. Before opening the PR, require the same check as the
`PR title` workflow to exit 0.

```sh
printf '%s\n' "<title> (#0000)" | pnpm exec commitlint
```

## 6. Open the PR and hand it over

### Where does the spec go?

For external plans, leave the move to the merge owner in step 7.
Keep the implementation PR free of private material.

For local plans, include the move **before merge** in the single PR or only in the last
PR of a stack. Use `git mv` to move the qualified spec to `specs/archive/`.
Set `status: shipped` and stage the archived path again.
`pnpm specs:check` enforces the archive rules.

### Is there already a PR?

Look for an existing PR on this branch. Reuse it. If a creation response
is uncertain, check again before retrying.

### Does the PR need a hold?

Use `do-not-merge` while judgement is outstanding. Follow `unit` steps 6–7
for review, local checks and release. If the judge could not start, the
driver takes over the review.

### Create the PRs

Immediately before creation, run `git fetch origin` and bring `main` in.

- **Branch not on origin.** Run `git rebase origin/main`.
- **Branch on origin.** Never rebase it, because only a forced push
  carries rewritten commits. Run `git merge --signoff origin/main` and
  push as usual. After a conflict, finish with `git commit -s`, because
  the DCO check reads the merge commit too. The squash leaves no merge
  commit on `main` (ADR-0060).

For an issue, write `Refs #<number>` in the body. The merge owner closes
the issue once its checks after the merge pass (`ISSUES.md` §Finish a unit).

- **One PR.** Use `gh pr create`. If held, use
  `gh pr create --label do-not-merge` in one call. Automerge can beat a
  later label (ADR-0007).
- **Several layers.** Open a native GitHub stack. Follow the local rules
  for opening layers and waiting for previews. When held, label the bottom
  PR `do-not-merge` before it becomes ready.

For each layer use the subject of its newest commit. Include
`Stacked on #<base>` in each child's body. Check each title under step 5,
then set it with `gh pr edit <n> --title '<title>'` to rerun `PR title`
(ADR-0007).

For external plans, recheck the published body under the target's
rules after creation and edits.

After a verified repair, follow the local rules for learning. A builder
with a driver returns the repair context to the driver (`compound-learning`
step 1). As a builder, return to `unit` for any outstanding review and
the handoff. Leave step 7 to the merge owner.

## 7. Merge once approved and green

Squash a single PR. For a native stack, wait until every layer is approved
and green. Merge the whole series asynchronously with
`automerge-stack.mjs`. A stacked PR cannot merge through `gh pr merge`
(ADR-0150).

GitHub deletes the merged head branch on every merge path. Never pass
`--delete-branch` or delete the branch through Git or the API (ADR-0076).

For external plans, follow the completion procedure that `AGENTS.md`
names after confirming every layer merged. Retain the record on partial
or uncertain outcomes. Resume from it before reporting completion.

### When a stack needs attention

- **After fixes.** Restack with `gh stack sync`. Never run per-layer
  `rebase --onto`. Require exit 0 from
  `node packages/harness/src/verify-stack-sync.mjs` (installed package:
  `pnpm exec mw-verify-stack-sync`), even if the sync shows a check mark.
- **Still `DIRTY` after a force-push, with a clean `git merge-tree`.**
  Clear GitHub's stale state with `gh stack unstack`. The base chain
  survives (ADR-0150).
- **`mergeStateStatus` stays `UNKNOWN`.** If checks show only CLA and
  three spaced reads stay unknown, inspect the frozen base with
  `git merge-tree --write-tree <frozen-base> <head>` and
  `git merge-base --is-ancestor <frozen-base> <new-base>`. For a confirmed
  fast-forward, run
  `git push --force-with-lease origin <new-base>:<frozen-base>`.
  An empty commit cannot repair a frozen base (ADR-0150).

## 8. Fix review findings across a stack

Collect findings from every layer. Fix them bottom up in one pass.
Prioritize lower layers over new work higher up. Rebase the dependent
layers in order (step 7) and push once so CI runs once for the series.

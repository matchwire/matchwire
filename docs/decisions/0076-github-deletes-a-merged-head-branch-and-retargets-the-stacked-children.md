# 0076 — GitHub deletes a merged head branch and retargets the stacked children

Status: Accepted (2026-07-03); rewritten in place 2026-12-14 — the
repository setting delete-branch-on-merge is ON and deletes merged head
branches, and the automerge rail no longer runs the finish script that
retargeted children and deleted the branch itself. `finish-merged-pr.mjs` is
retired, with its test and its `mw-finish-merged-pr` bin.

## Context

For hand-parented stacks, GitHub retargeted a child PR only when its base branch
was deleted through the web UI's "Delete branch" button. A branch deleted by
the API or git, including deletion coupled to an API merge, closed a
hand-parented child with `base_ref_deleted` (github.com/cli/cli/issues/1168).
The first answer here kept the repository setting off and gave the automerge
rail a finish script that retargeted every open child onto `main` and only then
deleted the merged head branch.

Two things changed. Stacked series now ship as native GitHub stacks
(ADR-0150), whose children GitHub restacks onto the stack's base when a lower
layer merges, and no procedure opens a hand-parented child any more. GitHub's
stacked-PR general availability (2026-10-06) also documents that deleting a
stack's base branch retargets the stack instead of closing the bottom PR. The
finish script was then measured to do only one thing in practice — delete the
branch — and it ran on the legacy single-PR path only, so no step deleted the
branches of a native stack's layers: of the 60 most recently merged PRs, the
seven whose head branch survived were all stack layers.

The setting's interplay with a stack was not documented, so adoption waited on
one run of it: a two-layer native stack in matchwire-infra, whose
repository already had the setting on, landed its lower layer alone, and the
upper layer had to stay open and move to `main` while GitHub deleted the lower
layer's branch. After #602 merged on 2026-12-14, the API returned 404 for the deleted branch and showed #603 open with `main` as its base and `5f51c5f57` as its new head.

## Decision

- The repository setting **delete-branch-on-merge is ON** for matchwire and
  matchwire-ee. GitHub deletes a merged PR's head branch, on every merge path:
  GitHub's own auto-merge (ADR-0007), the asynchronous stack merge
  (`automerge-stack.mjs`), release-please's PR and a hand merge. The IaC source
  of truth is matchwire-infra's `environments/dev/github-repos.tf` (infra
  ADR-0007).
- No merge passes `--delete-branch` and nothing deletes a branch through git
  or the API. The rail merges and stops; there is no finish step to run after
  it, by the rail or by hand (`DELIVERY.md` Gate 2).
- A multi-layer series stays a native stack (ADR-0150). A hand-parented child
  PR, based on another PR's branch outside a stack, still closes when its base
  merges; the procedures never open one. One that closed anyway is rebased
  onto `main` with `git rebase --onto origin/main <old-base>` (never a plain
  `rebase origin/main`, which replays the base's squashed-away commits),
  force-pushed, and opened again as a new PR to `main`.

## Alternatives considered

- **Keep the finish script and leave the setting off** — 235 lines and a
  427-line test that, measured, only deleted branches, while the stack path's
  branches piled up undeleted. Rejected: the setting does the same work on
  every path at no cost.
- **Turn the setting on and keep the script as a no-op** — the script would
  find the branch already gone and end green; dead code and a dead procedure
  step. Rejected.
- **Delete branches with `--delete-branch` on each merge call** — covers only
  the paths that pass the flag; the stack merge and release-please's merges
  would still leave branches. Rejected.

## Consequences

- Merged head branches disappear on their own; remote branches are only open
  work. Branches that merged before the setting was applied stay until someone
  deletes them; nothing depends on them.
- The automerge rail runs nothing after a merge, so a merge it reads as done is
  done.
- matchwire-ee runs the same rail from `@matchwire/harness`; its setting turned
  on with matchwire's, before its pin reaches the version without the script.

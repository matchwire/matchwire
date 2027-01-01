# 0150 — Stacked series ship as native GitHub stacks and merge whole via the asynchronous stack merge

Status: Accepted (2026-08-03), amended 2026-08-15 — a layer's PR title is its
squash subject on `main`, set after submit and gated in CI after
six layers landed with incorrect subjects.
Amended 2026-08-15 — a layer is titled with `gh pr edit --title`; the
workflow reads the title live, so the fresh `PR title` run judges the new
title, and the gate forgives the red `commitlint` row the old title left on
the head SHA once that run passes;
amended 2026-08-22 — a sync is a single atomic push, and a layer's second run on
one head SHA comes from its base branch moving

## Context

Multi-layer units ship as stacked PRs (≲400 lines each). Until now
the stack was hand-rolled: child PRs targeted the parent branch, and when a
base merged, the automerge finish script retargeted the children before
deleting the head branch (ADR-0076, since rewritten). Under squash merges every retargeted child then
went `DIRTY` against `main`, forcing a manual `git rebase --onto`, a
force-push, and a fresh CI + review round — per layer. Shipping a four-layer stack on
2026-08-02 took ~2 hours in exactly this cascade, twice losing
the review re-run to max-turns exhaustion and twice requiring a
maintainer hand-merge. GitHub's stacked pull requests (public preview,
2026-07-30) move the stack relationship server-side: merging a lower layer
auto-rebases the rest, and one asynchronous merge call merges any contiguous
bottom-up group. The preview is enabled for this repository (the Stacks API
answers), but auto-merge is unsupported for stacked PRs and the legacy merge
endpoints cannot merge them — our automerge machinery had to learn the new
API or stacks would sit unmergeable.

When the open layers of a stack are not contiguous, the merge driver reads the PR at each missing position and names a layer that GitHub marked merged on an empty diff, before it skips the stack. In one such case, a sync moved a layer's ref onto its parent's commit. GitHub marked the empty PR merged. The layer's content never reached main.

## Decision

- **Native stacks are the ONLY stacked-PR mechanism.** A multi-layer unit is
  created as a GitHub stack — never as hand-parented PRs — through
  `just open-stack [--hold] <layer1> <layer2> …` (`packages/harness/src/open-stack.mjs`):
  every layer opens as a draft on the default branch, each upper layer is
  retargeted onto its parent once Railway has recorded its PR environment, and
  `gh stack link --open` forms the stack last. The helper reads the names of the
  previews from the repository's GitHub environments, and in a repository that
  has none it does not wait. Railway clones a whole preview
  environment only for a PR opened on the default branch: of 27 upper layers
  that `gh stack submit` opened on their parents (2026-10-02), 13 got no
  environment and 5 got one without `Postgres`, `SRH`, `Valkey` and `worker`,
  whose backend pre-deploy then failed on an empty `DATABASE_URL`; probes
  reproduced both with no stack involved, while layers opened on `main` and
  retargeted afterwards kept every service and kept deploying. Railway never
  re-clones a missing environment, so the order cannot be repaired later.
  `link` always passes `--open`: a draft layer silently blocks the whole
  stack's merge (`packages/harness/src/watch-pr.mjs` reports a stacked draft as an
  actionable event as the second line of defense).
- **Every layer is titled after `open-stack`, and CI gates the title.**
  A layer opens with its newest commit's subject as its PR title, which for a
  multi-commit layer is rarely the layer's summary, and a squash merge writes
  the PR title as the subject on `main` — so the title, not just the commits,
  is the artifact that must be a Conventional Commits header:
  `gh pr edit <n> --title '<type>(<scopes>): <subject>'`. The edit
  starts a fresh run of the workflow, which reads the title live;
  the run that judged the first title stays red on the same head SHA, and the
  automerge gate forgives it once that fresh run of the same workflow has
  succeeded (ADR-0007).
  `.github/workflows/pr-title.yml` enforces it, linting `<title> (#<pr>)` —
  the exact string GitHub will write, suffix included so it counts against
  `header-max-length` — through the repo's own commitlint config
  (ADR-0005), on `opened`/`edited`/`reopened`/`synchronize`. The gate is
  repo-wide rather than stack-specific: a plain PR's title is its subject on
  `main` too.
- **A stack and GitHub's auto-merge exclude each other.** GitHub refuses
  auto-merge on any layer ("Auto-merge is not supported for stacked pull
  requests"), and refuses to put a pull request that has it on into a stack
  (HTTP 422, "it has auto-merge enabled"). Both were tried on the bottom and the
  top layer in a probe repository on 2026-12-20. An approved pull request has
  auto-merge on (ADR-0007), so before it joins a stack, run
  `gh pr merge <n> --disable-auto`.
- **The stack merges whole, in one asynchronous merge.** Partial merges are
  not attempted by automation: each partial merge server-rebases the layers
  above, which re-runs their CI and review for nothing when the unit ships
  together anyway. `packages/harness/src/automerge-stack.mjs` judges EVERY unmerged layer
  — non-draft, `claude-approved` (ADR-0004), no opt-out label, automerge-gate
  green on its head, and the driver's own read of its commits and of its current
  native PASS receipt (ADR-0007). Before the gates it also holds a stack with an
  unresolved review conversation on any open layer, where the target branch
  requires them to be resolved (ADR-0007). It rereads membership/head/base and each receipt before submission;
  these observations do not atomically fence lower-layer races. Only then it submits
  `PUT /repos/{owner}/{repo}/pulls/{top}/merge-async` (`merge_method=squash`,
  `sha` pinned to the top head) and polls the returned uuid to
  `merged`/`failed`. Squash keeps release-please's conventional-commit
  history identical to the sequential-merge world (ADR-0041).
- **automerge.yml handles stacks alone.** It lists the open pull requests that
  target the default branch and starts `automerge-stack.mjs` for each row that
  carries a `stack` object, which is that stack's bottom. Membership is read off a list row, never off the single pull
  request read. On 2026-12-15 the single read went without the `stack` key for
  hours, so the driver and the watcher read a four-layer stack as no stack and
  GitHub refused the ordinary merge of its bottom; later that day the single
  read carried `stack` again. The open, closed and `head=`-filtered list rows
  carried it throughout.
  The rule lives once in `stack-hold.mjs` (`stackMembership`), and the merge
  driver, the automerge loop and the watcher read it the same
  way. A row whose `stack` cannot be read turns the run red. A PR whose row
  carries no `stack` is left to GitHub's own auto-merge (ADR-0007).
  Retargeting children is server-side for native stacks, and GitHub's
  delete-branch-on-merge setting deletes every merged head branch on both
  paths (ADR-0076).
- **An opt-out label anywhere holds everything above it.** Stacks merge
  bottom-up, so `do-not-merge`/`hold`/`wip` on a layer necessarily parks that
  layer and every higher one; holding only an upper slice is expressed by
  labeling the lowest layer to hold.
- **Restack after fixes is `gh stack sync`** (fetch → cascade rebase → push →
  PR sync) followed by reading exit 0 from
  `node packages/harness/src/verify-stack-sync.mjs <base> <layer1> …` — the sync's `✓ Rebased` is its own bookkeeping, not a
  measurement, and on 2026-08-30 it printed the ✓ while converging a
  layer's ref onto its parent's commit, whereupon GitHub auto-marked the
  diff-empty layer PR merged with its content not on `main`. The verification is
  part of this decision: each adjacent ref pair is measured for resolution,
  ancestry, head inequality and a non-empty diff, with local git reads only
  (`origin/…` refs measure the pushed reality; a check that needed the network
  would make "connection down" an excuse to skip it). This replaces the
  per-layer `git rebase --onto` recipes. Review
  findings across layers are fixed batch-wise first, then one sync
  pushes the whole series — one CI wave.
- **That sync is a SINGLE push**, one atomic `git push` carrying one refspec per
  layer. A layer that nonetheless receives two `pull_request` runs on one head
  SHA gets its second run only when its BASE branch moved in that same push,
  which a cascade rebase does to every layer except the bottom one — the bottom
  is structurally immune because its base is `main`. Whichever of the two runs a
  `concurrency` group then cancels leaves a cancelled row on a head SHA the
  merge is still judged against (ADR-0189).

## Alternatives considered

- **Keep the hand-rolled stack (status quo).** Rejected: the retarget→DIRTY→
  rebase→re-review cascade is a structural per-layer tax (~2h for the four layers above),
  and its recovery paths (auto-closed children, 504 mid-retarget) have
  already misfired in production use.
- **Merge queue.** Supported for stacks, but solves cross-PR serialization
  we do not have (single-digit concurrent PRs); adds queue configuration and
  a new failure surface. Revisit if parallel drivers make merge races real.
- **Partial-merge automation (merge bottom layers as they ripen).** Rejected
  as the default: every partial merge re-runs CI + review on the remaining
  layers (server restack), reintroducing the cascade this ADR removes. A
  human can still partial-merge deliberately via `gh stack merge <layer>`.
- **Refusing to merge a badly titled layer inside `automerge-stack.mjs`**
  (instead of the CI check). Rejected: it judges at merge time, when the
  series is approved and green and the only signal is a stack that quietly
  will not merge, with its reason in an Actions log nobody opens; it covers
  only stacks, though a plain PR's title is equally its subject on `main`;
  and it would re-implement commitlint's verdict a second time. The CI check
  reports at submit time and still blocks the merge for free: `commitlint` is
  in the ruleset's required list, and for a stack the automerge gate requires
  EVERY check row on the head SHA to be green besides (ADR-0007). That reach stops at one carve-out and no further: the deploy
  previews' commit statuses (`matchwire-dev - <service>`) are excluded from
  the merge decision, because they grade an ephemeral environment rather than
  the diff and a single broken preview otherwise wedges a whole stack
  . Check ROWS, including `commitlint`'s, are unaffected.
- **Skipping redundant CI via `stack.position` filters.** Deferred: with
  whole-stack merges the redundant runs are bounded to one wave per push
  set; trimming them trades required-check coverage per layer for CI
  minutes before we have evidence the minutes matter.

## Consequences

- GitHub's mergeability can stick at `dirty` for a stacked PR after a
  force-push while `git merge-tree` is clean; no `pull_request` workflow runs
  while the merge ref cannot be built (only `pull_request_target` lanes such as
  CLA appear). `gh stack unstack` clears it at once with the base chain intact
  ; when `dirty` survives even a new PR number, pushing a signed-off
  merge of `origin/main` on the head did.

- The per-layer merge cascade (retarget, DIRTY rebase, re-review round)
  disappears for native stacks; review re-runs concentrate on real pushes.
- `gh` needs the `gh-stack` extension locally for stack creation/sync; CI
  needs none (the automation speaks the REST Stacks API directly).
- The public preview may change shapes; `automerge-stack.mjs` fails closed
  on any unexpected payload (contiguity, missing uuid, unknown status) and
  a PR in no stack lands without it, so a preview regression
  degrades to "stacks wait for a human", never to a wrong merge.
- ADR-0076's retarget/auto-close recovery machinery stopped being the
  default stacked flow; the merge workflow stopped running it in #7412, and GitHub's
  delete-branch-on-merge setting deletes every merged head branch.
- The untitled-layer failure was silent until it was permanent: eleven
  commits reached `main` under a title made from the branch name — PRs #1890, #1892,
  #2214, #2217, #2218 and six layers of a nine-layer stack
  (#2271–#2278) — where they are invisible to release-please (ADR-0041),
  contribute nothing to version selection, and do not say what changed. Merged
  history is not rewritten, so those stay; the gate is what stops the
  twelfth. It also closes the same hole for plain PRs, where a title that
  breaks the commit rules had already become a subject on `main` (#2269,
  `subject-case`), because a local hook never sees the subject that GitHub
  composes for a squash.

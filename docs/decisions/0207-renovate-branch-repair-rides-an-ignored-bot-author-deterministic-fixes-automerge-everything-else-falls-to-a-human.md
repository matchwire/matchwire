# 0207 — Renovate branch repair rides an ignored bot author: deterministic fixes automerge, everything else falls to a human

Status: Accepted (2026-08-31); retired 2026-12-13

## What was removed

The deterministic repair lane: a workflow that, when CI failed on a Renovate
branch, regenerated the lockfile with the repository's pinned toolchain and
pushed it as a bot author that `renovate.json` listed among the authors
Renovate ignores, so the branch stayed Renovate's and automerged. The workflow,
its script under `scripts/`, that script's tests and the ignored-author line in
`renovate.json` left the tree on 2026-12-13. Of its last 100 runs, 99
were skipped and one finished green, and no open Renovate pull request carried
a commit of its author: since in-range updates bump the manifest range (0228),
Renovate writes a lockfile that matches.

## What picks it up

The maintainer in person (0209). A red whose cause is a
lockfile that no longer matches the manifests is fixed by running
`pnpm install --lockfile-only` on the branch and pushing it under the
maintainer's identity, which puts the pull request on the ordinary review and
automerge rails. A process that drafts such a fix from the update's own text
or code holds none of the maintainer's credentials and hands back a patch
(0209). Renovate keeps its default: any commit by another author on its
branch is a takeover.

## How to bring it back

Restore the workflow, the script and its tests from the revision before their
removal on 2026-12-13,
add the bot's address back to `renovate.json` as an ignored author, and add the
workflow back to `.github/zizmor.yml`'s `dangerous-triggers` list. The full
former reasoning is in git history.

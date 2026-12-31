# 0208 — A model may draft the fix on a red Renovate branch; the merge stays human

Status: Accepted (2026-08-31); retired 2026-12-13

## What was removed

The AI repair lane: a workflow that, when CI failed on a Renovate branch for a
reason the deterministic lane (0207) did not cover, gave a model file tools on
a copy of the branch and pushed its draft as a separate author, which took the
branch off Renovate's automerge and left the merge to a person. The workflow,
its script under `scripts/`, that script's tests, `renovate.json`'s regular
expression manager and `followTag` rule for the Claude Code CLI pin it
installed, and its two entries in `.github/zizmor.yml` left the tree on
2026-12-13. By then 34 pull requests carried its comment that the
model changed no files, and no commit of its author existed.

## What picks it up

The maintainer in person reads a red Renovate pull request and fixes it on
the branch, and the ordinary review and automerge rails merge it. A model that
drafts the fix runs without the maintainer's credentials or a repository
secret, hands back a patch as data, and the patched pull request merges only
by the maintainer's own merge (0209). The rules this record shared with
0008 — no unattended workflow merges, and no model output selects a
privileged operation in CI — are 0209's.

## How to bring it back

Restore the workflow, the script and its tests from the revision before their
removal on 2026-12-13,
restore the Claude Code CLI manager and `followTag` rule in `renovate.json`,
and add the workflow back to `.github/zizmor.yml`. The full former reasoning
and its measurements are in git history.

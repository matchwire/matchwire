# 0008 — AI advisory for major dependency updates (no AI merge)

Status: Accepted (2026-06-23); retired 2026-12-13

## What was removed

The advisory workflow that, after CI finished on a major Renovate update, asked
a model to read the release notes and then labelled the pull request
`needs-human` with one comment. It never merged after 2026-08-20. Its
workflow file, its script under `scripts/` and that script's tests left the tree
on 2026-12-13. Of its last 100 runs, read on 2026-12-13, 93 finished
green, and no pull request in the repository carries its comment.

## What picks it up

A person still decides and merges every major update: 0006's table holds the
row, and 0209 holds the rules this record used to carry — no unattended
workflow merges, and no model output selects a privileged operation in CI.
The maintainer reads the release notes and the diff of a green major in
person; a model that reads them holds none of the maintainer's credentials and
hands back a verdict as data (0209). The `major-update` label stays on Renovate's
major rule as a marker on the pull request list.

## How to bring it back

Restore the workflow, the script and its tests from the revision before their
removal on 2026-12-13,
restore the Claude Code CLI manager that 0208 names in `renovate.json` with
this workflow among its files, and add the workflow back to
`.github/zizmor.yml`. The full former reasoning and its measurements are in git
history.

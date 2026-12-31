# 0145 — Model catalog freshness is a held ledger PR: a scheduled bot syncs the committed model ledger and every automated PR is born do-not-merge

Status: Accepted (2026-08-01); retired 2026-12-16

## What was removed

The weekly workflow that read the model provider's model list and, when the
list changed, opened a pull request held with `do-not-merge` that updated a
committed snapshot of it. We removed `model-ledger.yml`,
`update-model-ledger.mjs`, its tests and `model-ledger.json` from the tree. In
22 runs between 2026-08-01 and 2026-12-14 it finished green 6 times. Every
weekly run from 2026-08-10 to 2026-11-23 failed, 15 in all, except one that
was cancelled. The three failed runs that were read were GitHub refusing the
workflow its own request to open a pull request, which we repaired on
2026-11-26. Two of the pull requests it opened were merged, and no role in the
routing seam changed its model because of one.

## What picks it up

A model the provider retires turns red where it is called, in the nightly
eval workflow and in the product's own calls. The product calls only the
`fast` role: a retired `fast` model turns the `smoke:live` step red with
`provider_404`, and a product call sends Sentry
`model call refused by the provider` with the role named (0168). The Promptfoo step generates with the `fast` id and grades
with the `reasoning` id, so a retired model of either role turns that step
red too. `docs/llm-ops-runbook.md` says how to
read and answer these. The maintainer learns of a new model from the
provider's announcement and puts it through the evals that 0144 describes.
The rule that a pull request opened while judgement is outstanding is born
held with `do-not-merge` stays in the `ship-issue` procedure, and its reason
is in 0007: automerge merges an unheld pull request seconds after its last
check turns green.

## How to bring it back

Restore the workflow, the script, its tests and the JSON from the commit
before 2026-12-16, add `update-model-ledger` back to `SCRIPTS_NAMES` in
`packages/harness/src/package-files.test.mjs`, and restore the paragraph on
the release token in 0041, the clause on the provider's side of the sync in
0019 and the workflow's name among the lanes that restore no cache in 0220.
The full former reasoning is in git history.

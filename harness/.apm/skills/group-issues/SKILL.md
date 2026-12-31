---
name: group-issues
description: Group related unstarted issues into reviewable parent issues.
argument-hint: <scope> [--autonomous] [--file-as todo|backlog] [--keep-states]
disable-model-invocation: true
---

# Group related issues for one PR

Start with one label, milestone or issue URL. Return the parent and member numbers
and their states. Stop there. `loop-issues` owns selection, execution and completion
(ADR-0054).

Read [GitHub Issues as the tracker](../loop-issues/references/ISSUES.md)
for scopes, states and trusted authors, and `agent-runtime` for writes and
recovery. Keep every group within the scope. Group only issues that `next`
could offer, whether or not their blockers have cleared.

## 1. Which issues can share a PR?

Start with Todo implementation issues. Include held work only when
the maintainer explicitly asks. Exclude active claims, open PRs, research
and consolidation. If another driver can select the affected work,
leave the scope unchanged.

For example, two fixes that use the same checks could share a PR.
Leave the audit that found them separate.

Compare the purpose, implementation and verification that members share.
Weigh the CI waits you can avoid against the cost of reviewing the PR.
Keep issues separate if they cannot fit one reviewable PR. Never absorb another hierarchy or delay urgent work
behind unrelated changes.

## 2. Plan each parent

Reuse a suitable parent and keep its title. If you need a new parent,
apply `seed-issue` §New issues before drafting it. Give it the scoped label or milestone.

Describe the common outcome, link the sources and include every member's
acceptance criteria and external blockers. Keep the highest member
priority. State the order of work inside the group, preserve real
dependencies and check the proposed grouping for cycles.

## 3. Choose states and get approval

Accept only `todo` (default) or `backlog` for `--file-as`. Reject any
other value.

- **New parent.** Always use `--file-as`, even with `--keep-states`.
- **Existing issues.** With `--keep-states`, preserve every existing
  state, including a reused parent's. Otherwise move grouped source
  issues to Backlog.

With `--autonomous`, apply the grouping without confirmation. Otherwise
show the groups and proposed changes and wait for approval before any
write. If the candidates are unchanged, you can reuse the previous
proposal. You still need approval unless the run uses `--autonomous`.

Keep unresolved decisions and explicit human approvals in both modes.

## 4. Apply and report

Create or reuse each parent, attach the sources with
`gh issue edit <parent> --add-sub-issue <numbers>` and apply the planned
states. Follow `agent-runtime` §Tracker writes. Read back
the hierarchy, states and blockers. Check for cycles after grouping.
Keep an incomplete group out of selection until the pending operation
is resolved.

Return each parent's number, its members' numbers, their resulting states and
the reason for grouping them. List the issues you left unchanged.

---
name: next
description: Pick the next ready GitHub issue without starting work.
argument-hint: "[scope]"
disable-model-invocation: false
---

# Choose the next issue

Return the next issue or explain why none is ready. Stop before
claiming or starting work. The driver uses the result
to assign `unit` under `LOOP.md`.

`loop-issues` supplies a resolved seed URL or an explicit scope.
Only `next` may select across the whole repository without a scope,
including when `unit` calls it with no target.

First follow the target checkout's `AGENTS.md` index to `LOOP.md`
§Issue intake. If you cannot follow that link, explain why and stop.
Read `agent-runtime` and [GitHub Issues as the tracker](../loop-issues/references/ISSUES.md),
which defines the scopes, states, blockers and trusted authors used below.

## 1. Read the candidates

Resolve the scope URL. With no scope, resolve the URL of this repository.
The command lists the open issues to choose from. Add the filings that the
caller names for its own run (`loop-issues` §Where to file new issues). If the
URL does not resolve, report the command's sentence and stop.

## 2. Which issues can you offer?

Exclude these:

- an issue that the caller holds at Gate 1
- an issue In Progress, because another driver has claimed it or it waits
  for an event with no known day
- an issue labelled `quality-bug` or `quality-harness`, because
  `sweep-quality-issues` carries it
- an issue whose author cannot write to the repository

Then choose in this order:

1. **Due checks come first.** An issue in Todo with a Start date waits
   until that day. Among those due today or earlier, pick the earliest date
   regardless of blockers or `needs-human`. `unit` checks the event without
   a draft. Skip an issue with a future date (ADR-0239).
2. **Otherwise consider Todo issues with no Start date.** Require every blocker to have
   cleared, including blockers outside the scope.

## 3. Rank eligible Todo issues

Offer issues without the `needs-human` label before those with it.
Only the label counts. Prose that mentions a maintainer or a ruling
leaves eligibility and ranking unchanged. Gate 1 judges the draft
(ADR-0239).

Within each tier, sort by the Priority field from `Urgent` to `Low`, with
issues that have no priority after them. Prefer upstream work and specs
or foundations before leaf UI. Break ties by the oldest issue.

For example, if the only eligible issue has `needs-human`, offer it.
The label puts it last and Gate 1 can hold the draft.

## 4. Report the choice

- Give the number, URL, key, title, any `Type` (PRD or Spec, Spec when the
  body names none), `docs/research` references and one line explaining the
  choice.
- Confirm that blockers cleared. For a due check, give the Start date
  and say it is due instead.
- With the choice, list each candidate waiting on a blocker that no
  run takes up. Give the number and state of each such blocker (waiting
  or Backlog), even outside the scope.
- Report what the command says about the scope beyond its issues: other
  repositories, an incomplete list, ignored parameters or a closed place.
- List each Todo candidate that you left out because its author cannot
  write to the repository. A maintainer has to restate it first.
- If there is no due check and neither tier has an eligible issue, report
  `none ready in <scope>` and list blocked candidates.

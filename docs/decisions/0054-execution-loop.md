# 0054 — Execution loop: vertical-slice backlog, one unit per fresh session

Status: Accepted (2026-06-28), amended 2026-12-31 — the loop, the quality sweep and public contributors all work from this repository's GitHub issues; amended 2027-01-01 — the skills that plan and select leave this repository

## Context

ADR-0003 sets up the agent harness ("loop engineering"); ADR-0009 (specs) and
ADR-0051 (PRDs) define the `research → PRD → spec → issue → implementation`
pipeline; ADR-0053 makes agent commands/skills portable from the neutral `agents/`
source. The backlog records dependencies and links related UI and MCP work. The
loop needs a way to order those changes and keep each agent's context small.

2026 practice converges hard here: Anthropic's long-running-agent guidance
("increment over batch", "new task = new session"), context-rot research (quality
degrades well before the context-window limit), and spec-driven-development
critique (Fowler/Beck: specs change as you implement; OpenSpec/Yeret: write detail
just-in-time) all point the same way. Batch-authoring all PRDs/specs up front and
running a long single session is the documented anti-pattern.

## Decision

The procedures that plan, select and loop over issues are kept in the
maintainers' private repository since 2027-01-01 (ADR-0239). `group-issues`, `loop-issues` and `next`
below name those procedures. What one issue needs from the claim to the record
of the result is in
[Deliver one issue](../../harness/.apm/skills/ship-issue/references/DELIVERY.md).

The loop and public contributors track changes in this repository's GitHub
issues and pull requests (ADR-0239). The loop carries issues whose author can write to the repository.
The [manual quality sweep](../../harness/.apm/skills/sweep-quality-issues/SKILL.md#repair-on-github)
selects and repairs its own issues under the quality labels (ADR-0223).

The loop works in **vertical slices, one unit at a time**.

- **One issue per unit.** Start each unit in a fresh session with its own
  worktree and pull request.
- **Explicitly requested grouping may prepare a unit.** `group-issues` or
  `loop-issues --group` consolidates related unstarted work under an ordinary
  parent issue, preserving combined acceptance criteria and external blockers.
  Shared implementation and verification can avoid repeated CI waits; grouping
  must still leave a reviewable PR. Options belong to the skills.
- **Order by dependency.** Take the next issue whose blockers have all cleared
  (ADR-0239), with upstream work and foundations before the UI that uses them.
  One loop takes them one at a time (ADR-0058). `next` selects, `unit` drives.
- **Spec just-in-time.** Write the Design Doc (`spec`) at the start of the unit,
  using what the blockers actually built — never all specs up front.
- **Verify builder ≠ judge.** A fresh subagent reviews the diff against the
  acceptance criteria; `pnpm check` must be green before done.
- **Two human gates only:** spec approval, and the PR (auto-merges on
  `claude-approved` + green per ADR-0004/0007; `do-not-merge` to hold).
- **State lives outside chat.** Recover the unit from its issue, its
  [plan](../spec-driven-development.md) and the `PROGRESS.md` ledger.

Encoded as the `next` skill of the private repository, the `unit` skill authored under `harness/.apm/skills/` (per
ADR-0053, written into each tool's view by `apm install`), a `PROGRESS.md` ledger, and an
"Carry one issue" section in `AGENTS.md`. This refines ADR-0003 for backlog
execution.

## Alternatives considered

- **Batch all PRDs → all specs → implement.** Rejected: specs go stale before
  implementation, context rots across the run, and the blast radius/rollback cost
  grows. The upstream "skeleton" (intent + dependencies) is enough up front.
- **A whole project as the work unit.** Rejected: a project is a label that
  groups issues (ADR-0218), not something that one agent can build and one
  reviewer can judge. A thin pass that aligns the PRDs of its UI and MCP work
  stays optional when a project starts.
- **Automatic or fixed-count grouping.** Rejected: existing granularity may be
  intentional, and unrelated changes increase review and stack coordination cost.
- **One long session for the whole backlog.** Rejected: context rot degrades later
  units; `/compact` is lossy and fires in the already-degraded window.
- **A heavyweight orchestration framework.** Rejected: the existing commands +
  `just worktree` + `gh` already provide the primitives (consistent with
  ADR-0003 / ADR-0009's no-framework stance).

## Consequences

- New `next` and `unit` commands (in `agents/`), a `PROGRESS.md` ledger, and an
  AGENTS.md "Execution loop" section; this ADR is referenced from AGENTS.md.
- Specs reflect real upstream code (written after blockers merge), reducing rework.
- PR-per-unit keeps changes reviewable (≲400 lines; stacked PRs for multi-layer).
- Deferred: converting spec acceptance criteria into `@matchwire/evals` golden
  cases automatically — added when the first real spec merges.
- Anyone can read which issue comes next, what blocks it and which pull request
  carried it.

# 0058 — Desktop execution loop: /loop + LOOP.md, fresh context per unit

Status: Accepted (2026-07-02); revised in place 2026-09-05 — the
state a loop's filing is created in is a loop-input parameter,
`--file-as todo|backlog`, default `todo`; revised in place 2026-12-10
— a run the maintainer starts with `--parallel` may carry several
file-disjoint units (ADR-0272); amended 2026-12-31 — the loop
tracks its work in GitHub Issues, and a run carries only the issues of
its own repository

## Context

ADR-0054 works the backlog as vertical slices, one unit per fresh session. It
assumes the terminal CLI: each unit is a hand-started `claude` session plus a `just
worktree`. Driving that from the Claude Code **desktop app** is impractical — a
person does not spawn a fresh CLI session and a worktree per issue.

The failure mode to design against is **context rot**: model output quality degrades
as the input context grows, well before the window fills (Chroma's context-rot study
across 18 models; Adobe's NoLiMa, ICML 2025, found most long-context models below half
their short-context baseline by 32K tokens). A single long-lived loop session that
accumulates every unit's reads and outputs rots.

## Decision

The procedures that plan, select and loop over issues are kept in the
maintainers' private repository since 2027-01-01 (ADR-0239). `LOOP.md`, `loop-issues`, `next`, `seed-issue` and `seed-project`
below name those procedures. What one issue needs from the claim to the record
of the result is in
[Deliver one issue](../../harness/.apm/skills/ship-issue/references/DELIVERY.md).

Run the backlog from the desktop app as a **thin orchestrator loop that dispatches one
fresh subagent per unit** — the durable form of the "ralph" loop (a coding agent re-run
with fresh context each iteration) and Anthropic's long-running-agent harness (an
initializer sets up a progress ledger + git baseline; each later session starts fresh,
reads the ledger + `git log`, does one feature, commits, appends a summary).

- **`loop` drives a `LOOP.md` orchestrator.** `loop` continues one conversation, so
  its context accumulates; the orchestrator therefore stays **thin** — it only
  rehydrates from files, selects the next unit, dispatches, and records.
- **One unit per iteration, in fresh subagents — two dispatches per unit.** Because a
  subagent cannot wait on a human, the unit is split at the human gate: a fresh
  subagent runs `unit <key> draft` (rehydrate → worktree → PRD/spec drafts) and
  returns; the orchestrator surfaces the drafts for spec approval; a second fresh
  subagent runs `unit <key> build` (implement → verify → PR) on the approved spec.
  Each carries the canonical key of one GitHub issue in an **isolated context**
  and returns a short summary; the orchestrator never carries a unit's working
  context. This is the same isolation the **builder ≠ judge** rule already uses for
  review.
- **One loop carries one unit at a time.** Unless started with `--parallel`
  (ADR-0272), it selects the next unit only when the current one is recorded (`LOOP.md` step 5), put in the run's held set at
  the spec gate, set to wait for an outside event (ADR-0239), or released as a duplicate by the neighbour scan (ADR-0180).
  The driver resumes the units it already owns. Inside one unit, independent
  children — explorers, judges — may run together. Units run side
  by side only when the maintainer starts another loop in another session, or
  starts this one with `--parallel`, which bounds the count and admits only
  units whose files do not overlap (ADR-0272); a loop never decides that
  itself. Claims and the duplicate scan protect each unit (ADR-0075, ADR-0180).
- **State lives in files, not chat.** `PROGRESS.md` (the ledger), GitHub Issues, `git`,
  `prd/`, and `specs/` are the only state that crosses iterations. Each iteration reads
  a high-signal **slice** — the ledger's current/next pointers + recent log, `git log`,
  and the current issue's spec — never the whole ledger or prior transcripts.
- **Learnings are written before reset.** Any lesson from a unit is appended to
  `PROGRESS.md` (or the issue/spec) before the next iteration, so it is inherited
  through files, not chat.
- **Human gates stay with the orchestrator.** Spec approval sits _between_ the draft
  and build dispatches; the PR gate (auto-merges on `claude-approved` + green;
  `do-not-merge` holds) follows the build. Both are surfaced by the orchestrator,
  which can pause — a subagent cannot wait on a human.
- **A stop ends selection, not the unit in flight.** A maintainer's "stop with
  the current task" stops new selections; the loop stays responsible for each
  in-flight unit until its PR merges or closes, and only then records and exits.
  A stopped run's closing report ends with the list of what remains, and after
  the stop it carries only an Issue that the maintainer names (`loop-issues`):
  eight times between 2026-09-25 and 2026-12-04 a stopped run closed with a
  question and a recommendation, or began new work right after the stop. Two
  exceptions each happened once: a maintainer who asks for a judgement gets
  the question even after a stop, and "continue", said to a run that has only
  holds left, approves each held draft's recommendation.
- **A filing's state is a run parameter, and the default is Todo (revised
  2026-09-05).** LOOP.md's invariant already put every issue the loop files
  into the scope at creation, but said nothing about the STATE it is created
  in — and `next` never selects from Backlog. GitHub puts a
  new issue in Backlog (ADR-0239). On 2026-09-04 the loop filed two follow-ups from the builder of
  PR #3450. The history of the tracker used then shows that both entered
  Backlog, its default for a new issue, at 14:06Z. The loop merged #3450 at
  14:16Z, reported `none ready` and stopped. Someone moved the follow-ups to
  Todo by hand at 14:42Z. Earlier loops had filed five issues directly in Todo
  and built them. The loop that filed the first on 2026-08-30 moved it to In
  Progress on 2026-09-01. The default had changed the outcome without an
  explicit policy. The maintainer decided to make the choice an option.
  `loop-issues --file-as todo|backlog` names the state for EVERY filing seat —
  the orchestrator's own (step 5's promotions and relayed follow-ups) and the
  children's (`unit`'s filing seat, `seed-project`, `seed-issue`), which read
  it from the dispatch prompt's per-dispatch facts. `todo` keeps a filing in
  scope in the only sense that matters to the loop (selectable by the next
  iteration's `next`, with no special handling in the iteration that filed
  it); `backlog` holds the loop's filings for the maintainer to review before
  any of them is worked. The default is `todo` because the invariant already
  says a filing is in scope at creation, and "in scope but unselectable" is
  the contradiction this revision removes. The value has one home, the loop
  input, like every other run parameter (step 6; ADR-0218's ledger retirement
  is the same rule) — it is never written into a ledger line, an issue body or
  the description of a label, so a seeded audit's improvements read it from
  their own dispatch, not from the research issue that told them to file.
- **The ledger has a single writer per unit: the merge owner.** `PROGRESS.md`
  is untracked (ADR-0110); after a unit's PR merges, the orchestrator appends
  the result to the main worktree's copy and adds
  `verification-pending` to the issue. The merge leaves the issue open.
  Only the checks that the plan requires after the merge permit closing the
  issue as completed (ADR-0239). Unit PRs never touch the ledger
  (parallel PRs would conflict on it by construction).
- **A run carries only the issues of its own repository.** That is the
  repository that the checkout's `origin` names. The orchestrator and its
  children then follow one `AGENTS.md` and one loop manual (ADR-0250). Work
  that belongs in another repository gets a run in a checkout of that
  repository.

**Workflow and continuation are separate.** `loop-issues` supplies the scoped
issue workflow; Codex's explicitly requested goal supplies continuation across
turns. The runtime's continuation context retains the current invocation and
its explicit amendments; the goal's objective remains an outer bound, not an
editable run-parameter store or a second issue ledger. Completion requires the goal's bounded outcome, settled owned
PRs, and recorded results; no ready issue does not imply a broader project goal
is complete when dependencies or human decisions remain. An ordinary skill
invocation does not create a goal, bypass approval, or authorize a recurring
automation. Native subagents provide per-unit isolation without creating
separate user-owned tasks. The generated `agent-runtime` view binds these
mechanics for each runtime (ADR-0053, ADR-0087).

Encoded as `LOOP.md` (the orchestrator prompt), the existing `next` and `unit`
commands, and the `PROGRESS.md` ledger. Refines ADR-0054 for the desktop app.

## Alternatives considered

- **`/clear` at the top of each iteration (ralph in one session).** Rejected as the
  default: `/clear` resets the conversation the loop runs in, so `loop` cannot reliably
  survive it, and it discards in-session learnings unless they were written to files
  first. Kept as an option where the tool can loop across a reset.
- **One long `loop` session with no isolation.** Rejected: the loop's own context
  accumulates every unit and rots — the failure the design exists to avoid.
- **Batching several issues per iteration.** Rejected: it invites context exhaustion,
  half-finished states, and premature "done"; a unit stays one issue.
- **Terminal-only (ADR-0054 unchanged).** Rejected as the sole model: it does not serve
  development from the desktop app.

## Consequences

- A `LOOP.md` orchestrator, a `PROGRESS.md` treated as re-read external memory (not a
  passive log), and `next` / `unit` referenced from it.
- Under the default `--file-as todo`, a loop that files follow-ups keeps
  running on them, except the ones that a run started with
  `--file-into new-label` sets aside under a label of their own (ADR-0239); a maintainer
  who wants to read the loop's filings before it works them starts the run
  with `--file-as backlog` and promotes by hand, by moving an issue to Todo. An
  issue that a person opens also waits in Backlog. The
  rule lives in the operating docs and their pins
  (`packages/harness/src/harness-pins.test.mjs`).
- Subagent-per-unit uses more tokens than a single session (multi-agent flows run
  several times the token cost); the tradeoff buys fresh context per unit.
- The orchestrator must keep `PROGRESS.md` compact (a rolling summary, not an
  ever-growing dump) so re-reading it does not itself become a rot source.
- A loop is sequential: one unit at a time, unless the maintainer starts it
  with `--parallel` (ADR-0272). Otherwise units run side by side only when the
  maintainer starts another loop; those drivers are fenced per unit (ADR-0075,
  ADR-0180, ADR-0184).
- Depends on GitHub Issues + `PROGRESS.md` as work/result authority (ADR-0054);
  tooling-only, no runtime impact.

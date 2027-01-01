# 0218 — Free-text instructions are seeded into a project of perspective-scoped research issues plus one consolidation gate, and the existing loop carries audit, filing and implementation

Status: Accepted (2026-09-03); revised in place 2026-09-04 — the
seeded project's identity moved out of the ledger and into the loop input: the
ledger line, its compaction carry-forward and the `seed` kind are retired;
amended 2026-12-31 — a project is a set of GitHub issues; amended
2027-01-01 — that set is a GitHub Project

## Context

The backlog loop (`LOOP.md`, ADR-0058) works a scope, which is the URL of a set of
issues (ADR-0239). It takes one unit per iteration, and
every part of the chain after the first issue exists is already mechanised.
`next` selects by cleared blockers and build order, and `unit` drives a unit. A
research-only unit ends in an audit report plus filed improvement issues, and
every issue that the loop files gets a home at creation (ADR-0239). What the
loop cannot do is start from an instruction. A maintainer who wants
“Inspect and refactor the entire codebase” has to set up a scope, decompose the
instruction into audit issues, add an ordering issue, and only then run the
loop. The team set up the July 2026 quality sweep by hand in that way. Each of
fifteen research issues examined a different aspect of the codebase and led to
improvement filings. A final consolidation issue removed duplicates and set
priorities. That structure worked. The manual work was in setting it up.

Two properties of that shape are load-bearing. First, a whole-codebase audit
as ONE unit is too big for a fresh agent to finish reviewably — the sweep
split it by perspective (architecture, schema, security, tests, …) so each
audit could enumerate its population in full and report an explicit
“Verified · No issues” list. Second, the improvements an audit files must not
start until every audit has finished and the set has been reconciled — two
audits on adjacent seams file overlapping findings, and an unreconciled wave
implements duplicates.

## Decision

The procedures that plan, select and loop over issues are kept in the
maintainers' private repository since 2027-01-01 (ADR-0239). `LOOP.md`, `loop-issues`, `next`, `seed-issue` and `seed-project`
below name those procedures. What one issue needs from the claim to the record
of the result is in
[Deliver one issue](../../harness/.apm/skills/ship-issue/references/DELIVERY.md).

**A free-text instruction is seeded, not looped.** A `seed-project` procedure
turns the instruction into issues and nothing else. It creates one
GitHub Project, one research-only issue per perspective, and one
consolidation issue that every research issue blocks. The research issues do
not depend on each other. Each carries the filing contract for the improvements
that it will file: in the same Project, related to the research issue, and
blocked by the consolidation issue.

**A project is a GitHub Project.** The loop takes its URL as the scope
(ADR-0239), so the Project is both the group and the scope, and nothing else
has to be kept in step with it. Its readme states the purpose, which
`loop-issues` reads to decide whether a finding belongs there. The
consolidation issue holds the instruction verbatim in a code block and names
the Project's URL. That is where a repeated seed finds both.

**The consolidation issue is filed first and stays in Backlog.** Its blockers
can be set only once the audits exist. If it were ready before then, another
driver could take it with nothing to consolidate. It gets its state after
every audit is set as its blocker and the blockers have been read back.
Blockers are GitHub's own dependencies, and "related" is a reference in the
body (ADR-0239).

One finding is the exception. A bug of the application that lies outside the
purpose of the seeded project gets the bug label that ADR-0239 describes. It
names the research issue as related, the consolidation issue does not block it,
and the consolidation's plan has no row for it. The consolidation orders the
improvements of the seeded project only. A bug that waited for it would keep
the run that carries the bug label waiting for an unrelated plan.

The consolidation unit dedupes, prioritises, sets blockers between
improvements where order matters, retires findings the maintainer declines,
and its own completion is what unblocks the implementation wave. Ordering is
therefore mechanical — `next`'s existing blocker-and-build-order rule
produces audits → consolidation → implementations with no new selection
logic.

**An instruction that fits one unit is seeded as one issue.** A project of
audits is the wrong weight for "fix this" or "add that". `seed-issue` turns
such an instruction into a single issue and returns its URL, which the loop
carries as an issue scope (ADR-0239). How a seeded issue is written is its job —
the `Type` line `unit` reads, a body that follows the repository's GitHub issue
templates (bug report, task or feature request, ADR-0239), verified facts
kept apart from what the instruction only asserts, because the next reader is a
fresh drafting agent that treats the issue's claims as hypotheses — and
`seed-project` refers to it for its research issues rather than restating it.

**The maintainer can delegate the choice with `loop-issues --seed`.**
A maintainer may know the outcome before knowing how many units it takes.
The child uses the same one-unit assessment as `seed-issue` to choose
between an issue and a project. A file count would overstate changes
that regenerate many copies. Trying to file an issue first would miss a
project created on an earlier run if the estimate changed. Looking for
the exact instruction in both kinds of scope first preserves that choice.
An incomplete search or competing matches leave the scope unresolved.

Projects can fund several audits and implementations. Keeping both
explicit flags lets the maintainer control that cost. An oversized
`--seed-issue` request still creates nothing, and a filing error gives
no evidence about the size of the change.

**A seed files only in the repository of its checkout.** An auditor can find a
problem whose fix belongs in another repository. It reports that finding
instead of filing it, because a loop carries only issues of its own repository
(ADR-0239). It also reports a finding that must not be public.

**All three flags lead to the same scoped loop.** In iteration 0 a fresh
child runs the chosen procedure, `seed-project` or `seed-issue`. The child
reads the applicable architecture guidance. The seed
returns a URL — of the label or issue it created, or of the existing one
that carries the instruction verbatim — and the loop starts its next wake with
the same invocation, the seed flag replaced by that URL. From there on the run
is an ordinary scoped run, and the identity of what was seeded lives where
LOOP.md already keeps every run parameter: the loop input, and nowhere else.
`seed-project` is dispatched by the loop's child, so it is model-invocable like
`unit`, and so is `seed-issue`. Resuming after the session ends is the same
seed command again. The seed's search for the exact instruction returns what
already exists, so the ledger records nothing about seeds and its compaction
carries nothing forward. The search counts only issues whose author can write
to the repository, because anyone can paste the instruction into an issue of
their own. The search index can lag, so the seed also reads the newest issues
directly.

The first shape of this decision recorded the project in the ledger as a
`seed` line keyed by the instruction, read by every later iteration. That
put a run parameter in the file LOOP.md reserves for results, and it opened
three holes the input-rewrite closes: two loops started on one instruction
at once both missed the line and seeded twice; an append lost in the
compaction's swap window forced a reseed; and a second machine never had
the line at all. The verbatim search already established whether the
project existed. The loop retired the redundant cache on 2026-09-04.

**The consolidation issue's draft meets the ordinary Gate 1, and what that
gate approves is the wave.** Its unit is research-only: the draft carries one
row per filed improvement (keep or retire, priority, ordering chain), so the
approval is of which improvements ship and in what order, and the build
applies that table to the issues. The gate sits after the audits so the plan is
read once, against the findings, rather than before them against a guess. In
an attended run the maintainer reads the table and approves it. In an
`--autonomous` run the draft is treated as any other draft (ADR-0079): the
run decides the table as the draft recommends, writes the decisions on the
issue and in the close report, where the maintainer can overturn any one,
and holds the draft only for a condition that holds any draft.

**The maintainer stops at the consolidation issue by putting the
`needs-human` label on it by hand.** The label holds a draft at Gate 1 in
every run (ADR-0239). `seed-project`'s report names this way to stop, and the
seed adds the label itself only when the instruction asks for the
maintainer's decision on the wave, which is the test `seed-issue` applies to
any issue.

**`--max-units` is the brake on an unattended wave.** The flag counts unit
starts, so a bounded run closes before the wave or inside it. An unbounded
run carries the wave, which is what seeding a project asks for. Each issue of
the wave still meets its own Gate 1 and Gate 2.

**The seed writes the work and its evidence into the issues, and leaves the
loop's rules and the maintainer's questions out.** `LOOP.md` and
`loop-issues` hold the
rule on who approves, what needs a human and when a run stops, and an issue
body that restates that rule outlives it. What the maintainer has to decide
about a wave is known only after the research has run, so it is the
consolidation unit's draft that finds it.

Text that states a blocker names the issue that holds the field, as the table in
`seed-project` step 5 shows. All three research units of one seed read the bare
form “set blockedBy on consolidation issue 7” backwards.

## Alternatives considered

- **A plan file as the backlog** (the Ralph pattern: `frankbria/ralph-claude-code`'s
  `fix_plan.md`, the `ralph-wiggum` plugin's stop-hook loop, `obra/superpowers`'
  writing-plans → executing-plans) — rejected. Those loops keep state in a
  file the agent rewrites each iteration and carry no per-issue human gate.
  This loop keeps its state in GitHub issues and in files that no single unit
  owns (ADR-0058, ADR-0110), and the two human gates are per unit; a second
  state store would fork the loop.
- **One audit unit for the whole instruction** — rejected: the 2026-07 sweep
  measured that a whole-codebase audit does not fit one reviewable unit, and
  a single audit cannot hand its perspectives to separate units.
- **Seed the project as a label** — rejected: a label has no end, its
  description holds at most 100 characters, and it stays in the list of labels
  after the work is done.
- **The seed labels the consolidation issue `needs-human`, so that every run
  waits for the maintainer there** — rejected. The concern was an unattended
  run that files tens of improvements and implements them all with no human
  having read the set. On 2026-12-16 an autonomous run held a project's
  consolidation issue at Gate 1. The hold comment gave the label as its
  only reason. That issue blocked all 21 improvements filed during the
  research, so the run had nothing left to carry. The seed had also written the rule into the issue:
  its body said that an autonomous run stops there, named the maintainer as
  the one who approves the table, and listed seven questions for the
  maintainer before any research had run. The maintainer's instruction of
  2026-12-17 says that the question which arrived had nothing in it
  to decide, that the label belongs on an issue that needs a human judgement,
  and that the number of unattended implementations is bounded by
  `--max-units`. The same instruction sets what an autonomous run holds at
  three conditions (ADR-0079), because a list that names subjects, secrets
  among them, lets a run hold the same draft although the project's
  instruction had already decided the matter.
- **A new loop entry (`loop-audit`) with its own procedure** — rejected: LOOP.md
  names one entry spelling on purpose (hand-copied loop prompts were
  measured drifting); seeding is a pre-step that yields a scope, not a
  second loop.

## Consequences

- `loop-issues --seed-project "<instruction>"` is a complete instruction: the audits, the
  filing, the consolidation and the implementation follow with the loop's
  existing gates and liveness, and a maintainer can instead run
  `seed-project` alone to create and inspect the project before looping.
- Two loops started on the same instruction within the seed's own window
  can still create two projects, or two issues. Nothing makes either unique. The window
  is one seed dispatch wide, and the second one is
  visible in the seed's report; that residue is accepted over a machine-local lock,
  which would not reach a second machine.
- Improvement issues filed by seeded audits are blocked by construction
  until consolidation completes; a maintainer who wants one earlier removes
  that block by hand, visibly. A bug that an audit files under the bug label is
  not blocked, and a run scoped to that label can take it at once.
- The `needs-human` label is a general opt-in: any issue may carry it to force
  an attended Gate 1, seeded or not. A consolidation issue takes it by the
  maintainer's hand, as the seed's report says.
- An unbounded autonomous run on a seeded project opens the wave without a
  pause and carries it until no eligible issue remains. The drafts that it
  held on the way are listed at the close.
- Risk: the seed's perspective decomposition is a judgement the model makes
  from the repository's own boundaries; a poor split shows up as overlapping
  findings, which the consolidation unit exists to absorb. Its report is the
  place to learn a better split for the next seed.

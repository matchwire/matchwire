# 0272 — One loop carries several file-disjoint units only when started with --parallel

Status: Accepted (2026-12-10, revised 2026-12-24)

## Context

By default a driver works on one unit at a time (ADR-0058). An earlier
instruction about independent branches led one driver to start three
units without a request for parallel work. The maintainer wants to set
the count explicitly, with two slots for a bare `--parallel`.

A draft already lists the files it expects to change for the neighbour
scan (ADR-0180). That list can prevent a known overlap before either
builder needs to test a combined tree (ADR-0184).

## Decision

The procedures that plan, select and loop over issues are kept in the
maintainers' private repository since 2027-01-01 (ADR-0239). `LOOP.md` and `loop-issues`
below name those procedures. What one issue needs from the claim to the record
of the result is in
[Deliver one issue](../../harness/.apm/skills/ship-issue/references/DELIVERY.md).

**1. One option sets the number of slots.** A loop owns one unit at a
time unless the maintainer asks for `--parallel` (ADR-0058). That option
gives the loop two slots. An integer of at least one immediately after it
sets the count instead. A scope URL or another option still belongs to
the invocation, so the maintainer can put the arguments in any order.
Reject an invalid or ambiguous count, a repeated option or a separate
flag for the count before any write. Show the correct form so the
maintainer can retry without wondering how much work the loop started.

A run scoped to a single issue starts with that issue. Only the issues that
the run itself files can fill its other slots. Issues that
`--file-into new-label` sets aside stay outside the run (ADR-0239).

**2. A slot runs from claim to record.** A unit retains its slot while
it awaits Gate 1, its build or Gate 2. Recording the outcome, releasing
a duplicate, holding the draft or pausing for an outside event frees the
slot. The separate `--max-units` budget counts starts (ADR-0223).

**3. Compare files before the first build.** Drafts can run together
because each writes only its own spec and issue. Keep the planned files
in the spec, including shared indexes and generated files. In approval
order, check the next build against active builds and earlier approved
units in this invocation. Use their planned files and actual changes.
An overlap or unreadable list delays that build until the other unit
releases its slot. Approval order prevents two overlapping units from
waiting for each other.

**4. Each PR can merge when ready.** Starting A first tells us nothing
about whether B changes the same files. Waiting for A delays B even
when the two diffs remain independent. Each builder checks actual
overlap before opening its PR. When main advances, the driver checks
each open PR against the changes that landed (ADR-0184). These checks
apply equally on a retry or resume.

**5. The orchestrator stays single.** One context writes the ledger, asks
Gate 1 questions (several that wait together go out one at a time, each
naming its key, ADR-0079), watches each PR and retains per-unit state in the runtime's
continuation context (ADR-0087). A stop naming the current task ends
selection and keeps every owned unit until its PR merges or closes.

The procedure's one home is the `--parallel` item of `loop-issues`; `LOOP.md`'s
invariant, `AGENTS.md`, `agent-runtime` and `unit` point to it.

## Alternatives considered

- **Separate options for enabling parallel work and setting the count.**
  With `--parallel --max-parallel 3`, the maintainer must remember two
  names and what happens if they supply only the second. `--parallel 3`
  expresses the same choice in one place.
- **Always require a number.** This would reject a bare `--parallel` even
  when the maintainer wants the default of two.
- **Check only the post-build diffs (ADR-0184 as it stands).** By the time the
  overlap shows, both builds have already run together. The actual diff stays
  as the second net for a wrong declaration.
- **Infer overlap from the issue text before drafting.** An unmeasured guess
  that misses drive-by repairs and generated copies.
- **Serialise drafts and parallelise builds only, or the reverse.** Drafts
  cannot collide, so serialising them loses time for nothing; builds and
  Gate 2 are where the time goes, which is what the maintainer asked to
  overlap.
- **A script that computes the intersection.** `unit` step 6 already uses
  `sort` and `comm -12`; a tool would bring its own guard and tests.
- **Hold PRs in dispatch order.** This can force an independent change to
  wait for a slow build. It also cannot account for changes that land
  outside this invocation.
- **Put the rule in `LOOP.md`.** Its byte budget would force unrelated rules
  out to ADRs, risking their reading; the flag's own item already hosts the
  run-shape rules of its siblings.
- **Revise ADR-0058 in place only.** The earlier choice not to add a counted
  parallel path and its reversal are kept in a record of their own,
  so both decisions and their reasons stay traceable; ADR-0058 carries only
  the exception and a pointer here.

## Consequences

- A `--parallel` run can put two full `pnpm check` gates on one machine at
  once. The test lanes' floor was measured with one gate per machine, and the
  same measurement shows sibling sessions stretching a correct test's
  wall-clock time (ADR-0178), so timing-sensitive tests may flake more. No
  lock is added. `unit` step 7 has the builder rerun a failed test alone, and
  that rerun separates a flake from the diff. Alone means the failed test file
  or its package's test command, with no other check running in that worktree.
  The builder records the one-minute load average beside each suspected flake
  in the PR body. In December 2026 three units (#8219, #8246 and #8265)
  reported a full local check that failed on an overloaded machine, two of
  them with a load average above 100. Each reran some or all of the failed
  tests alone and saw them pass. One of them also ran the full check four
  times without a pass and left the verdict to CI. Whoever next decides on a
  lock reads the PR bodies that name a suspected flake. The load average
  leaves step 7 when this record states that decision.
- Two PRs may merge before the driver observes a change on main. The
  checks on open PRs reduce this risk without guaranteeing serialization.
- Units that share generated copies or an index table, such as two harness
  units or two ADR-adding units, still build one at a time even under the flag.
- Semantic collisions between file-disjoint units, such as one changing a
  function the other calls, are not caught before merging; `main`'s CI and
  the daily reading of its reds keep that job.
- No end-to-end parallel trial gates this decision. Every `--parallel` run's
  close report states the most units it held at once and how many builds
  waited on an overlap, so the field runs are the check.
- Consumers receive the procedure and its skill together when they update
  their APM pin (ADR-0250).

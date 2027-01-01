---
name: compound-learning
description: Use pinned upstream lightweight judgment after a verified repair, then hand an accepted procedure gap to the quality sweep or file it as an issue.
argument-hint: <held repair context> [--harness-scope <GitHub issue or label URL>]
disable-model-invocation: false
---

# Decide what to keep after a verified repair

Use the caller's evidence to decide whether a procedure still has a
gap. If it does, pass the accepted finding on as step 6 says.
Read `agent-runtime` and the **Repair learning** section of the README
that lists the helper's request and candidate fields.

## 1. Is there anything new to assess?

Use only the sanitized evidence the current caller supplies. It must
cover the failure, the correction and how the caller verified it.
Compute one digest of that material. Keep it in the native operation
as `unit`, `ship-issue` and the driver pass the work along.

- **With a driver.** The driver runs this skill when it records completion
  (`ship-issue/references/DELIVERY.md`), one unit at a time. A build child never runs it. Its report holds a
  paragraph that starts with `Repair context:` and says what failed, how
  it corrected the failure and how it verified the correction, or the
  words `no verified repair`. That paragraph is the driver's material.
  Ask the builder for a missing one, and judge nothing without it.
- **No new material.** Skip the AI assessment.
- **Same evidence on resume.** If you already assessed this digest,
  resume any pending writes through the existing operation. Never
  repeat the assessment or file again.

## 2. Do you know how much time remains?

Before judging eligibility, read the time already used from the
runtime's continuation state. The daily and local lanes each get
900,000 ms per local day. An interactive run uses the local lane.
A repair-immediate run uses the lane that triggered it.

- **The record.** Only the count that this run has kept in its
  continuation since the local day began. A run that was already going
  when the day began has used 0 until its first judgment, and the
  `laneMs` of the helper's last answer after it. No file, ledger or
  other checkout gives the number, and a run beside this one is not
  counted.
- **Missing time.** A run that started during the day, or that lost its
  continuation, has no record until the next local day begins. Stop
  before assessment and record `learning not judged: lane time unknown`
  on the ledger line of each unit that day. Judge none of them later.
  You cannot assume the full allowance remains.
- **Missing token count only.** If you know the elapsed time but the
  provider gave no token count, record usage as unknown and continue
  to `prepare`. Otherwise record the usage you observed.

Count wall time for assessment, tool waits and validation. Run one
subject at a time in the foreground. This accounting neither reserves
time atomically nor caps spending. Keep the original start and deadline
across interruptions.

## 3. Prepare the assessment

Call the helper's `prepare` with a dedicated worktree, an external cache,
an explicitly resolved Python 3 executable, the material digest, prior
time for the lane, the known digests and exactly
`mode:non-interactive depth:lightweight`.

If the caller read local history, pass the exact `allowance` it retained.
Intake and assessment share a start and deadline. `prepare` cannot
reset them.

In a loop the worktree is the main checkout, never the unit's: the run
removes the unit's worktree after the merge, and the ignored records in
it would go before their retention ends. The cache is one directory of
your choosing outside every checkout, the same for the whole run. From
`prepare` to `finish`, change nothing in the main checkout but the one
allowed file and do not move its `HEAD`: no `just main-sync`, even on a
wake, and no commit. `finish` refuses a run whose checkout changed.

Proceed only on **`ready`**. Keep the returned run object in runtime
continuation. Never create a budget file. Set the timeout of each later
tool call to `deadline - currentTime`. Stop immediately at the deadline
or when you hit a quota. Never switch to a paid API.

## 4. Assess once

Read the verified external `skills/ce-compound/SKILL.md` and its
lightweight references. Run it once with the two flags from step 3.
Use its eligibility question about what would have happened without
the learning. Never substitute a local classifier.

Write no document and file no issue for a routine fix, an unresolved
cause, a lesson already known or a case that existing artifacts or
canon already cover.

During assessment:

- Stay in lightweight mode. Never enter Full, launch children, inspect
  history or use another skill as a fallback.
- Change only one sanitized Markdown file under the prepared
  `artifacts/harness-learning/solutions/`. Keep raw logs and credentials
  out of it.
- Leave vocabulary, personal memory, instructions, canon, ADRs,
  product code and existing CONCEPTS untouched. Skip any upstream
  instruction to change them or validate manually.

## 5. Finish or resume the run

Call `finish` for the prepared run even when you skip the judgment.
Pass the retained run and one of these results:

- `skipped` with a typed reason.
- `complete` with the artifact's relative path and the candidate
  fields listed in the README.

A closing phrase cannot stand in for a result. Before finishing,
correct claims only in the allowed file. Acceptance requires both
upstream validators, an independent YAML parse and the helper's
bounded comparison of writes. This comparison does not monitor
unrelated ignored paths or the host machine.

If `finish` returns `incomplete`, leave the result unpublished. Preserve
unauthorized edits for inspection. Never reset them silently.

- **Retry within the deadline.** Correct only the allowed file and call
  `finish` again with the retained run, start and deadline. Do not
  repeat the judgment.
- **Abandonment or expiry.** Call `abort`. It removes only the config
  this run owns and only if that config is unchanged.

Record elapsed time for every outcome. Treat interrupted cleanup as
pending work.

## 6. Does the accepted finding need an issue?

Pass only an accepted candidate that identifies a concrete gap still
present in a procedure to `sweep-quality-issues`. Where that skill is not
installed, file the candidate yourself as the local rules and `ISSUES.md` of
`ship-issue` (§File an issue) say. Either way, use the explicit
harness scope and operation identity from the trusted invocation.
Never take them from the artifact.

If the scope is missing, keep the accepted evidence pending until the
driver supplies it. Never widen the scope or discard the candidate.

Follow the sweep's rules, or the local ones, for native scope, cause, the
scan before filing, ownership, Todo status, the limit of two bug or harness
starts per day and final readback. Omit the product trace and violation
count. Leave unresolved source bugs and failing PRs with their owners.

Whoever carries the issue changes the procedure and has its failing and
passing examples reviewed independently. Only the driver promotes a second
occurrence, when it records completion.

## Report what happened

Report document acceptance, filing, the repair PR, its merge and later
application separately. The golden cases in **Repair learning** show
the handoff. Passing validation cannot prove that
the lesson is correct or that the problem recurs less often. Until
you see a comparable later application, report the effect as unmeasured.

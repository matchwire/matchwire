---
name: review
description: Review the current working-tree diff for bugs and quality
disable-model-invocation: false
---

# Review a change

Start with the Stop hook's checks. Then compare the diff with the
spec and try to make each new or changed test fail. Report what you
found. Leave the working tree and history as you found them unless
someone asked you to make changes.

## Run the checks first

Read the target checkout's `harness.config.mjs`. Run each
`stopGate.checks` command in order under its `launcher`. By default
there is no launcher and the commands are `pnpm agents:check`,
`pnpm lint` and `pnpm typecheck`, in that order. These are the checks
that `ship-issue` requires before a push.

## Read the diff and the spec

- Apply the local review criteria in `.claude/REVIEW.md` and follow
  the guidance it references. Check correctness, type safety, missing
  edge cases and obvious ways to simplify the change.
- Read `AGENTS.md` and the spec policy it names. If it selects external
  plans, first review the proposed or published body and diff using
  only public evidence. Follow the local rubric for missing inputs.
  Outside authors need no private plan. For maintainers review the
  approved plan separately under that policy. Otherwise use the local
  plan. When a plan applies, read the applicable template and compare
  the diff, spec and evidence with its requirements. Report missing
  requirements, verifiers and
  mappings from research criteria to the plan. Distinguish a justified
  exception from a check nobody ran.

## What changed?

Use each case that applies. You can introduce a temporary fault, run
the relevant checks and undo the fault without asking. Report what
you tried and what happened. Restore every probe, including generated
files. If you ran a generator, run it again after undoing the fault.

If the permission check refuses a fault, do not try it another way.
Report the command, the refusal and each fault you did not plant. Read
the author's logs for those behaviours and report each behaviour that
has no log of the named test failing on the author's fault. Finish the
rest of the review.

### A check forbids a match

For an added or rewritten guard that expects no matches, introduce
the case it should reject and run it. This includes sweeps, lists of
banned tokens and checks of a registry. Report any case that slips
through. Reading the guard alone cannot show what it misses.

Try at least these cases:

- Use the spelling in the code, even if the ADR spells it differently.
- Rename a field that the caller can rename.
- Widen a container one level below the assertion.
- Try each case the guard says another check covers.

### The author added or changed a test

Break the behaviour each test claims to protect. Ask two questions
about that same fault (ADR-0264).

1. **Did the test miss it?** Report a test that still passes.
2. **Does an existing check already catch it?** Report duplicate coverage.
   Look at the typecheck, lint, the checks in `pnpm check` and other tests.

These findings give the author evidence. They grant no permission
to delete a test.

### A criterion relies on an existing check

If the diff adds or changes behaviour and the criterion cites an existing
check in place of a test, break that behaviour. Run the named check and
confirm it fails.

### The PR only deletes tests

Read the row for each test in the PR body. Compare it with the retirement
rules that `AGENTS.md` names. Include any tests the author combined or
moved to a lower layer. Use the PR's CI run to settle the rest (ADR-0264).

## Report the findings

Group findings by the local rubric's severity and include any impact
summary it requires. Leave CI reporting instructions to CI.

Before requesting human review, inspect the full file list and diff
size. Explain why each generated copy is needed. Require the author
to remove any unnecessary copies before handoff.

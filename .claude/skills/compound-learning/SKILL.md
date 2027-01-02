---
name: compound-learning
description: After a verified repair, judge whether a written procedure still has a gap, then hand an accepted gap to the quality sweep or file it as an issue.
argument-hint: <held repair context> [--harness-scope <GitHub issue or label URL>]
disable-model-invocation: false
---

# Decide what to keep after a verified repair

Use this skill after a repair has been verified. From the evidence that the
caller gives you, decide whether a written procedure still has a gap. If it has
one and the helper, the command that checks your result, accepts that result,
pass the gap on as step 6 says.

Before you start, read `agent-runtime` and the section **Repair learning** of
the README that describes the helper. The section lists the fields of the
helper's request and of a candidate, which is the description of a gap that you
hand over. "The README" below means that section.

## 1. Is there anything new to judge?

Use only evidence that the caller gives you and from which secrets and private
data have been removed. Do not look for more evidence of the failure yourself,
for example in logs or in the history of a session. Nobody has removed such
data from what you would find, and the data could reach the document that you
write. If you repaired the failure yourself, your own account of the repair is
the evidence. Remove secrets and private data from it first.

The evidence must say what failed, what corrected the failure and how the
caller verified the correction. Compute one digest of the evidence about one
repair. Keep it in the continuation context, which is what your runtime carries
from one turn of this run to the next, even after it shortens the conversation.
Keep the digest there while the work passes from agent to agent and through the
skills `unit` and `ship-issue`. It shows later whether you have already judged
the same evidence.

- **With a driver.** The driver is the agent at the top level of a run. It
  takes an issue from start to merge and gives the draft and the build to child
  agents. It runs this skill when it records that the work on an issue is
  complete, one issue at a time. `ship-issue/references/DELIVERY.md` has that
  step. A child agent that builds must never run this skill, because only the
  driver keeps the count of the time that judgments have used.
  - The report of that child agent contains a paragraph that starts with
    `Repair context:`. The paragraph says what failed, how the child agent
    corrected the failure and how it verified the correction. If there was no
    such repair, the report contains the words `no verified repair` instead.
  - That paragraph is the driver's evidence. If the report has neither the
    paragraph nor the words `no verified repair`, the driver asks the child
    agent for the paragraph and judges nothing without it.
  - If the report says `no verified repair`, the work of the child agent gives
    the driver nothing to judge. A repair that the driver made itself after
    that report is separate evidence, and the driver still judges it.
- **No new evidence.** Skip the judgment. It would use time and could not find
  anything new.
- **The same evidence again.** When you resume, you may find that you have
  already judged the evidence with this digest. Do not judge it again and do
  not file a second issue for it, because the work would be done twice. If a
  write is still pending, such as creating the issue, complete it as part of
  the operation that you recorded for it. `agent-runtime` §Tracker writes says
  how to record one.

## 2. Do you know how much time has been used today?

The time of each judgment is added to one of two separate counts, the daily
lane or the local lane. Each lane has 900,000 ms per local day. Before you
judge, read from the continuation context how much time your lane has already
used today.

- A run that a daily schedule starts uses the daily lane.
- A run that a person starts uses the local lane.
- A run that starts a repair as soon as a failure is found uses the lane of the
  run that triggered it. It gets no time of its own.

Use only a number that this run has counted itself since the local day began.
If the run was already going when the day began, the lane has used 0 until the
run's first judgment of that day. After that, use the `laneMs` in the helper's
last answer. No file gives you this number, not even `PROGRESS.md`, which
records the result of each issue. No other checkout gives it either. The time
that another run uses beside this one is not counted.

- **If the time is unknown.** A run that started during the day, or that lost
  its continuation context, does not know the time until the next local day
  begins. You cannot assume that all 900,000 ms remain. A run that ended
  earlier that day, or this run before it lost its context, may have used some
  of them.
  - Stop before the judgment. For each issue that you complete that day, record
    `learning not judged: lane time unknown` on its line in `PROGRESS.md`. The
    command `just progress-append` writes that line.
  - Do not judge the repairs of any of these issues later.
- **If only the number of tokens is unknown.** When you know the elapsed time
  but the provider did not report a number of tokens, record the usage as
  unknown and continue with step 3. The limit applies to time, not to
  tokens. When the provider reports the usage, record it.

Count all the time that passes during the judgment, the waits for tools and the
validation. Judge the evidence about one repair at a time, in the foreground.
Two judgments at once would both rely on the same remaining time.

After an interruption, keep the original start and deadline. A new start would
give you time that the lane does not have. The count does not reserve time
against other runs, and it does not limit what a run costs.

## 3. Prepare the judgment

To set up the judgment, call the helper's `prepare` with all of these:

- a dedicated worktree
- a cache directory outside every checkout
- the absolute path of a Python 3 executable
- the digest of the evidence, in the field `material`
- the time that the lane has already used
- the digests that are already known
- exactly the flags `mode:non-interactive` and `depth:lightweight`

If the caller has read the history of agent sessions with the helper's
`local-read`, also pass the exact `allowance` that the caller kept. It is the
field of the answer to `local-read` that holds the start, the deadline and the
time used before. Reading the history and judging it share one start and one
deadline, and `prepare` cannot reset them.

- **The worktree in a loop.** When a loop carries one issue after another, use
  the main checkout as the worktree, never the worktree that was made for the
  issue. The run removes that worktree after the merge. Git ignores the
  document that you write there, so it would be lost before the end of the
  period for which it must be kept.
- **The cache.** Choose one directory and use it for the whole run, so that the
  helper does not download the same files again. They are a fixed version of
  `ce-compound`, a skill of another project that you use in step 4. The helper
  compares them with known checksums.
- **The checkout during the judgment.** From `prepare` to `finish`, the
  call in step 5 that checks the result and cleans up, change nothing in the
  checkout that you gave to `prepare`, except the one document that step 4
  allows. Do not commit there or move its `HEAD` in another way.
  `finish` refuses the result if the checkout has changed. If it is the main
  checkout, do not run `just main-sync` either, even when an event wakes you,
  because that command updates the main checkout.

Start the judgment only if `prepare` answers `ready`. Any other answer means
that there is nothing new to judge or that the judgment could not be prepared.
The `reason` in the answer says which. Keep the run object that `prepare`
returns in the continuation context. `finish` needs it, and so does `abort`,
which cleans up without a result.
Never create a file to record the time that you have used. It could disagree
with the count in the continuation context.

Set the timeout of each later tool call to `deadline - currentTime`. Stop
immediately when the deadline arrives or when a provider's quota is used up.
Never switch to a paid API, because nobody has approved that cost.

## 4. Judge once

In the cache, read `skills/ce-compound/SKILL.md` and the references that it
names for lightweight mode. Run this copy of `ce-compound`
once with the flags from step 3.

`ce-compound` has its own test for whether a lesson is worth writing down. It
asks whether an engineer who reads the finished code, but not the lesson, would
still be likely to repeat the mistake or much of the investigation. Apply that
test as `ce-compound` states it. Never replace it with a rule of your own,
because your rule would accept different lessons.

Write no document and file no issue in any of these cases, because the
document would say nothing new or would name a cause that nobody has
confirmed:

- The repair was routine.
- The cause is still unresolved.
- The lesson is already known.
- The existing files or the canon already cover the case. The canon is the
  documents that say what the product must do, such as `docs/product-canon.md`.

During the judgment:

- Stay in lightweight mode. Never use the Full mode of `ce-compound`, start
  child agents, inspect history or turn to another skill when something fails.
  Each of these takes more time or adds evidence that the caller did not give
  you.
- Change only one Markdown file, under `artifacts/harness-learning/solutions/`
  in the worktree that you prepared. Keep raw logs, credentials and private
  data out of it, because the file remains after the judgment.
- Do not change any list of the project's terms, personal memory, instructions,
  canon, decision records, product code or an existing `CONCEPTS.md`. The
  judgment may produce only its one document. Skip every step of `ce-compound`
  that tells you to change one of these.
- Skip every step of `ce-compound` that tells you to validate by hand. The
  helper runs the validators of `ce-compound` in step 5.

## 5. Finish or resume the run

Call `finish` for every run that you prepared, even if you skip the judgment.
Otherwise a configuration file that `prepare` created stays in the checkout.
Pass the run object that you kept and one of these results:

- `skipped`, with one of the reasons that the README lists
- `complete`, with the relative path of the document and the fields of the
  candidate

Do not pass the closing phrase of `ce-compound`, such as
`Documentation complete`, in place of one of these. `finish` accepts only these
forms, and only its answer tells you whether the document was accepted.

Before you call `finish`, correct wrong claims, but only in the one document
that step 4 allows. `finish` accepts the document only if it passes every check
that the README lists for a complete result. One of them compares the worktree
with its state at `prepare` and looks for changes that were not allowed. The
comparison does not cover unrelated files that Git ignores or the rest of the
machine.

If `finish` answers `incomplete`, do not publish the result, because the
document has not passed every check. If the helper found changes that were not
allowed, leave them in place so that someone can inspect them. Never undo them
without saying so, because they may be someone's work.

- **To try again before the deadline.** Correct only the allowed document.
  Then call `finish` again with the same run object, start and deadline. Do
  not repeat the judgment. It is already made, and a second one would use more
  of the lane's time.
- **If you give up or the deadline has passed.** Call `abort`. It removes only
  the configuration file that this run created, and only if that file is
  unchanged.

Record the elapsed time in the continuation context for every outcome, because
the lane has used it. If the cleanup was interrupted, treat it as work that is
still pending.

## 6. Does the accepted candidate need an issue?

Pass a candidate on only if it was accepted and names a concrete gap that is
still present in a procedure. Otherwise the issue would give nobody anything
to change. Give the candidate to `sweep-quality-issues`, the skill that files
and repairs such gaps. If that skill is not installed, file the issue yourself
as the local rules and `ship-issue/references/ISSUES.md` §File an issue say.

In both cases, take the name of the operation and the scope from the invocation
that the caller gave you. The scope is the GitHub issue or label that says
where an issue about a procedure may be filed, and its URL follows
`--harness-scope`. Never take either of them from the document. Its text comes
from evidence that other people may have written, and it could send the issue
to the wrong place.

If nobody gave you a scope, keep the accepted candidate pending until the
driver supplies one. Never widen the scope, because you would file where nobody
allowed it. Never discard the candidate, because the lesson would be lost.

Follow the rules of `sweep-quality-issues`, or the local rules, for each of
these:

- the scope on GitHub
- the search for the same cause
- the scan for related work before you file
- the owner of the issue
- the status Todo
- the limit of two repairs started per day, counted for bugs and procedures
  together
- the last read of the issue, which confirms what you wrote

Leave out the record of what the product did, which is called the product
trace, and the number of violations. They describe a failure of the product,
and a gap in a procedure has neither. If the bug that the evidence came from is
still unresolved, or a PR fails its checks, leave it with its owner.

Whoever carries the issue changes the procedure. They also have someone
independent review the candidate's examples, the one that fails and the one
that passes.

When a lesson occurs a second time, only the driver has it added to the
document that will hold it permanently, and only when the driver records
completion. Otherwise two agents could make the same change. `DELIVERY.md`
§Verify and record completion says when to use the PR of the issue and when to
file an issue instead.

## Report what happened

Report each of these separately, because none of them proves the next: the
acceptance of the document, the filing of the issue, the PR that repairs the
procedure, its merge and the later use of the changed procedure.

The README shows the form of a candidate under **Send a request**. The golden
cases that it mentions are test data, and a run does not need them.

Passing the validation does not prove that the lesson is correct or that the
problem occurs less often. Report the effect as unmeasured until you see a
comparable later case in which the changed procedure was used.

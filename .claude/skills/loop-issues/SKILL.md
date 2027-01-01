---
name: loop-issues
description: Run the issue execution loop (LOOP.md) as the orchestrator — one unit per iteration, until stopped
argument-hint: '[scope | --seed "<instruction>" | --seed-project "<instruction>" | --seed-issue "<instruction>"] [--group] [--autonomous] [--file-as todo|backlog] [--file-into new-label] [--keep-states] [--max-units N] [--parallel [N]] [--interval 10m] [--scheduled-run <name>]'
disable-model-invocation: false
---

# Run an issue loop

1. First follow the target checkout's `AGENTS.md` index to `LOOP.md`
   §Issue intake. If you cannot follow the link, explain why and stop.
2. Read `agent-runtime` and follow the entire [loop procedure](references/LOOP.md)
   beside this skill. Resolve all step and section references there. [GitHub Issues as the
   tracker](references/ISSUES.md) says how to read and write an issue.
3. Keep the current invocation in the continuation context. Apply amendments
   and read it again every iteration as `agent-runtime` directs. Accept
   arguments in any order. Check §Parallel work before any write, including
   a scheduled start or a request to seed new work.

For unattended work in Codex, the user can start a bounded goal:

`/goal Follow the loop-issues procedure for <scope> --autonomous until no eligible
units remain and every owned PR and result record is settled.`

The goal provides continuation. Keep any narrower goal and its human gates.

## Choose the scope

### An existing set of issues

Take any URL that [Resolve a scope](references/ISSUES.md#resolve-a-scope)
accepts and pass it to `next` unchanged. For a single issue, carry that
issue and the Todo issues filed by this run (§Where to file new issues).

At close, list the issues that `next` left out because a maintainer has to
restate them.

### A new project or issue

At intake, accept one seed in place of a scope URL. Reject a missing or
blank instruction, repeated or mixed seeds, or a seed with a scope URL
before tracker access or writes. Treat flags inside the quoted instruction
as text.

In iteration 0 send the seed option, the instruction verbatim and the
`--file-as` value to a fresh child. Give it the matching assignment (ADR-0218).

- `--seed-issue` runs only `seed-issue`. `--seed-project` runs only
  `seed-project`.
- `--seed` lets the child choose by implementation size. First run only
  the lookup in step 1 of **both** skills. Finish both searches even
  after a match. Return the URL of a single exact match without resizing
  the work. If either lookup is incomplete or several scopes match,
  report the problem and stop without writing.

  With no match, apply `seed-issue` step 2. For one unit, finish
  `seed-issue`. For several units, continue with `seed-project` step 2.
  Only the size decision permits this switch. If the target is unclear
  or filing fails, stop and report the problem.

When the child returns an existing or newly created URL:

1. Apply intake to the returned URL.
2. Replace the seed option and instruction with that URL in the retained
   invocation. Write no other record of the seed.
3. Continue as for any other scoped run.

### Group related issues

Use `--group` only on explicit request. `--autonomous` alone never groups
issues.

Resume owned work first. Before selecting a new unit, run `group-issues`
with the same scope and settings for `--autonomous`, `--file-as` and
`--keep-states`. The last option preserves the states of existing issues.
New parents always follow `--file-as`.

- Keep the returned parent IDs and pending changes in `agent-runtime`.
  Read the issues again on resume. Use the current membership.
- Exclude children of unfinished parents from the candidates you give
  `next`. Exclude parents and members affected by
  unresolved writes under `agent-runtime` §Tracker writes. Continue with
  other ready work.
- After a parent merges, finish only children covered by the merged change
  (`references/ISSUES.md`). Report any remaining children on the parent.

## Decide who approves a draft

Without `--autonomous`, wait for the maintainer at Gate 1 in `LOOP.md`.
Only that explicit flag permits automatic approval. No other argument or
conversation grants it.

With `--autonomous`, the maintainer is away until the run closes. Say so
in every child assignment. Before close, never wait for a reply or end
a turn on a question (ADR-0079).

- **Hold** a draft only if its issue has the `needs-human` label or the
  draft needs a decision that the maintainer alone can make
  (`agent-runtime` §Asking the maintainer). Use the Gate 1 hold procedure
  in `LOOP.md` and go on with other work.
- **Approve** every other draft with each decision as recommended and
  send it to build. If only the maintainer can perform a step, carry the
  work up to that step.
- **At close**, ask for everything held in one message, with a brief for
  each item.

Cover the full request. Do not declare requested work out of scope in a
spec. Do it in the unit or file it and carry it in this run, subject to
the special destination below. Report at close under `LOOP.md` step 7.

## Where to file new issues

### Choose the state with `--file-as todo|backlog`

Use this state for every issue the run files, including filings from
`LOOP.md` step 5 and from children. Pass the destination and state in
every child assignment.

- `todo` (default) makes the issue eligible for selection.
- `backlog` waits for the maintainer to promote it.

### Choose the destination from the scope

Put a new issue where the scope's `filing` says (`references/ISSUES.md`
§File an issue). When it is null, file in the repository alone and list the
filings at close. With a single issue, also name that issue as related. File
only in this repository. Apply `seed-issue` §New issues before drafting any
follow-up or asking for a label for it.

Retain the keys of this run's Todo filings in `agent-runtime`
and give them to `next`, whatever the scope. While `--max-units`
allows another start and the maintainer has not stopped the run, close
only when each is done, held or waiting for an outside event. Exclude filings that either
section below sends elsewhere (ADR-0239).

### Give a bug of the application its own label

Once per run, read `filing.bugLabel` with `loadHarnessConfig(process.cwd())`
from `./packages/harness/src/harness-config.mjs` in core or
`@matchwire/harness/harness-config` in an installed tree. Check that the
label exists. Pass the name in every child assignment. A filer with no
assignment, such as a direct `unit` run, reads it the same way.

- `null` names no label for bugs. File as if this section were absent and
  say nothing.
- If the read throws or the label does not exist, file as if this section
  were absent and report the failure at close.

Otherwise ask these questions for each filing, in this order:

1. **Is the work part of the purpose of the scope?** The purpose is the
   scope's `purpose`, or the outcome that the single issue asks for. A scope
   without one answers no. If so, use the destination above.
2. **Does the application do something other than what a screen, a
   product document or a text for an AI client promises, and can you name
   that promise?** If so, file with the bug label. Say in the body which
   promise the behaviour breaks. Name the issue whose work found it as
   related. Leave it out of the scope's `filing` and keep the `--file-as` state.
3. **Otherwise** use the destination above. A finding outside the scope
   is not a bug for that reason alone. A test, the harness, infrastructure,
   a dependency, the text of the public site and a question of policy
   stay. So does a red job of `main`: `file-main-reds` files only where its
   argument says.

If the unit cannot meet its acceptance criteria without the repair, make
the repair in the unit and file nothing. Report a weakness that could be
exploited as `SECURITY.md` says, never in a public issue.

Do not carry a filing with the bug label. Do not pass it to `next`, count
it against a slot or wait for it at close. List its number and title at
close. For such a filing, the filing scan in `unit` step 2 reads the bug
label as the scope of recent issues.

A run scoped to the bug label answers question 1 for every bug. It
files there and carries its Todo filings like any scoped run.

### Set follow-ups aside for a later run

Use `--file-into new-label` with that exact value. Without the option,
use the destinations above (ADR-0239). With it and a bug label, ask
question 2 above first. A bug gets the bug label and every other
filing is set aside.

**Which filings?** Group them by the issue that the run carries, or its
`--group` parent. The group's label is `split-from:<number>` of that issue.
Pass that number and `--file-into new-label` alongside the filing state in
every child assignment.

Set aside filings from the draft or build child and those you make from
the unit's report, including follow-ups and learning from `LOOP.md` step 5.
The invocation overrides a destination in an issue body, including a
`seed-project` audit. Leave the filing out of the scope's `filing`. Keep the `--file-as` state
and the usual related issues and blockers.

**When do you need the label?** Only at the first filing. Wait until
the filing scan in `unit` step 2 rules out a duplicate. An issue with
no filings gets no label.

1. Look for the exact label with `gh api repos/<owner>/<repo>/labels/<name>`.
   Use it if it exists.
2. Create it only after a 404 for that label, with
   `gh label create 'split-from:<number>' --description 'Follow-ups of #<number>'`.
   The option is the maintainer's permission to create this one label.
3. If lookup or creation fails, keep the filing pending and report it
   under `agent-runtime` §Tracker writes. Never fall back to the usual
   destination.

**What stays in the run?** Complete all requested work inside the unit.
File only discoveries outside the request. Do not pass these filings to
`next`, count them against slots or wait for them at close. A later run
on the same scope also skips them. A run scoped to the new label picks
them up normally. If one blocks an issue in this scope, keep that issue
out of selection until the blocker clears.

**What goes in the report?** Keep the label's URL, whether the child
created or found it and the numbers filed in the continuation context,
outside the ledger. At close list each label, its origin (created or
found), and each filing's number and title. List blocked issues in scope
with their blockers and any pending filings.

## Limit starts and pace the run

- `--max-units <N>` limits new starts for this invocation. Omit it for
  unlimited starts. Just before first dispatch of a new unit,
  subtract one and keep the new value in the invocation for every wake.
  At zero finish owned work and select only due checks. A draft held at Gate 1
  already consumed its start. Never charge it again this run. The limit
  counts starts only, regardless of tokens used (ADR-0223).
- `--interval <duration>` spaces out iterations to relieve rate limits.
  Wait through the runtime before reading the next iteration's state.

## Parallel work

Each slot lets you own one unit at a time (ADR-0272).

- Omit `--parallel` to run one unit at a time.
- Use `--parallel` for two slots. A scope URL or another valid option
  immediately after it starts a separate argument. For example,
  `--parallel --max-units 5` allows five starts, at most two at once.
- Put a positive integer directly after `--parallel` to choose the limit.
  Use `--parallel 1` for one slot or `--parallel 3` for three.

Stop before any write if the count is invalid or ambiguous, if you get
multiple counts or repeated `--parallel` options, or if you see
`--max-parallel` or `--parallel-count` with or
without `--parallel`. Explain the error and show how to use one option,
such as `--parallel 3`. Never guess the count or silently use the default.

### When can you start another unit?

On each wake, select with `next` while you have a free slot. A due check
uses no slot or start. For a single issue, including a seeded one,
start with that issue. Accept `--parallel` for this scope too. Only the
run's own filings can fill the other slots.

- A unit occupies a slot from its claim through Gate 1, build and Gate 2.
- Free the slot when you record the result in step 5, release a duplicate
  (ADR-0180), move the issue to the held set or make it wait for an outside event.
- If `next` finds nothing ready, stop selecting for this wake. Close under
  step 7 only when nothing is ready, you own no units and no check is running.

### Can the builds run together?

Run drafts side by side without checking files first. A draft can write
only its spec and issue. Tell the drafter this is a `--parallel` run.
Include `## Paths to touch` in the spec with the same list as
`probe.touching` in the neighbour scan. Give one path relative to the
repository root per line, including generated copies and new files.
Exclude directories and globs.

Check for overlap immediately before each first build dispatch:

1. In Gate 1 approval order, compare each unit with the others in this
   run that have started building or received approval earlier and
   still await a build.
2. Compare the approved list with each sibling's list plus
   `git diff --name-only origin/main...<its branch>`. Use `sort` on both, then
   `comm -12`. A missing or unreadable list overlaps everything.
3. On overlap, keep the slot and wait for the sibling to leave its slot.
   Name both keys in the user-visible report. Check again before dispatch.
   The builder refreshes the spec against `origin/main` in `unit` step 6.

Disjoint builds can start together. Each PR can merge once it passes Gate 2.

### What does one orchestrator own?

- Only you call `just progress-append`, once per unit in turn. Watch each
  PR separately at Gate 2.
- Without `--autonomous`, ask one Gate 1 question at a time and name the key. Clarify an ambiguous
  reply (ADR-0079). Keep handling child completions and watches while
  waiting. If a turn ends with a question open, ask it again as the last
  action.
- Retain flags and each unit's key, stage, child handle, worktree, branch,
  path list, approval order and holds with reasons in the continuation
  context. Keep them out of the ledger. At close, report the most units you owned
  at once and how many builds waited on overlapping files.

## Stop and resume

Follow `LOOP.md` §Liveness for a stop, including one naming the current task
(ADR-0058). After a stop:

- Start only an issue the maintainer names. Carry it through its acceptance
  criteria.
- End the closing report with what remains. Omit the usual closing question,
  recommendations and suggestions for more work or a new session.
- If the maintainer asks for a judgement, ask the question even after a stop.
- When only holds remain, a request to continue approves each held draft's
  recommendation.

### Machine wakes and scheduled runs

Append `[wakeup]` when starting the next machine wake. Ignore it when
parsing options. An invocation without it comes from the maintainer.

`--scheduled-run <name>` uses the `<name>` of the definition under
`schedules` in the harness config that launched this run (ADR-0271). Keep the flag in the invocation.
Never pass it to `next`, `group-issues` or a child.

With the flag and no `[wakeup]`, as the first action after intake run
`node packages/harness/src/scheduled-runs.mjs record <name>` once
(installed package: `pnpm exec mw-scheduled-runs record <name>`).
Keep any lines about the lane and any error on nonzero exit in
the continuation context. Open the closing report with them. Continue
either way. Record nothing on machine wakes or when the flag is absent.

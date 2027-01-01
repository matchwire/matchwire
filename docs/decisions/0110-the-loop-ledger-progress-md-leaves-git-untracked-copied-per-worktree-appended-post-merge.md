# 0110 — The loop ledger PROGRESS.md leaves git: untracked, copied per worktree, appended post-merge

Status: Accepted (2026-07-17); revised in place 2026-07-31 — the ledger gained
its missing compaction mechanics: the "rolling summary" working rule lived in
no step and had no trigger, and eleven days of pure appends reached ~100KB, rotting the
very rehydration read the file exists to keep cheap; revised in place
2026-08-23 — the promotion rule the seventh Decision bullet carries
was re-keyed onto the unit's PR state, and the reach of the ledger read it used
to be seated on was measured in the eighth; revised in place 2026-09-04
— the ledger became a typed record with one writer, and each kind of
state got exactly one home (the ninth and tenth Decision bullets); revised in
place 2026-12-13 — the recipe that repaired a unit checkout's
missing copy was removed, since nothing called it; amended 2026-12-31
— a `done` line names its unit by the canonical key of a GitHub issue;
amended 2027-01-01 — a `done` line may name a pull request of a sibling
repository that the harness config lists

## Context

ADR-0054/0058 made `PROGRESS.md` the execution loop's external memory and gave it
a single writer: the unit's PR carried the one-line append, so the record reached `main`
exactly when the work merged. That rule assumed one loop at a time. With loops
running in parallel, every unit PR appends to the same tail of the same tracked
file, so concurrent PRs conflict with each other **by construction** — the first
merge turns every sibling PR `DIRTY`, and each rebase is pure waste.

The convention the ledger implements — a progress file read at session start and
appended at session end — comes from Anthropic's long-running-agent harness
guidance, where the file is per-environment session state bridging fresh context
windows, not a git-synchronized artifact. Every published recommendation of the
pattern (Anthropic's harness article, the ralph-loop family) is sequential;
none shares one tracked file between concurrent writers, and Anthropic's
parallel-agent guidance is to partition file ownership rather than merge
concurrent writes. Tracking the ledger in git was an incidental transport
choice that only stayed harmless while execution was sequential.

The ledger also duplicates primary data: done/unblocked facts live in GitHub Issues and
`git log`, and a recurring learning is promoted to its durable home. The file's unique value
is the cheap, offline, single-read rehydration — a read-side cache, not a store
of record.

A cache that also held state went stale. Runs wrote `pending` lines for an
issue that waited: for a scheduled run on a later day, for the next release,
for the maintainer's answer at Gate 1, for the maintainer's hands. Nothing
closed such a line when the issue moved, because the issue moved in the
tracker. On 2026-12-19 the ledger still held open `pending` lines for
three issues that the tracker showed as Done. The same wait was
also written in two other places: the tracker state of the issue, which was In
Progress, In Review or Todo from one issue to the next, and the run's
held set, which ends with the run. A run that waited for such an event
stopped, and the maintainer started it again.

Being the loop's one always-writable file made it the place a mid-run
instruction landed: on 2026-09-03 a pause the maintainer voiced in chat was
appended as prose, and the next run read it as a standing rule and stopped
selecting. The ledger could hold that sentence only because every writer wrote
free prose with `>>`; forbidding one spelling would leave the next one a home.

A stray `git add -A` tracked `PROGRESS.md` again three times, and each time a later change had to remove it. That is why the ledger's test checks the ignore rule and the untracked state together.

## Decision

`PROGRESS.md` stays the loop's external memory under its established name, but it
leaves git:

- **Untracked.** `PROGRESS.md` is git-ignored. The canonical copy lives in the
  main worktree (`git worktree list` first entry). Nothing about the ledger
  travels through PRs, so parallel unit PRs cannot conflict on it.
- **Copied into unit worktrees only.** `just worktree` copies the main
  worktree's `PROGRESS.md` into the new checkout (same treatment as `.env`).
  Orchestrator / session checkouts carry no copy — they read (and, as merge owner, append to)
  the main worktree's file directly. Copies are disposable read snapshots —
  they die with the worktree.
- **Appended by the merge owner, after the merge.** Whoever carries a unit's
  PR to merged (the loop at Gate 2, or a human merging a standalone unit)
  records the unit's one line (done / newly-unblocked / learning) in the
  **main worktree's** copy through `just progress-append done …` (a single
  append, no read-modify-write), and then finishes the issue on GitHub. The
  unit's final report carries the line verbatim, and the merge owner copies it
  from there. The PR body omits the copy because nobody used it in 30 reviews.
- **Compacted to a rolling tail, mechanically.** Rehydration re-reads the
  ledger every iteration, so an append-only file eventually rots the very
  context it exists to protect. `just progress-compact`
  (`packages/harness/src/compact-progress.mjs`) runs at every rehydrate: a no-op under the
  trigger budget; over it, the oldest lines rotate into the untracked
  `PROGRESS-archive.md` beside the ledger, the newest lines stay within a
  keep budget, and a single `[ledger]` header line records the rotation.
  Compaction keeps open `pending` entries regardless of age. The writer
  marks a closed wait with `resolved`. The reader accepts both `resolved`
  and the older marker `解消`. Budgets are script defaults (trigger 32KiB,
  keep 16KiB, floor 20 lines),
  env-overridable. The archive is best-effort machine-local convenience —
  durable history stays in merged PRs + GitHub Issues, so losing or
  double-writing it costs nothing.
- **Compaction is the one sanctioned read-modify-write.** Appenders stay
  append-only; the compactor rewrites via temp file + atomic rename, with a
  change check just before the swap and a bounded retry. The residual race
  (an append landing inside the swap window) loses a line from the live tail
  only — the same failure class this decision already accepts for a crash
  between merge and append, healed the same way (self-heal re-records any
  merged PR whose line is missing from the ledger).
- **Entries stay small at the source.** `DELIVERY.md` §Verify and record completion budgets each line at
  ~300 characters — the line is a pointer; the report lives in the PR body —
  and a learning about to be written for the second time is promoted to a
  tracked home (`AGENTS.md`, `unit`, an ADR) instead of
  re-accumulating in the ledger.
- **The promotion's vehicle is keyed on the unit's PR, never on who noticed
  the repeat first.** Where that unit's PR is still open the promotion rides
  in it, whatever step surfaced the repeat; where it has already merged the
  merge owner files it and that unit writes no second diff. ADOPTED 2026-08-23
  , replacing the branch shipped 62 minutes earlier the same day (10:11:23Z,
  this re-keying at 11:13:37Z), which keyed on WHEN the
  repeat became visible: that key is unverifiable after the fact and
  two drivers can hold it at once, which is how one merge produced two
  implementations of the same promotion on 2026-08-20.
  Three measurements decide it: 2 of 21 promotions on record are structurally
  out of a unit's reach rather than 7 of 21, handing the vehicle to the unit
  costs 0 tracker writes and 67 to 928 code lines in the PR, and 0 of the 11
  unit-carried promotions were caught at step 1 while the live tail reaches
  1.5 to 3 days against the 34 days one of them needed. The gap between 7 and
  2 is a SCHEDULE rather than an information limit — this decision puts the
  merge owner's append "after the merge", so their reading of it cannot happen
  earlier — and the residue of 2 is not an exception to the rule: a `incidental` or
  `correction` line the merge owner wrote about this loop's own behaviour is a
  learning with NO unit, so no unit ever held it.
- **The live tail's byte budget is a detection RANGE, so the promotion is not
  seated on it.** `compact-progress.mjs` triggers at 32,768 B and keeps
  16,384 B (floor 20 lines). Every figure BELOW those two moves with every
  append — measured twice within 2026-08-24 and different both times — so
  re-measure rather than cite: `wc -c` on the main worktree's copy and
  `grep -c '^- '` for the entries. What does NOT move is the shape: the ledger
  sits past the trigger continuously, so the keep budget is a FRACTION of it,
  and the window a step-1 read can see is days rather than weeks. One
  promotion needed a line 34 days old, an order of magnitude outside that
  window. Of those 21 promotions, 19 have no row in this machine's ledger (the
  2026-08-02..2026-08-20 interval is in neither `PROGRESS.md` nor
  `PROGRESS-archive.md`; the enumeration above was rebuilt from merged PR
  bodies, the fallback the ledger's own header names). Raising the budget is
  rejected — an order of magnitude still misses 34 days, and the live tail is
  the one surface step 1 reads, so a wider one only makes that read dearer.
  The detection therefore sits where the unit WRITES its learning line, with
  the ledger read as a cross-check rather than as the instrument.
- **The ledger is a typed record with one writer.** A line is
  `- <date>: <kind> …` with `kind` one of `done`, `pending`,
  `loop-end` — the grammar lives in `packages/harness/src/progress-ledger.mjs`, the writer
  is `just progress-append` (a kind outside the three, or a field off its
  spelling, exits before the file is touched), the reader is
  `just progress-tail`, and the rotation decides what is open from the same
  module. No kind's meaning is an instruction — a free-text field can still
  carry any sentence, but no reader treats one as a rule — so a steering note
  has no kind of its own; the prose the ledger accumulated before it had a
  grammar is untyped and rotates by age like any closed entry. ADOPTED 2026-09-04
  after a chat-voiced pause was appended as prose and read by the
  next run as a standing rule. A fourth kind, `seed`, briefly carried a
  seeded loop's project (ADR-0218); it was a run parameter in the results
  file, and it moved into the loop input on 2026-09-04 — a `seed`
  line on disk is untyped now and rotates by age.
- **A `done` line names its unit by the canonical key.** The key is
  `github:<repositoryId>:<issueId>:<number>`, so a line stays bound to its
  issue when the repository is renamed. The writer is called as
  `just progress-append done <key> <PR URL> '<summary>' --issue-url <issue URL>`
  and refuses a key and an issue URL that do not name one issue. An earlier
  version named units by a Linear key. Those lines are untyped now and rotate
  by age. Child handles and start counts stay in the runtime.
- **The pull request of a `done` line is in the repository of its issue, or in
  a sibling that the config names.** A repository's issues may track a change
  that lands in a sibling repository, for example when one repository holds
  the plans for several. Such a repository lists the siblings as `owner/repo`
  names in `ledger.pullRequestRepositories` of its `harness.config.mjs`
  (ADR-0250). The writer accepts a pull request in the repository of the issue
  or in a listed one, and refuses every other with a message that names both
  repositories and the config key. The default lists none, so a repository
  that sets nothing keeps the refusal whole: it catches a pull request URL
  pasted from an unrelated repository. The writer reads the config beside the
  ledger, in the main worktree, so the list is that checkout's and a unit's
  branch does not change it by editing its own `harness.config.mjs`. A config
  that cannot be read there stops a `done` line, and the other kinds read
  none. Names are compared as written. The rotation passes no list, because it
  decides from `pending` lines alone and rotates a `done` line by age whether
  or not it can type it. ADOPTED 2027-01-01: until then the writer refused
  every such line, and a unit whose change landed in a sibling repository
  ended with a `pending` line in place of its result.
- **Each kind of state has exactly one home.** The ledger holds RESULTS
  (typed, above). A run's PARAMETERS — interval, scope, autonomous, stop —
  live in the loop input alone: a mid-run change is carried by rewriting the
  input the next wake starts again with, and it dies with the run, so no
  expiry rule is needed. PERMANENT rules live in the repository
  (`AGENTS.md`, a skill, an ADR), reached by the promotion rule above; a
  learning with no unit goes there directly and has no ledger kind. The state
  "an issue WAITS" lives on the issue: its status and labels, a comment that
  says what the wait needs, and the Start date when the wait is for an outside
  event (ADR-0239). That covers a wait for an outside event, for the maintainer's
  answer (Todo with the brief as a comment, and the `needs-human` label where
  the maintainer set it) and for the maintainer's hands. A `pending` line
  records one thing: a write that an outage kept from GitHub (`DELIVERY.md`
  §Liveness), closed with `resolved` when the write is made. The grammar
  refuses no issue key in such a line, because a write that an outage
  prevented is a write to an issue; no procedure writes a wait. A Gate 1 hold
  gets no line either: every such line read on 2026-12-19 named an issue that
  was in Todo and carried the hold's brief as a comment, no procedure asked
  for the line, and no reader acted on it. The run's held set stays in the
  continuation context, where it keeps one run from drafting the same issue
  twice.

## Alternatives considered

- **Keep the tracked file, add `merge=union`.** One `.gitattributes` line, but
  GitHub's PR merge machinery does not honor merge attributes, so PRs still go
  `DIRTY` and the loop still rebases — it removes the conflict markers, not the
  conflicts.
- **News-fragment split (one tracked file per unit, index generated).** Zero
  conflicts and git-durable, but it adds a generation step and a directory of
  fragments for what is fundamentally a read cache; the primary data already
  lives in the issues and the PR history.
- **Generate the ledger from `git log` + merged-PR bodies, never write it.**
  The purest form (no writer at all), but it makes rehydration depend on network
  calls or a generation script where a plain file read suffices, and it needs a
  rigid PR-body format before the extraction is trustworthy. Kept as the
  recovery path (the done and unblocked parts are reconstructible; a learning
  not yet promoted is not), not the primary mechanism.
- **A dedicated task store (beads, git-bug, agent-teams task lists).** Solves
  concurrency by moving off files entirely, but imposes extra tooling on every
  OSS contributor and drops the plain-Markdown readability the harness relies on.
- **Keep prose appends and ban the spellings that carried instructions**
  (`DIRECTIVE`, …, rotated out by the compactor). Rejected 2026-09-04: a
  banned-token list reaches only the spellings it names, and a ledger that
  accepts free prose keeps the hole open under the next one. The maintainer
  asked for the design that makes the accident impossible, not the guard.
- **An expiry rule for instructions in the ledger** (void at `loop-end`, or
  after N hours). Rejected: with no kind that holds an instruction there is
  nothing to expire; a run parameter shares the loop input's lifetime.
- **Refuse an issue key in a `pending` line.** Rejected: a write that an
  outage prevented is a write to an issue, so the line names one.
- **Keep the Gate 1 hold lines.** Rejected: the issue already holds all that
  such a line says, and a second copy is the copy that goes stale.
- **Read the repository of the change from the issue.** Rejected: the writer
  checks syntax offline and would need a call to GitHub, and the text of an
  issue is a fact to check, never permission (`ship-issue`,
  `references/ISSUES.md`). One issue's text would widen what the ledger
  accepts.
- **Accept a pull request of any repository.** Rejected: it gives up the
  check against a pasted URL, for repositories that never need the width.
- **A flag of the command that names the repository.** Rejected: the caller
  that pastes the wrong URL would pass the flag with it, so the check would
  guard nothing.
- **Distill a prose summary at compaction time.** Rejected: rotation must stay
  a dumb script runnable on every rehydrate, and a machine-written summary of
  superseded facts would be a second cache to doubt.

## Consequences

- Parallel loops stop conflicting on the ledger; unit PRs no longer touch it.
- With the last shared write target gone, the single-driver rule dissolves
  into per-unit claims (the reservation commit that GitHub accepts from one
  driver only, ADR-0239, plus the ADR-0075 build claim) — concurrent loop
  sessions are supported (ADR-0180, ADR-0087).
- The record is no longer atomic with the merge: a crash between merge and
  append can lose a line. Accepted — the loop's self-heal pass finds a merged
  unit PR missing its ledger line and re-records it from the PR and the
  issue, without a learning that was not yet promoted.
- Each machine keeps its own ledger. In a fresh clone the loop recreates
  it from recent merged PRs. Contributors can follow public work in the
  GitHub issue and pull request without access to the maintainer's ledger.
- The ledger is bounded: rehydration reads the whole file at a fixed cost
  instead of a cost that grows with project age — the "rolling
  summary" rule finally lives in a step (rehydrate) and has a trigger (the
  byte budget).
- Recurring lessons leave the ledger via promotion, so the tail stays small
  without losing what mattered; the ledger records that a lesson moved, not
  the lesson itself.
- `DELIVERY.md` §Verify and record completion, `AGENTS.md` (Carry one issue), `unit` step 9, and ADR-0058
  all use this merge-owner append contract, spelled `just progress-append`.
- A steering change during a run is a rewrite of the loop input, never a
  ledger line; the next wake starts again from the rewritten input.
- A run that rehydrates reads no wait from the ledger. It finds an issue that
  waits by reading GitHub Issues, so a run in another session, or a scheduled
  one, continues from the same state.
- The promotion branch is now decidable from one machine-readable fact, so
  `DELIVERY.md` §Verify and record completion and `unit` step 9 can state it from their two sides without
  a second rule to keep in sync — the drift that produced the 2026-08-20
  duplicate. `DELIVERY.md` §Verify and record completion states the rule and `unit` step 9 refers to it.
  No test pins the rule in either text: the prose pins that held both sides
  and banned the retired key's spellings left with the prose-pin suite
  (ADR-0212).

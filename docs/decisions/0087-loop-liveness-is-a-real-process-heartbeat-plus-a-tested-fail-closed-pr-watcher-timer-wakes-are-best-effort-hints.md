# 0087 — Loop liveness uses runtime-native continuation and a tested fail-closed PR watcher

Status: Accepted (2026-07-03), amended 2026-08-15 — a cancelled row superseded by a green sibling run leaves both failure buckets; amended 2026-08-16 — `mergeStateStatus` is judged against the last SETTLED value, so GitHub's `UNKNOWN` recompute window is not an event; amended 2026-08-17 — the deploy-preview exclusion reaches the rollup rows and `mergeStateStatus` alike; amended 2026-08-20 — exit is the termination signal and the `terminal` line is a copy of the reason, and the watcher sets `process.exitCode` instead of calling `process.exit` so a stdout backlog is delivered before it goes, and a report once made is not overwritten by a reader that walks away afterwards — a flush grace bounds the wait and an `EPIPE` guard keeps the code; amended 2026-09-08 — `check FAILED` is reported once per head after its checks settle, bounded by `MAX_SETTLE_POLLS`; amended 2026-09-10 — the transition into "every judged row green but for the acknowledged standing checks" is an actionable event under `--ack-standing` (on a stack, every open layer read the same modulo those names; the merge gate unchanged), and a wait only the driver's own action can end is bounded by the wait itself; amended 2026-09-10 — a stuck job is bounded by GitHub through `timeout-minutes` on every job (measured 2–3x, rounded up to 10-minute units: 10/20/30), never by a watcher deadline; amended 2026-09-11 — no repository instrument polices the coverage and the values are 10-minute units, both maintainer rulings; amended 2026-09-18 — the Claude clock heartbeat is removed: the wake sources are child completions, watcher exits and background Bash completions, a lost handle is recovered by self-heal on the next wake, and timed waits carry only interval pacing or an observed quota recovery bound; amended 2026-10-28 — a repository without the review workflow reads approval from the label after one declaration, and the gate and stack driver skip it under that word; amended 2026-10-31 — a review workflow that exists but runs the head outside the receipt protocol (no `workflow_run` execution for this PR, as on matchwire-infra) reads `receiptless` from one direct read of the head's runs: the watcher declares once that approval is read from the label and keeps the review run a judged rollup row, and the gate and stack driver skip it under that word; amended 2026-11-13 — a failed read names its target and how it failed, and a review admission GitHub transiently failed to answer is a counted poll failure instead of a blocked review, read again by the next poll, while the review publisher restarts a verdict's publication at most twice; amended 2026-11-30 — a settled `mergeStateStatus` change that lands on the state the merge automation merges from is a line and no event, and `automerge stalled` waits seven polls; amended 2026-11-30 — the watcher asks its REST reads conditionally, so an answer GitHub reports unchanged draws on no primary quota; amended 2026-12-06 — a line that asks a hand to merge waits while a workflow run of the head does not show its rows, and twenty waiting polls are one event; amended 2026-12-07 — on the receiptless lane the label is approval only while the head's newest review run that did not skip succeeded, and one that ended otherwise is named once with its re-run as an event; amended 2026-12-09 — `automerge stalled` waits two more polls for each further layer of a stack, at most twenty; amended 2026-12-14 — the watcher no longer reads the repository's label list for an approval convention, no longer has a lane for a missing review workflow, and no longer holds a line for workflow runs that do not show their rows: every repository it watches runs the review workflow and the label; amended 2026-12-16 — the watcher reads the review receipt only right before a line that vouches for the approval and keeps a refusal under the heads, labels and approval status it read, and the stack driver admits each layer once; amended 2026-12-16 — the label lane for a review workflow that runs the head outside the receipt protocol is gone: such a head reads `native review run missing`, a blocked review, like any head with no run in the protocol history; amended 2026-12-16 — a watch that has had nothing to say for an hour prints one line and starts a configured command once, for a person, without ending the watch; amended 2026-12-18 — Context records the orchestrator's turns counted after the clock heartbeat was removed, and what they cannot be compared with; the decision is unchanged; amended 2026-12-18 — the line for an hour of quiet asks its reader to record a stop that needed a hand, and the notice's end condition reads those records on a fixed date; amended 2026-12-20 — before a line that vouches for the approval the watcher also reads the watched pull request's commits, and where the merge automation refuses them (an update reader's patch, or commits it cannot read in one page) it prints the automation's reason instead of a line that asks for a merge; amended 2026-12-28 — an acknowledged watch exits on a refusal about a pull request and head whose review it read as running, and keeps its acknowledgement for a refusal that stood before; amended 2026-12-30 — the notice for an hour of quiet stays, because one stop that needed a hand is on record, and its end date and the request for a record are removed

## Context

The desktop execution loop (ADR-0058) must survive long unattended windows,
user interrupts, human gates, and asynchronous PR state changes. Claude Code's
monitor behavior establishes three constraints for that adapter:

1. Scheduled timer wakes can arrive late or never even while the machine is
   awake. They cannot be the loop's only lifeline.
2. A user interrupt can kill background agent work and abort the current turn,
   so any recovery rule that runs only at a normal turn end is unreachable.
3. Real OS processes continue to run through timer failures, but their
   mid-stream output may not reach the session until the process exits.

Every wake costs context: the orchestrator re-reads its whole
transcript on each turn, and a wake that carries no new decision is a turn
spent for nothing. Measured on the 2026-09-07 run: 655
orchestrator turns, 2.13 hundred million cached tokens read (about 325
thousand per turn), 460 thousand written — and a large share of those turns
(the report gives no count of them) were a five-minute heartbeat that woke to find
nothing, and a watcher that exited once per red lane on ONE head (five exits
on one run, measured) where every exit carried the same instruction, whose
push cancels the rest of the run anyway.

After the clock heartbeat was removed, the orchestrator's turns were counted
from the transcripts that were still on the maintainer's machine: nine
`/loop-issues` runs, cut at 2026-12-17T18:55:00Z. In this count a
turn runs from the event that wakes the orchestrator until it next stops, and
one turn holds several model requests.

| What started the turn                              | Turns |
| -------------------------------------------------- | ----: |
| A PR watcher's exit                                |    99 |
| A child agent's completion or message              |    80 |
| An app notice about a PR's checks                  |    46 |
| A message from the maintainer                      |    25 |
| The start of the run                               |     9 |
| Another background command's completion            |     4 |
| A clock (`ScheduleWakeup`, or a bare `sleep` wait) |     0 |
| Unknown                                            |     0 |
| Total                                              |   263 |

Three of the four background commands had a `sleep` inside a loop that waited
for a condition, so they are not counted as a clock. Another 101 events
arrived while the orchestrator was already working and started no turn. The 263
turns held 981 requests, which read 215,603,243 cached tokens, wrote 4,559,293
tokens to the cache and produced 586,244 tokens of output. The nine runs
finished 19 units.

A clock started none of the turns in the nine runs. How many it started in the
2026-09-07 run is not recorded, and only a conditional ceiling can be given.
The heartbeat was then a five-minute background `sleep`, armed again on every
wake. The interval from the start of work on proposals to the filing of the
watcher report was 906 minutes. That report already quoted the run's numbers. One such timer at a time
could have fired at most 181 times in that window. The ceiling holds only if
each new timer replaced the one before it and no `ScheduleWakeup`, which the
rule also allowed, ran beside it. Neither is recorded. When the counted session
began is not recorded either, so the ceiling leaves out any turn before that
window. No figure is given for tokens, because the number of requests in a
heartbeat turn is unknown.

The token totals do not measure the effect of removing the heartbeat, and
neither does the gap between the averages: about 325 thousand cached tokens for
each of the 655, and about 220 thousand for each request here. The earlier
figure is one run, counted before it ended, and what its 655 "turns" counted is
not recorded; their average size suggests requests or transcript lines rather
than turns as defined here. The runs also differ in length and in the size of
the work that they carried, and since 2026-09-08 the watcher reports failed
checks once per head, which removes wakes of its own. How many tokens
the removal saved is therefore unknown.

The count takes the transcripts whose first message is the `/loop-issues`
command and leaves out the child agents' transcripts and two scheduled runs
that ended after one turn. It adds each request's tokens once and reads what
started a turn from the kind of event recorded on the line that woke the
session and, for a background command, from the command itself. The count grouped assistant lines by `message.id`. The nine runs contributed 75, 64, 16, 20, 26, 22, 8, 7 and 25 turns. Repeating the count at the same cutoff reproduced every total.

The opposite failure, a wait that woke nobody when it should have, was
measured on the six-layer stack for proposal requests (2026-09-10): the top layer's last
pending lane went green at 02:48:17Z, every other judged row
on every layer was green, approval was present, and the only red left was the
one `--ack-standing` had acknowledged on every layer alike (`sbom-scan`, red
on `main` itself). All six watchers stayed alive — the transition was a
`failing-checks [sbom-scan,vrt] -> [sbom-scan]` information line and nothing
else, `mergeStateStatus` never moved between its settled values, and the run
had `--heartbeat off`. The merge was the loop's own move from 02:48Z and
nobody owned the wait until the maintainer asked at 13:44 JST, about two hours
later. The gap was not a missing heartbeat: it was a state the gate refuses
and the watcher did not report, on a wait that only the driver could end.

That stop and the 3 h 26 min of #5867 (below) were each answered by naming one
more state as an event, and a pull request stopped in a state no event names
still had only the watch's 24-hour budget behind it.

Those observations do not give another runtime the same wake-on-exit contract.
Codex exposes process handles for result collection and goals for continuation
across turns; a process exit is not by itself a new model turn. PR-state
judgment belongs in deterministic, tested scripts, while the generated runtime
adapter does the delivery. Silence must never be interpreted as success, and a
human gate is not live unless the human was actually shown the question.

Every repository the watcher is pointed at (matchwire, matchwire-ee, matchwire-site, matchwire-infra) runs the review workflow and its `claude-approved` label, so a missing label is an approval still pending. The watcher used to read the repository's labels to detect repositories without that convention. When that check went away, so did the separate path for a review workflow lookup that returned 404. The watcher now treats it as a blocked review like any other 404. Every one of those repositories has run its review on `workflow_run` since 2026-12-13, so the lane for a review workflow that runs the head outside the receipt protocol went away. That change retired `receiptless` and `labelLaneReview` together. Such a head reads `native review run missing`, a blocked review, like any head with no run in the protocol history.

## Decision

Loop liveness is layered:

- **Continuation:** use the mechanism native to the active runtime, with an
  explicit stopping condition and the existing human gates. Codex uses an
  explicitly requested matching goal, collects process results with bounded
  waits while active, and re-reads external state on resumption. A requested
  later or periodic check can use the app's heartbeat automation; a loose
  background shell command cannot substitute for it. Without supported
  continuation, the end of a Codex turn ends the run, so a run started with
  `--autonomous` keeps its turn until it closes or the maintainer stops it. The
  Codex sessions of September to December 2026 hold seven stops in which the
  turn ended with work left, two of which cite the sentence that told every run
  without a goal to run attended, against one run without a goal that worked
  for 27 hours in one turn.
  A run without a goal and without `--autonomous` remains
  attended and reports that limit. Retire
  the rule that keeps the turn of an autonomous Codex run when Codex starts a
  new turn at the exit of a process or a child, as Claude Code does; the unit
  that next edits `agent-runtime` §In Codex reads this condition. On every
  runtime, a run neither stops for nor sits through an event on a later day:
  it parks the issue in the tracker, which frees its slot, and goes on, or,
  when it owns no other unit and nothing is ready, closes and reports the
  issue with its date (ADR-0239 holds what parking writes and how a later run
  takes the issue up). A rule against sitting through such an event was first
  written for Codex alone, and on 2026-12-18 a Claude Code
  run slept and then polled every five minutes for a scheduled run for about
  three hours, while another check of the next daily run kept its slot.
- **Claude starts no clock heartbeat.** Child completions, watcher exits and
  background Bash completions are the wake sources, each carrying a decision;
  a clock wake carries none and still costs a full context read. The
  heartbeat was first a five-minute constant in the runtime skill, then a
  `--heartbeat` invocation option defaulting to 30 minutes, and both shapes
  kept waking to find nothing (the maintainer's 2026-09-06 stop,
  "the five-minute poll is waste"). It is removed rather than tuned: the one
  job it had — insuring a lost handle — is done by self-heal on the next wake
  (below), which re-reads external state and starts the missing wait again. A wait
  only the driver's own action can end — a merge held by acknowledged reds,
  the last pending row's settle — is bounded by the wait itself:
  `--budget-minutes`, `--budget-polls`, or a bounded settle poll (`DELIVERY.md`
  §Liveness holds the rule; `agent-runtime` refers to it). The only timed waits are `--interval` pacing and one observed quota recovery
  bound through the runtime adapter; neither is a periodic polling wake.
- **A stuck job is bounded by GitHub, not by the watcher.** GitHub's default
  job timeout is 360 minutes, and run 34484520655 showed what that buys: the
  `scan` job sat in `actions/checkout` for 21 min 6 s, its PR held by one
  pending row, until a hand cancel; attempt 2 took 37 seconds. Every job in
  `.github/workflows/` therefore carries `timeout-minutes`, derived by one
  formula from measured durations on `main` —
  `clamp[10, 30](ceil10(max(3 × median, 2 × max, W + 5)))`,
  `W` being the job's own inner deadline and
  retry budget, so a job-level timeout never cuts a `failure()` step such as
  deploy-prod's release-candidate log dump — rounded up to 10-minute units (10/20/30: a floor of 10, the maintainer's cap of 30), and 30 for a job
  that has never run (a guessed short bound would manufacture a red). `vrt`
  goes over that cap and carries 50. The backlog loop set this exception
  in #7507 without a maintainer ruling. On 2026-12-14 a limit of 30 cut `vrt` seven
  times while its axe tests were still passing. The pace of three runs that
  finished in the same slow hours puts those seven at 31 to 40 minutes, so 40
  would leave no margin. No
  repository instrument polices the coverage — the maintainer ruled one
  excessive; a new job carries its `timeout-minutes` by the same
  derivation, read at review. At the job's limit the wedge turns into
  a failure, and the failure takes the path that already exists: the watcher's
  `check FAILED` and Gate 2's `gh run rerun --failed`. The watcher itself
  gains no deadline for a pending row (maintainer ruling): a stuck
  row is not a watcher event, and a second timer beside GitHub's would be the
  redundant mechanism this ADR rejects below.
- **A quiet watch tells a person, not the loop**. A poll on which
  the watch prints nothing, or only `watching (no change)`, is quiet; any other
  line starts the count over. When the unbroken count reaches
  `watch.quietNotice.afterMinutes` of the harness config (60 by default) the
  watch prints one `quiet for` line carrying the state it last read, and
  starts `watch.quietNotice.command` once: an argument list started with no
  shell, the notice text as its last argument, waited on for ten seconds, its
  outcome written on the line. The default names no command, so a repository
  that configures none gets the line alone. The watch does not exit, prints no
  `terminal` line and adds no exit code: no model wakes, because a model woken
  by "nothing changed" has nothing to decide, and a person can look. The first
  poll that is not quiet prints `quiet ended after`, and a later quiet run
  notifies again; within one run the notice is said once. The count is of
  polls rather than of the wall clock, so a machine that slept does not wake
  to an hour of quiet. Sixty minutes is longer than every job's own limit
  above, so a job that hangs still fails by GitHub's clock first and takes the
  `check FAILED` path: the watcher still puts no deadline on a pending row
  , and what the notice catches is a stop no limit bounds — a job
  that never starts, a row that is never created, a `BLOCKED` no event names,
  a wait nobody owns. Held and acknowledged states count as well, because the
  two-hour stop in Context stood in an acknowledged one; the price is one
  notice per pull request when a deliberate hold outlasts the threshold, which
  the notice's own text lets a person dismiss. A `--layer-only` watch prints
  the lines and starts nothing, since a stopped stack goes quiet on every
  layer at once.

  The notice stays. It landed on 2026-12-17 with an end date 90 days later,
  2027-03-17, on which it was to be removed unless at least one **case** was on
  record: a stop at least as long as the threshold that would have lasted until
  somebody stepped in, whether or not the notice reached anybody. While that
  question was open, the `quiet for` line asked the driver that read it to
  record a case as a comment on the pull request that starts
  `Quiet notice needed a hand:`. One case was on record three days after the
  landing, so the outcome was read on 2026-12-30 instead of on the end date: no
  later record could change it. On 2026-12-20 a stack of seven pull requests
  (#7878 to #7884) stood approved with every judged check green for about an
  hour and a half while GitHub refused the merge. It moved only when somebody
  started six workflow runs again on two of its layers, each of which had
  first ended as cancelled, and it merged about four minutes after the last of
  them ended. The comment on #7878 that records it was
  written later the same day, which the condition allowed: a case was the stop
  itself, whether or not the notice reached anybody, and the condition set no
  time by which the comment had to be written. The other pull request comments
  of matchwire, matchwire-ee, matchwire-site and matchwire-infra since the
  landing hold no second record. The end date and the request on the line are
  gone with the question that they served, and the watch writes nothing to
  GitHub.

- **Stack watch roles:** one ordinary representative on the lowest owned open
  layer reads every open sibling; other owned watches use `--layer-only`. Each
  follower retains its own-layer events but cannot claim whole stack readiness
  or print a merge command, so it reads its own receipt only before its
  self-hold line. Membership is checked each poll;
  absent, unreadable or changed membership exits 4 for parent reconciliation.
  LOOP Gate 2 holds the rule for joining and promotion through existing runtime handles.
  On representative merge, closure, stack change/loss, or follower membership
  error, reread native open membership and reconcile owned handles. Join the
  former representative and stop/join the prospective representative's follower
  before promoting the lowest remaining owned open layer. Unknown process
  status withholds another start. Retain representative identity beside existing
  PR/handle facts; start it before followers. An unstacked survivor resumes
  ordinary mode; with no survivors, verify final native states. Final merge
  helpers always read fresh evidence. This
  bounds an all-green owned N-layer observation to N admissions, all made by
  the representative right before its stall line, with no remembered pass,
  durable coordinator or weaker final merge admission. Legacy standalone
  invocations retain their behavior; independently launched ordinary stack
  watches do not receive this bound.
- **Gate 2 watcher:** `packages/harness/src/watch-pr.mjs` is a fail-closed poller that only reads GitHub — the one other thing it does is start the quiet notice's configured command — over the shared
  `githubRead` response reader. Its explicit GraphQL own-head snapshot completes
  labels and check contexts independently with frozen head/count identity and
  bounded cursors before projection. Every REST and sibling GraphQL page retains
  sanitized HTTP/quota evidence before projection. The first confirmed quota,
  including a paged workflow lookup or either review admission, exits4 immediately
  with one allowlisted timing record and no later poll reads. Ordinary non-quota
  failures retain their catch/fallback behavior, and each names the read that
  failed and how: GitHub answered a status, gave no response, or sent a response
  nobody could read. The reader reads once. Every REST read a watch makes through
  `gh` — its own, and each read of the review admission, own or sibling — is
  asked conditionally: the watcher process remembers each answer under the
  question it answered (host, media type and path with its query) and sends
  that answer's validator with the next identical question, and GitHub's "not
  modified", which draws on no primary quota, returns the remembered answer.
  Every poll asks GitHub every question it asked before, except the review
  admission. The watcher reads the review receipt only right before a line that
  vouches for the approval: `automerge stalled` and the acknowledged readiness
  line (`merge blocked by acknowledged standing checks`), which identify who can act on a stall or a failure, and the self-hold
  line, which says nothing else holds the pull request. Every other poll reads
  approval from the `claude-approved` label. The representative admits its own
  layer and then each open sibling at that moment. The line prints only when
  every admission it asked for admitted, so no line asks for a merge of a head
  the receipt does not admit, and the stack driver still admits each head it merges. A
  refusal is said once and kept under the heads it read, the watched pull
  request's labels and the `claude-approved` status on its head (state and run):
  while that key stands, and a sibling's while nothing else holds the stack,
  it is the approval and is not read again. A key that moves drops it, even
  when it moves back. A pending answer is never kept, and neither is a pass.
  At the same place, once its own receipt admitted, the watcher reads the
  watched pull request's commits and judges them by the rule the stack driver and
  `automerge-enable.mjs` use (`readerPatchRefusal`): a commit that carries an update
  reader's patch (ADR-0209), or commits that fill a page or cannot be read,
  make the automation refuse the pull request for good. It would otherwise sit
  approved, green and unmerged, which is the state `automerge stalled` reads as
  a merge for a hand to make. None of the three lines prints then. One line
  gives the automation's reason, says that this is not a stall and asks for no
  merge. It is a line and no event, because the loop has no move, and it is
  kept under the head it read, so the commits are read once per head. A commits
  read that fails is a counted poll failure and is read again by the next poll.
  The other layers of a stack are not read, because the stack driver that the
  watcher names reads every layer's commits itself.
  A fourth place asks the same admission: a `claude-approved` status that is
  red on the head of an open pull request that is no draft. The review runs on
  `workflow_run`, so no head carries a `review` check, and a review that
  withheld its approval or broke left only that red status, which the watcher
  read as a reason to stay silent. Measured: on 2026-12-24 the review runs of
  #8286 and #8287 ended red without a verdict at 09:13Z and 09:17Z, and their
  watches still printed `watching (no change)` two hours later. On 2026-12-28
  the review of #8617 ended with CHANGES_REQUESTED at 02:57Z, and a watch
  started at 02:55Z had not exited 30 minutes on. The watcher asks on the third
  consecutive poll that reads the red status, and on every third poll while the
  answer is pending, which prints one line per review run and is no event. A
  verdict that is not PASS prints `approval withheld` with the run. A run that
  ended without a verdict prints `review blocked` with
  `gh run rerun <id> --failed`. Any other refusal prints the admission's line.
  Each of the three is an event and is kept under the key above, which gained
  the node id of the status: a second attempt of the same run writes the same
  state and URL again (#8286: red at 09:13:49Z and green at 11:34:48Z, both
  naming run 51552488768). A passed review under a status that is still red on
  the next poll is an event too. The wait of one poll covers the seconds
  between the write of the status and the end of its run (#8617: the status was
  written 14 seconds after the review comment, in the same run). The run that
  the status names is not read, because a newer review of the same head can be
  running and the merge hold writes the status red under a run of its own.
  This was decided after the watcher admitted on every poll, for the
  admission's cost: what cannot be
  validated draws on the quota on every read, the receipt archive's download
  and the review-run history from the last full hour to now (asked
  unconditionally, one watch admitting on every poll of an approved pull
  request measured about 2,600 core requests an hour, and two exhausted the
  account's 5,000), and one poll's reads took 28 seconds. The
  cost of reading at the line is time: a broken receipt is seen at the stall,
  minutes after the label, instead of on the first poll. An acknowledged watch
  treats the first refusal it reports as acknowledged, unless it saw a settled
  `mergeStateStatus` change to the merge automation's turn first, or unless the
  refusal is about a pull request and head whose review the same watch read as
  running (a `pending` answer, at any place that asks, remembered by number
  and head in the process only and for as long as it runs): that review ended
  during the watch, so its refusal exits 6 and leaves the acknowledgement
  unspent. Without that exception an acknowledged watch printed such a refusal
  and stayed silent until its budget ended, measured on 2026-12-28 as exit 5
  where a watch without the flag exits 6, in each of four cases: a red status,
  a `claude-approved` row that was still missing, a labelled pull request
  before the stall's line, and a sibling layer of a stack. Reading at the first
  labelled poll as well was rejected, because a head or base that moves before
  the stall makes the read at the line necessary anyway. The memory is the process's own — never a file, never
  shared, bounded and dropped oldest first — and it is the answer to nothing
  but a 304 to the validator sent on that request: a 304 without a remembered
  answer, with a body or under another validator is unreadable, and quota, any
  other status, silence and an unreadable response fail exactly as they do
  unconditionally. The review-run history is asked in two windows: from the
  pull request's creation to the last full hour, whose question keeps one
  spelling for that hour and which closed in the past, so no run created during
  the walk shifts its pages; and from that hour to the present second.
  Together they are the rows of the one window. The merge rail, the review publisher and every other
  caller of `githubRead` pass no memory and read unconditionally, and GraphQL
  reads are POSTs with nothing to validate. A review admission (own or sibling)
  that GitHub transiently failed to answer — a 500, 502, 503 or 504, or no
  response; never quota and never a 4xx — is that poll's failed read: it is
  counted with failed snapshots toward the same exit4 and printed as
  `error: review admission: …`, never as a blocked review. The count returns to
  zero only on a poll that read the snapshot and every admission it asked for.
  A poll whose admission failed this way leaves approval unknown: nothing reads
  as ready, and every latch and streak that reads approval stays where it was,
  so a standing state already reported or acknowledged is not reported again.
  The two callers that
  read again are the next poll that would print the line and the review publisher, which restarts a
  verdict's publication from its first read (its guard included) at most twice,
  after 10 and 30 seconds or a Retry-After of up to 60. The parent suspends potentially
  affected owned watches by connection and joins their handles before recovery;
  host/repository identity never establishes credential isolation. The existing
  runtime continuation retains ownership, generation, representative and observed
  bounds. One probe at or after valid retryAt precedes fresh membership/head/base
  reconciliation and starting the watches again, representative first. Unknown timing/handles, stale
  generations, stopped runs, renewed quota or non-quota probe failure cannot fan
  out. This policy lives in agent-runtime; it adds no coordinator or scheduler. Its baseline and comparisons cover PR
  state, draft state, labels, `mergeStateStatus` (including `DIRTY`), review
  decision, and per-check conclusions. It recognizes standing actionable
  conditions such as `approval withheld` and `check FAILED`, not only field
  transitions. A 404 from the native review workflow lookup, any other 4xx
  and any response nobody could read is a blocked review, and so is a head
  whose review workflow has no run in the protocol history. A review run that
  ended in success with its receipt in place, while GitHub's listing of the
  job's steps has not settled, reads as a pending review like a run still running: the watcher prints it once and reads on inside its own
  budget, with no deadline of its own.
  It classifies check rows under the merge gate's rule, including
  the supersession rule (ADR-0007): a CANCELLED row whose workflow has
  another green run on the head SHA, or a FAILED row whose workflow has a
  LATER successful run on it, is reported once as superseded and
  then belongs to NEITHER failure bucket — no `check FAILED`, and no seat in the
  failing set, which otherwise muted `automerge stalled` for as long as the
  fossil lived on that SHA. Rows it does not forgive keep their old meaning.
- **`check FAILED` is reported once per HEAD, after that head's checks have
  settled.** A name entering the failed bucket while the head still has a
  pending row — a row not completed, or a cancelled fossil whose verdict is
  deferred — is HELD and named on its own line (`check failing (held):`, a
  spelling distinct from the event's so a reader counting `check FAILED:`
  counts reports); when no pending row is left the held set is reported as one
  event — one `check FAILED:` line per name and a `checks settled on <sha7>`
  line, exit 6. A failure entering an already-settled head reports at once (a
  re-run's outcome has nothing to wait for), the baseline poll stays
  fail-closed and announces every standing failure regardless of pending rows,
  a head change discards the held set, and a held name that leaves the failed
  bucket before the settle is dropped. Its line says why it left:
  `check running again before settle` while a re-run has not concluded,
  `check recovered before settle` when the name is green, and
  `check no longer judged before settle` when a hold label takes the merge
  hold's own row out of the judgement. A re-run that fails is held again. The
  baseline line and the change lines carry `pending-checks=[…]` beside
  `failing-checks=[…]`, because the failing set is the one mergeability reads and so
  lists a row not
  yet completed indistinguishably from a completed red one — a reader took a
  running lane for a red one, and a pending row completing red moves
  only the pending set. Every other event
  — labels, draft, review decision, mergeability, closure — stays immediate
  even with names held, and an exit on such an event does not report them:
  the baseline of the next watch announces them as standing. The hold is bounded like
  the deferral: `MAX_SETTLE_POLLS` (60, thirty minutes at the default
  interval, past the usual run of this repository's E2E and VRT lanes but not
  past a slow `vrt` run) consecutive held polls
  report the partial set under a `checks unsettled after N polls` line
  instead — silence is never success. The callers (Gate 2, the renovate
  sweep) answer `check FAILED` with read-fix-push, and that push creates a
  new head that cancels the rest of the run, so a per-check exit bought
  latency alone at the price of one full context read per wake. Making this a
  flag was rejected: the rule would live in every command that starts a watch, and a
  caller starting one without the flag would silently fall back to the expensive
  behaviour — the same shape as the heartbeat constant above.
- **Every judged row green BUT FOR the acknowledged standing checks is an
  event.** The names a `--ack-standing` baseline announces as `check FAILED`
  are that watch's acknowledged set, bound to the head they were read from.
  The transition into "approved, not draft, no opt-out label, settled, every
  judged row green except names in that set" is reported once per episode as
  `merge blocked by acknowledged standing checks [<names>]` and exits 6;
  on the baseline the line prints without exiting, the flag's own posture. On
  a stack the same two sibling rules the stall asks (`stack-hold.mjs`,
  `layer-checks.mjs`) are asked at the same seat, the CI rule forgiving a
  sibling's COMPLETED red by NAME when the name is acknowledged — a pending row
  still holds, a red under another name still holds, an unreadable answer
  still holds — so the event fires only when every open layer reads the same
  modulo those names. No patience precedes it: the gate refuses such a head,
  so no automation is late. `BLOCKED`, `UNSTABLE` and `BEHIND` are all
  admitted for recovery. Acknowledgement never permits a merge, even for
  a cost or quota failure on a single layer. `DIRTY` alone is
  excluded, being a different job whose transition is already an event. The
  merge gate, the stack driver and their shared modules are unchanged and
  stay fail-closed: this is an added report, never a relaxed verdict. A head
  change discards the set — the new head's failures take the held/settle path.
- **A required context with no row on the head is an event**. Every
  judgement above is about a row the rollup carries, so a context the target
  branch requires and the head never received is in no set: the failing and
  pending sets read empty while the ruleset keeps the pull request `BLOCKED`
  (#5867 — a CI run that ended `failure` with all six of its jobs green and
  its fan-in job `db-int` never created; `BLOCKED` for 3 h 26 min, a head the
  watcher read as `watching (no change)`).
  The baseline reads the required contexts of the branch the pull request
  merges into — `stack.base.ref` when stacked, `base.ref` otherwise, in ordinary
  and `--layer-only` arms alike — once per watch, and names a non-empty set on
  its own line; an unreadable set warns once and detects nothing, an empty one
  says nothing and detects nothing. A required name is missing when no row
  carries exactly that name, whatever the row's kind or conclusion
  (`packages/harness/src/required-missing.mjs`). A fan-in job's row does not
  exist until the jobs it needs have ended, so a missing name counts only on a
  poll where the pull request is open, no row is pending, at least one judged
  check-run exists, the last settled mergeability is `BLOCKED`, and the head's
  workflow-run set is non-empty with every run completed. That set is the
  `actions/runs?head_sha=` read the fossil lineage already makes; it is made
  only on a poll the other terms hold on, and the two share one read of it
  per poll. A run still in progress, or a read that fails (one `warn:` per
  head), starts the count over; a poll inside the `UNKNOWN` window is not
  counted and resets nothing. `STALL_POLLS` consecutive counted polls print one
  `required check missing: <name>` line per name and one
  `required checks missing on <sha7>` line naming the re-run candidates with
  their `attempt` — completed runs that concluded anything but success,
  skipped or neutral, left no red row and have no successful run of their
  workflow on the head — and exit 6, once per head and missing set. `DIRTY`
  is excluded because GitHub runs no `pull_request` workflow on a conflicted
  head (its documented behaviour, not measured here) and that transition is
  already an event; `CLEAN` and `UNSTABLE` are GitHub saying the required set
  is satisfied. The event reads no label, approval and opt-out alike: a re-run
  costs a CI round whoever is waiting on it. It asks the review admission in
  one case. The review writes the `claude-approved` status from a
  `workflow_run` run at the default branch's commit, which is not among the
  head's runs, so that context had no row while its review was still queued or
  running, and the report advised a re-run that removed the approval of a head
  that had passed (seen on two pull requests on 2026-12-26). When
  `claude-approved` is among the missing contexts, the poll on which the report
  is due asks the admission for this head, and no other poll does. `pending`
  leaves that context out, starts the count over and prints one line per review
  run that says nothing is to be re-run, which is no event. Any other answer
  reports the context, and the summary line gives the admission's state and
  reason for it in place of advice to find and re-run a workflow. An admission
  that GitHub transiently failed to answer is that poll's failed read, and
  nothing is reported on it. Other missing contexts are judged as before.
  Under `--ack-standing` the first
  report is line-only and a later one exits — the stall's form, because the
  patience keeps it off the baseline. A report that carries the answer of a
  review that the same watch read as running exits, the first one included.
  The watcher only reports: the re-run is
  the loop's (`DELIVERY.md` Gate 2 — the whole run, once, for a candidate at
  `attempt=1`), and an unattended pull request is ADR-0007's residue.
- **A row the merge gate does not judge, this watcher does not judge either,
  and the exclusion reaches `mergeStateStatus` as well**. Railway's
  deploy-preview commit statuses left the gate's decision but not this one, so
  a red preview was still reported as `check FAILED` — waking the loop for a
  condition no lane in this repository can act on, three times on #2490 — and
  still sat in the failing set that mutes `automerge stalled`, on exactly the
  pull requests the gate had just started merging. Which contexts those are is
  the gate's own predicate, imported rather than restated
  (`packages/harness/src/deploy-preview.mjs`). Excluding the ROWS is only half of it,
  because GitHub's `mergeStateStatus` rolls up what the gate ignores: a red
  preview reads `UNSTABLE`, and a stall detector testing for `CLEAN` alone
  would stay silent on the same pull requests for the second time. So
  `UNSTABLE` is admitted, but only while a non-green preview EXPLAINS it and
  every judged row is green — an `UNSTABLE` this watcher cannot account for,
  a red non-required check run above all, still refuses, and `BLOCKED`,
  `DIRTY`, and `BEHIND` are untouched. Each excluded row is named in the log
  with its state, so silence is never success and the classification stays
  reconstructable from the log alone.
- **`mergeStateStatus` is judged against the last SETTLED value.** `UNKNOWN` is
  not a mergeability state — it is GitHub answering "cannot currently be
  determined" while it recomputes, which every push to the base triggers. The
  watcher names the computing placeholders and treats every other value,
  present and future, as settled and actionable (fail-closed by default rather
  than by an allowlist of terminal transitions). Entering and leaving the
  window are line-only; a transition ACROSS it is reported as
  `<settled> -> <new>`, never `UNKNOWN -> <new>`, because that is the pair the
  Gate 2 playbook reads. A window persisting beyond a fixed poll bound is
  itself an actionable event — silence is never success — and is acknowledged
  once under `--ack-standing` so a wedged PR cannot become a busy loop. The
  automerge-stall detector reads the same settled value, so a window neither
  rewinds its streak nor lets a stall be declared mid-window: an orchestrator
  is never told to merge a pull request whose mergeability GitHub is still
  recomputing, since that recomputation can land on `DIRTY`.
  One settled change is a line and no event: the one that lands on the state
  the merge automation merges from — the watched pull request's own row open,
  approved, at least one judged check and every judged check green, no opt-out
  label, `CLEAN` or the preview-only `UNSTABLE` above. The automation's merge is the next thing to
  happen there, so the wake would carry no decision; measured, a loop woken
  by it either started its watch again or merged by hand seconds ahead of the automation
  (ADR-0007). The line says `the merge automation's turn, not an event`, any
  other event of the same poll still exits, and a change to any other value —
  or the same change where the row is not ready — exits. What speaks if
  the automation does not come is `automerge stalled`, after seven
  consecutive ready polls and two more for each further layer of a stack,
  at most twenty (ADR-0007 has the rule and the measurement), and
  `--ack-standing` does not acknowledge a stall that follows this line: the
  line is no exit, so the stall is the only word left; the other standing reports wait three polls.
  Judging raw poll-to-poll transitions instead
  woke the loop twice per `main` push with nothing to act on, and each empty
  wake opened a gap between the old watcher exiting and the restarted one taking
  its baseline that `--ack-standing` then burned into that baseline.
  A payload with no `mergeStateStatus` field is a different phenomenon — the
  watcher losing its input, not GitHub declining to answer — and stays settled.
- **Wait-for-next-event semantics:** the watcher exits as soon as the next
  actionable event is reported. The runtime adapter collects the result;
  only a monitor with wake-on-exit semantics also wakes the session. **Exit is the
  signal that a watch ended; a missing `terminal` line has ENDED too, so
  classify before starting again** — the exit CODE carries WHICH reason it was,
  and the line adds only the detail a code cannot hold (which poll error, how
  many): an actionable event exits 6; merged is the only exit 0; closed exits 3;
  quota and repeated/read errors exit 4. A retained quota suspension overrides
  immediate restart and generic outage retries; missing detail must be reconciled
  without bypassing it. Budget exhaustion (`--budget-minutes` on the
  wall clock, or `--budget-polls` by count) exits 5. The `terminal` line copies
  that reason onto stdout for a reader, and stdout is a channel a truncated
  capture drops without a trace, so
  a missing line is a delivery or instrument fault rather than evidence of a
  watch still running — a doubled watcher is noise where an unwatched window is
  not, which is the direction that decides it. Exit 2 (`usage`) is the one
  designed exception that prints no `terminal` line: the arguments were
  rejected, so no watch was ever started and there is nothing to report. To keep
  the line deliverable at all, the watcher sets `process.exitCode` and leaves
  its poll loop rather than calling `process.exit`, which discards whatever
  stdout has not yet handed to the OS — every line past the pipe buffer of a
  run whose output outgrew it, the terminal line among them. Waiting on a
  reader is bounded on both sides FROM THE MOMENT THE REPORT IS MADE, because
  from there the code is the report and no reader may cost it: a read end that
  closes afterwards raises `EPIPE`, whose default handling would replace that
  code with a crash, and a read end held open without draining would leave no
  exit at all — the one state this convention cannot classify. The first is
  caught and the second is capped by a flush grace, after which the process
  exits with its code and abandons the rest of the text. Before any report, a
  reader that walks away still crashes the watcher out at exit 1, exactly as it
  did before: nothing was reported, so there is no code to protect, and a crash
  is a termination this convention already covers. Failing-check set churn
  that has no action remains line-only, as does a mergeability recompute
  window. No new terminal reason is minted for the bounded window: it exits 6
  like every other actionable event, and its line says why. After the loop
  acts, it starts a fresh watch and receives a new full baseline.
- **Standing-state acknowledgement:** a deliberate maintainer escalation may
  start the watch again with `--ack-standing`. Standing lines are still printed but do not
  cause an exit/start-again busy loop. Without this explicit acknowledgement, a
  standing actionable baseline announces and exits.
- **Self-heal on every wake:** reconcile the current invocation's claims,
  child handles and watches. Restore missing waits and resume the same
  child. Neither a quiet branch nor a lost shell handle establishes
  completion (ADR-0075).
- **Human gates are visible asks:** waiting on the maintainer is valid only
  when the turn ends with a self-contained question or final brief that asks
  for a reply (ADR-0079). A timer or heartbeat is telemetry, not
  communication. Self-heal re-presents a missing ask before waiting again.
- **Claude timer wakes are hints:** interval pacing or one observed quota
  recovery bound are the only timed waits,
  and it may arrive late or never. Codex's native goal or authorized
  automation has its own continuation contract; it is not classified by
  Claude's timer behavior.
- **Concurrent loops coordinate per unit, not per backlog.** Twin builds are
  fenced by the claim-before-write commit (ADR-0075). Selection races are
  fenced by a reservation commit on the unit's branch. GitHub accepts only one
  first push of that branch, so one driver gets the issue and moves it to In
  Progress before dispatch (ADR-0239). A quiet period does not return it to
  the pool. `PROGRESS.md` is untracked and appended post-merge (ADR-0110), so
  concurrent drivers do not share a tracked ledger write.

`DELIVERY.md` is the operator-facing contract; this ADR records why the liveness
mechanisms have this shape. `agent-runtime` holds the generated per-runtime
instructions used by both the loop and standalone PR sweeps. The runtime
contracts are documented in OpenAI's [goal guide](https://learn.chatgpt.com/use-cases/follow-goals)
and [hooks reference](https://learn.chatgpt.com/docs/hooks); neither a generated
instruction nor a script fixture proves live unattended delivery. That requires
an authorized runtime exercise through a turn boundary.

## Alternatives considered

- **Prose-only start-again rules** — an interrupt destroys the turn that would run
  them, and prose cannot test PR-state classification or terminal behavior.
- **Shorter or redundant timer wakes** — multiplying an unreliable mechanism
  does not make it a lifeline.
- **A forever heartbeat or streaming PR watcher** — the runtime may withhold
  mid-stream output. Single-shot completion and event-triggered exit make
  delivery observable.
- **`gh pr checks --watch`** — covers checks but not labels, mergeability,
  review outcome, closure, or withheld-approval standing states.
- **A `check STUCK` event in the watcher for a pending row past a deadline**
  — rejected by the maintainer's ruling: the bound belongs to the
  job, where GitHub enforces it and the existing failure path recovers it,
  not to a second timer in the reader.
- **Making an hour of quiet an event that ends the watch** — the woken model
  has no decision to take, the same shape as `check STUCK` above and the
  shorter budget below. The notice goes to a person and the watch stays up.
- **Not counting a held or acknowledged pull request as quiet** — the
  two-hour stop stood in an acknowledged state, and a driver that placed a
  hold and then stopped would stay silent.
- **Repeating the quiet notice at an interval** — a watch that runs to its
  budget would notify up to 24 times for one pull request. What to do about
  an unread notice belongs to wherever the command delivers it.
- **Waiting for the end date before reading the records** — the condition
  asked for one case, and one was on record, so the 77 days that remained
  could not change the outcome. Until the reading, every `quiet for` line
  would have asked its reader for a record that decided nothing.
- **Keeping the request on the line as a running count of stops** — a count
  that no decision reads has no reader, and each new kind of stop already
  earns an issue and one more named state in the watcher.
- **A pull request comment as the notice** — the watch runs on the
  maintainer's own credentials, so the comment notifies nobody, and the watch
  would start writing to GitHub.
- **A `--quiet-minutes` flag** — the same objection as `--settle` below; the
  threshold and the command are a repository's values and live in its config.
- **A default command (a desktop notification)** — the defaults are inherited
  by every repository that uses the harness, on any machine, and where a
  notice goes is the maintainer's choice.
- **Reporting a missing required check only in the #5867 shape (a run that
  ended `failure` with no red row)** — fits one incident whose cause is
  unknown. A required workflow that never started (`action_required`, a path
  filter added later) leaves the pull request `BLOCKED` forever just the same
  and would stay silent. The shape names the re-run candidate instead of
  gating the event.
- **Deciding a required check is missing from the rollup alone, without the
  run set** — a fan-in job's row appears seconds after its last lane ends
  (measured: 8), a window in which no row is pending and the run is still in
  progress; the patience alone would be what stands between that window and a
  false wake.
- **The watcher re-running the run itself** — it holds a read token and
  reports; acting stays with the loop and the existing automation.
- **Webhook infrastructure** — can push events but adds a receiver and state
  service for a repository-local control loop. A bounded poller covers the
  required state with no new infrastructure.
- **Streaming by default with an opt-in exit flag** — one forgotten flag
  silently restores the blind wait. Event exit is the only default behavior;
  only standing-state acknowledgement is opt-in.
- **A `--settle` flag on the watcher, or a heartbeat kept behind a
  `--heartbeat` option** — each puts the cheap behaviour behind an argument,
  so a caller that forgets it runs the expensive one silently; the rule
  belongs in the behaviour, not in an option. The heartbeat option itself was
  tried (30-minute default, `off` to turn it off) and removed.
- **Reporting nothing until the head settles** — the held names would vanish
  from the log until the exit; the held line keeps the log readable in order
  and keeps silence from reading as success.
- **Making the settle itself an event under `--ack-standing`** — it fires at
  the same moment but carries no decision: approval, draft, opt-out and the
  sibling layers are unread, so the wake costs a full context read to find out
  which failures still block the PR. The event identifies those checks
  so the driver can start recovery.
- **A shorter default `--budget-minutes` to cut the wait** — budget expiry
  carries no decision either, and every new start opens the baseline window
  `--ack-standing` burns state into. What is bounded is the driver's
  wait, not the watcher's default.
- **Teaching the merge gate the acknowledged set so it merges the head** — a
  relaxed verdict and a reversal of fail-closed (maintainer ruling). The
  report is added; the judgement stays where it was.
- **One driver per backlog** — unnecessarily serializes independent units once
  issue selection, claim commits, and the untracked ledger provide separate
  coordination boundaries.
- **An allowlist of terminal `mergeStateStatus` transitions** — fail-open: a
  value GitHub adds to the enum later would be silently ignored. Naming the
  computing placeholders and defaulting everything else to actionable inverts
  that, and lets the enum be swept by identity in the tests instead of by a
  transition table that passes just as happily when empty.
- **Suppressing every transition that touches `UNKNOWN`** — drops the real
  event: `CLEAN → UNKNOWN → DIRTY` is a genuine conflict with `main`, and
  suppressing both edges of the window loses it entirely.
- **Waiting out a computing window forever** — silence is never success. A
  window that outlasts its bound is evidence of a wedge or a lost read
  permission, not of a recomputation still in progress.
- **Writing the terminal line synchronously (`fs.writeSync`) instead** — a
  synchronous write overtakes the asynchronous ones still queued ahead of it,
  so the line arrives out of order and "the last line is the terminal line"
  stops being readable.
- **Copying the terminal line to a second channel (a file, or stderr)** — the
  exit code already arrives on a channel independent of stdout, so the copy
  buys nothing and costs a flag, a cleanup, and a stale file.
- **Waiting on stdout for as long as it takes** — node's own default, and
  fail-OPEN here: a reader that stops draining without closing turns the
  watcher into a live process that never exits, which the revised convention
  reads as neither ended nor classifiable. A bounded grace keeps the code.

## Consequences

- Killed waits and dead watchers become bounded, diagnosable stalls instead of
  silent loop termination.
- Every actionable PR event reaches the loop through process exit and a
  machine-readable line; the exit is what ends the watch, and silence with no
  exit is evidence of a dead or still-running wait, not an implicit green
  state.
- Human gates cannot deadlock on a question that was never presented.
- The loop depends on a runtime facility that can keep a real process alive and
  route its exit to the session. Without one, liveness degrades to best-effort
  hints and recovery on the next user/runtime wake.
- Polling trades modest GitHub API traffic for zero receiving infrastructure.

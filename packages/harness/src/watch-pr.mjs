#!/usr/bin/env node
// --layer-only keeps the watched layer's events, but reads no sibling and
// claims nothing about the whole stack's readiness or stall, so it reads the
// review receipt only before its own self-hold line and for a red approval
// status on its own head. The rule for the representative handoff lives in
// the DELIVERY.md guide of the `ship-issue` skill.
// Fail-closed PR watcher (docs/decisions/0087): poll one PR
// via `gh` and WAIT FOR THE NEXT ACTIONABLE EVENT — report it, then exit.
// The harness routes a background process's output to the session only when
// the process exits, so emitting a line while continuing to poll would not
// wake the loop. Exit IS the delivery mechanism: one watch = one event; the
// loop acts, then starts a fresh watch.
//
// The watcher REPORTS; acting on the event stays in the loop and the existing
// automation (never in this script — it holds no token beyond read). Towards
// GitHub the watch only reads; the one other thing it does is start the quiet
// notice's configured command (below).
//
// Silence is never success: the EXIT is the signal that the watch ended, and
// its code carries the reason — the `terminal` line copies that reason onto
// stdout for a reader, and stdout is the channel a truncated capture drops —
//   terminal merged                → exit 0 (the ONLY exit-0 path)
//   terminal closed-without-merge  → exit 3
//   terminal error …               → exit 4 (quota immediately, or K poll failures)
//   terminal budget-expired        → exit 5 (the next watch starts with a baseline)
//   terminal event                 → exit 6 (actionable event(s) reported —
//                                    the normal wake path; act, then start again)
// Bad usage exits 2 after a usage message and prints no `terminal` line: the
// arguments were rejected, so no watch was ever started. A failed poll (gh error,
// unparsable or malformed JSON) emits `watch-pr: error: …` and keeps polling —
// an error is never converted into "no change"; a success resets the counter.
// A review admission GitHub transiently failed to answer (a 5xx or no response
// — `transient`, github-read.ts) is the same failed read: `error: review
// admission: …`, the same count, never `review blocked`, and the counter goes
// back to zero only on a poll that read the snapshot AND every admission it
// asked for. A 4xx, a mismatched receipt or a missing run stays `review blocked`.
//
// The review receipt is read where a line would vouch for the approval:
// right before `automerge stalled` and `merge blocked by acknowledged
// standing checks`, and before the self-hold line, which
// says nothing else holds the pull request (ADR-0087). The one other place is
// a red approval status, in the next paragraph. Every other poll reads
// approval from the `claude-approved` label, and the stall's patience runs on
// it. On a stack the representative admits each open sibling at the same
// moment, after its own layer. A line prints only when every admission it asked
// for admitted. A refusal (`blocked` or `closed`) is said once, a `blocked` one
// as an event, and is kept under the heads it read, the watched pull request's
// labels and the `claude-approved` status on its head; while that key stands,
// the refusal is the approval and nothing is read again. A `pending` answer is
// not kept: the next poll that would print the line asks again. It is
// remembered, though, for the life of the process, as the pull request and the
// head whose review this watch read as running (see --ack-standing). What this
// gives up is time: a broken receipt is seen at the stall, minutes after the
// label, instead of on the first poll.
//
// A fourth place asks the same admission, about the watched pull request only:
// a `claude-approved` status that is red on the head of an open pull request
// that is no draft. The review runs on `workflow_run`, so its jobs are no
// checks of the head, and a review that withheld its approval, broke or was
// cancelled leaves only that red status there. The third consecutive poll that
// reads it asks, and every third one after a `pending` answer, which prints
// `review pending` once per review run and is no event. A verdict that is not
// PASS prints `approval withheld` with the run, unless the `review` check
// below already said so for this head. A run that ended without a verdict
// prints `review blocked` with the command that runs it again. Any other
// `blocked` answer prints the admission's own line. Each of the three is an
// event and is kept like any refusal, and a `closed` one is a line. An
// admitted review waits one poll, because the status is written seconds
// before its run ends: if the same red status stands on the next poll, one
// line says that the review passed and its status was not written, as an
// event. Nothing here reads the run that the status names: a newer review of
// the head can be running, and the merge hold writes the status red under a
// run of its own. This place reads no commits and no sibling, and
// `--layer-only` asks the same way.
//
// The watched pull request's commits are read at the same place, once its own
// receipt admitted, and judged by the rule the merge paths
// use (`readerPatchRefusal`, approval-convention.mjs): a commit that carries an
// update reader's patch, or commits nobody could read in one page, make the
// automation refuse the pull request for good (ADR-0209). None of the three
// lines prints then. One line gives the automation's reason, says that this is
// NOT a stall, and asks for no merge; it is a line and no event, because the
// loop has no move. The refusal is kept under the head it read: while that head
// stands the commits are not read again and nothing is said twice. A commits
// read that fails is a counted poll failure, and the next poll reads again. A
// stack's other layers are not read: the stack driver reads every layer itself.
// Confirmed quota bypasses every fallback and ends this watch immediately; the
// rules for suspending and recovering the connection before a watch starts
// again live in agent-runtime.
//
// Actionable (report + terminal event): a change in state, draft, labels,
// mergeStateStatus (DIRTY included), or reviewDecision; the failed check SET
// of one head, reported ONCE that head's checks have settled (`check FAILED`,
// one line per name); a review check green with `claude-approved` absent
// (`approval withheld` — a steady state no diff line reports, emitted once per
// review run). Informational (line only, never an exit): churn of the
// failing-check SET — pending rows appearing and completing while CI spins up
// have no action and would otherwise wake the loop several times per push —
// and churn of the pending SET beside it: the failing set is what mergeability
// reads, so a row not yet completed is listed in it indistinguishably from a
// completed red one, and only `pending-checks` tells the reader which of
// those names are still running (a reader took a running lane for a red one).
//
// `check FAILED` is per HEAD, not per check. A name entering the
// failed bucket while the head still has PENDING rows — a row not completed,
// or a cancelled fossil whose verdict is deferred below — is HELD: named on its
// own line (`check failing (held):`, a spelling distinct from the event's so a
// reader grepping `check FAILED:` counts reports and nothing else) and not
// reported. When the head settles (no pending row left) the held set is
// reported as one event: a `check FAILED:` line per name, then one
// `checks settled on <sha7>` line, exit 6. Measured before this: one head
// with five red lanes woke the orchestrator five times, each wake re-reading
// its whole context, and every one of those wakes carried the same decision —
// read the log, fix, push — whose push cancels the rest of the run anyway. A
// held name that leaves the failed bucket before the settle is dropped and
// never reported as that failure. Its line says why it left, once per state:
// `check running again before settle` while a re-run has not concluded,
// `check recovered before settle` when the name is green, and `check no longer
// judged before settle` when its rows left the judgement (the merge hold's own
// row under a hold label). A re-run that fails is held again. A failure entering
// a head that is ALREADY settled has nothing to wait for and reports at once.
// The baseline poll is fail-closed regardless of pending rows: every standing
// failure is announced there and exits unless --ack-standing (below). A head
// change discards the held set — the new head's failures are its own set — and
// so does any OTHER event that exits the watch with names still held: those are
// not reported, and the next watch's baseline announces them as standing.
// The hold is bounded, like the deferral's: MAX_SETTLE_POLLS consecutive polls
// with names held and rows still pending report the PARTIAL set the same way,
// under a `checks unsettled after N polls` line instead of the settled one —
// silence is never success, and a starved runner pool must not turn a red head
// into a quiet hang. The streak counts only polls that hold a name; a head with
// no failure and long-pending rows is a state to wait on, not to bound.
//
// `mergeStateStatus` is compared against the LAST SETTLED value rather than
// the previous poll, because not every value GitHub returns is a state:
// `UNKNOWN` means "cannot currently be determined" while it recomputes
// mergeability, which every push to the base triggers. Judgment is deferred
// for the duration of that window — its edges are line-only, and a real change
// ACROSS it reports as `<settled> -> <new>` (the pair a Gate 2 playbook reads)
// and exits. A window outlasting UNKNOWN_POLLS is itself reported as one
// `terminal event`, since silence is never success; --ack-standing
// acknowledges the first such report so a wedged PR cannot busy-loop.
// COMPUTING_MERGE_STATES names the placeholders and everything else is settled,
// so an enum value GitHub adds later still wakes the loop. A missing
// mergeStateStatus field is `(unknown)` and settled: the watcher losing its
// input is a different phenomenon from GitHub declining to answer. The
// automerge-stall detector below compares the same settled value, so a window
// neither rewinds its streak nor lets it declare a stall mid-window.
//
// One settled change is a line and no exit: the one that arrives at the state the
// merge automation merges from — this pull request's own row reading approved,
// every judged check green, no opt-out label, `CLEAN` (or `UNSTABLE` by deploy
// previews alone). It is that automation's cue, and the loop it would wake has nothing to decide: measured,
// it either waited or merged by hand seconds ahead of the automation, into the
// same merge (ADR-0007). The line carries `the merge automation's turn, not an
// event`; `automerge stalled` below is what speaks if the automation does not
// come, and any other event of the same poll still exits.
//
// Two further standing conditions are actionable: a STACKED pull request
// sitting in draft (the gh-stack CLI creates layers as drafts by default and
// a draft layer silently blocks the whole stack's merge — ADR-0150), and
// `automerge stalled` — OPEN + mergeable + `claude-approved` + at least one
// judged check-run, every judged check green + no opt-out label persisting
// across polls (commit statuses complete without firing a `workflow_run` event,
// so automerge's event triggers can miss a stack's last green transition —
// ADR-0007; the cron sweep bounds that miss, and this event wakes an attending
// orchestrator within polls instead. A pull request in no stack has no sweep
// behind it: when GitHub's auto-merge was never turned on for it, this event is
// what says so). It waits five polls and two more per layer, at most
// twenty — seven for a pull request in no stack, which counts as one layer —
// longer than the automation has been measured to take from the last check to
// its merge at each stack size, because the automation judges a stack layer by
// layer (ADR-0007): a recipe handed out sooner sends a hand into the merge the
// automation is about to make. The layer count is the stack's size as read on
// the baseline poll, not the layers still open: a stack whose lower layers
// have merged waits the longer way. Stack membership is read once on the
// baseline poll (REST enrichment, off this PR's row in the open list filtered
// to its head branch, because the single pull request read does not reliably
// carry `stack`, ADR-0150); a PR stacked mid-watch is picked up when the next
// watch starts.
//
// A stall claim about a STACKED layer is a claim about the whole stack, because
// a native stack merges whole (ADR-0150) and `automerge-stack.mjs` merges only
// when EVERY open layer passes. Every predicate above reads this PR's own row,
// so a stack deliberately held one layer down — an opt-out label, a draft, a
// missing approval, a gap in the open run — used to read as a stall on every
// layer above it, forever, and each new watch burned the state into a new
// baseline. So a stall-eligible poll on a stacked PR asks the shared rule in
// `stack-hold.mjs` — the same rule the merge driver applies — and
// reports the holding layer by its real PR number on the STALL_POLLS cadence,
// LINE ONLY: no `terminal` line, no exit, nothing for the orchestrator to do
// but wait, exactly as the zero-judged-rows abstention below. The layer list is
// read ONLY on such a poll and on one ready but for the acknowledged set (below):
// an unstacked PR never asks for it, and a hold that lifts mid-watch is seen
// within polls, which a baseline-only read could not do.
//
// That rule reads the cheap half of the merge condition — draft, opt-out
// label, approval, head SHA, the open run's shape. The other half is the merge
// gate's own question: one layer can still be running E2E while its siblings
// are approved and green. Those siblings must not declare a stall and print a
// recipe `automerge-stack.mjs` would skip. So a poll the cheap rule
// cleared asks `layer-checks.mjs` too, off ONE `gh api graphql` carrying
// every layer's `statusCheckRollup` (`rateLimit.cost = 1`), reduced through the
// modules the gate reduces its own rows with. That is a claim about ROWS: the
// gate also checks, on every verdict, that each workflow run of the head shows
// its rows, and nothing here asks that of a sibling layer.
// The two compose into one hold — cheap first, the merge driver's order, so a
// layer that is both held and red reports the hold — and everything downstream is
// unchanged: one line, on the same cadence, naming the same kind of layer.
//
// Unreadable answers HELD here, which is the opposite of the stack lookup's
// posture two paragraphs up, and the asymmetry of the two harms is the whole
// argument — it lives in `stack-hold.mjs` beside the rule. The layer
// hold banks no stall streak and zeroes it, so the polls spent held are not
// spent toward a stall and a release starts the stall's patience over. An
// unreadable ROLLUP holds under its own word (`layer check rollups unreadable`),
// distinct from an unreadable layer LIST and from any hold a person placed — three
// observations a reader has to tell apart. A hold whose reason CLASS changes
// resets the latch, so the new reason gets its own STALL_POLLS rather than being
// swallowed by the old.
//
// The mirror of that hold is this pull request's OWN opt-out label, and it used
// to be the one hold nothing here named. An opt-out on a SIBLING is reported by
// the paragraph above; an opt-out on the watched row makes the merge condition
// false and the watcher went quiet — 25 polls of `watching (no change)`,
// measured, which is not neutral silence but an active claim that nothing is
// happening while a nameable hold is doing exactly that (and where the label
// arrives AFTER a stall was declared, the log's last live instruction is a
// `gh pr merge` recipe no later line retracts). So it too is reported on the
// STALL_POLLS cadence and LINE ONLY, naming the label actually worn. That the
// baseline's `labels=[…]` already lists it is not an answer: enumerating a
// state is not attributing the CONJUNCTION — everything else present, this one
// label left — which is the same argument `approval withheld` below is built
// on, whose two components are BOTH on that baseline line as well.
//
// The "at least one judged check-run" half is the gate's own floor, shared
// through `judged-rows.mjs` — every green above is a claim about a SET,
// and the empty set satisfies all of them. ADR-0007 already assumes this bound
// ("the watcher has judged every row it did not exclude") when it admits a
// conditional UNSTABLE, so a rollup carrying only deploy previews is a head the
// gate refuses as `no checks yet` while this file called it stalled and printed
// `gh pr merge`, which does not re-run the gate. Zero judged rows is therefore
// an ABSTENTION, reported on the same STALL_POLLS cadence and line-only: it
// names itself as not-a-stall, banks no stall streak, and never exits, because
// nothing is wedged and the loop has no move to make but wait.
//
// A statusCheckRollup row is green iff completed with an allowlisted
// conclusion (SUCCESS/NEUTRAL/SKIPPED; unknown values are
// non-green). Same-named rows are judged per-row, never deduped: a green row
// can never shadow a red same-named row.
//
// The gate's deploy-preview exclusion (docs/decisions/0007) applies here too,
// through the shared predicate in `deploy-preview.mjs`: a StatusContext
// row Railway wrote for a PR preview grades an ephemeral environment, not the
// diff, so it is no merge-decision input and belongs in neither failure bucket
// — nor in `check FAILED`, which without this woke the loop for a preview no
// lane in this repository can act on (measured on #2490: three wakes). The
// exclusion reaches mergeStateStatus as well, since GitHub's roll-up counts
// what the gate ignores; the stall detector below carries that half. Every
// excluded row is named in the log, because silence is never success, and the
// predicate is shared for the same reason supersession is: the gate and this
// file must not classify one thing two ways.
//
// One exception, the merge gate's (docs/decisions/0007) applied to the rollup
// through the shared rule in `supersede-cancelled.mjs`: a CANCELLED row
// left by a `cancel-in-progress` group is forgiven when another run of the same
// workflow on this head is green. Lineage is resolved the way the GATE resolves
// it — through the head's workflow-run set
// (`repos/{repo}/actions/runs?head_sha=`), so the key is the numeric
// `workflow_id`/`id` pair on both sides and the rollup's `detailsUrl` run id is
// only the handle used to look a fossil up in that set. A row whose run the set
// does not carry has no lineage and stays fail-closed. A forgiven row is
// reported once and belongs to neither failure bucket.
//
// The same rule forgives a FAILED row on narrower evidence: a LATER
// run (larger run id) of the same workflow on this head that concluded
// success — the retitle shape, where `pr-title.yml` runs again on `edited` and
// passes while the earlier failed run stays in the rollup. GitHub reads only
// the newest suite per context and workflow, so without this the watcher printed `check
// FAILED` for a head GitHub itself called CLEAN. A green run from before the
// failure, one of another workflow, or a later run that failed too forgives
// nothing, and `superseded failed check-run:` is its own fourth prefix so the
// classifications stay countable in the log.
//
// That read is metered rather than free, because this process polls for a day
// while a fossil stays in the rollup forever. The bound, stated as what it is
// rather than as the best case: at most ONE read per poll, none at all on a
// poll carrying no cancelled or failed row, and none once every fossil on the
// head is forgiven — forgiveness never reverses, so a settled head costs
// nothing further. The per-poll ceiling is reached only while some fossil
// lineage stays unforgiven, which normally ends the watch on the same poll; the
// case that runs the ceiling for a day is a genuinely cancelled or failed
// fossil the loop started a watch over again with --ack-standing, and one read
// a poll there is the price of still noticing a run that forgives it. A
// failed or unreadable answer prints one `warn:` and DEGRADES to the rollup's
// own runs — the weaker `workflowName` + `detailsUrl` key that used to be the
// only one here, which sees only runs that left rows and errs toward reporting.
//
// That forgiveness requires the successor to be green ALREADY, so a poll that
// comes while it is still running used to read the fossil as a real failure and
// exit — the `cancel-in-progress` window is four seconds wide on this
// repository (measured on run 32457345771). Reading the run set is what makes
// that successor VISIBLE at all in the widest part of the window: a run GitHub
// has created but whose jobs have not started (`status=queued`) leaves no
// rollup row, so the rollup-only lineage saw no sibling and reported a fossil
// whose successor already existed (the fossil is cancelled BY that successor's
// creation, so one always exists). A cancelled row whose siblings
// have not concluded yet — or a failed row with a LATER run of its workflow
// still running, the minute after a retitle — is a verdict this file can DEFER
// instead: reported once on its own line (`awaiting successor run:`, a third
// prefix so the classifications stay countable in the log), kept OUT of
// `check FAILED` so it
// wakes nobody, and kept IN the failing-check set so every mergeability reader
// below — `automergeReady`, the stall detector, `reviewCheckGreen` — sees the
// exact bits it saw before. The successor's own conclusion resolves it within
// polls: green forgives, red reports. Deferral is the poller's move alone and
// stays out of `supersede-cancelled.mjs`, because the merge gate sharing that
// rule gets ONE shot and cannot wait — it already refuses such a head, so the
// two never disagree about whether to merge, only about how long to look.
//
// Deferral is bounded. A wait that outlasts MAX_DEFER_POLLS consecutive polls is
// itself reported as one event and ends the watch: silence is never success
// (docs/decisions/0087), and a successor that never concludes — cancelled in
// turn, or starved on a saturated runner pool — would otherwise trade a false
// wake for a quiet hang. Each fossil keeps its own streak, and a deferral that
// lifts resets it, so only an UNBROKEN wait reports.
//
// Standing states on the baseline poll (a check already failed, approval
// already withheld) are announced AND exit — fail-closed: a crash restart
// must not sit silently on an actionable state. When the loop starts a watch
// again while DELIBERATELY leaving such a state unresolved (e.g. the withheld
// reason is escalated to the maintainer), it passes --ack-standing: the
// baseline still prints the standing lines but does not exit on them — only a
// NEW event does. The refusal of a review is read polls after the baseline, so
// there the first one that an acknowledged watch reports is the acknowledged
// one, with one exception: a refusal about a pull request and head whose review
// this same watch read as running. That review ended during the watch, so its
// refusal is new to the loop and exits, and the acknowledgement stays unspent.
// The same holds for the report of a `claude-approved` row that is missing.
// A watch started again without the flag on a standing state
// costs one extra bounce, never a busy loop, as long as every new start that
// leaves the state unresolved carries the flag.
//
// The names that baseline announced under --ack-standing are this watch's
// ACKNOWLEDGED SET, and they open one more actionable event: the
// TRANSITION into "every judged row is green BUT FOR the acknowledged ones",
// with approval present, no draft, no opt-out label, the head settled, and — on
// a stack — every open sibling reading the same modulo those names
// (`layer-checks.mjs` forgives a sibling's completed red by NAME, and
// only there; the merge gate never learns the set and stays fail-closed). The
// merge gate refuses such a head, so no automation is coming and there is
// nothing to be patient for: the line is printed on the first settled poll the
// predicate holds, once per episode (the latch resets while it is false), and
// exits 6 — on the baseline it prints and does not exit, the same posture every
// other standing state takes under the flag. Without it, watchers sat for hours
// on exactly that state while the only line naming it was a `failing-checks`
// information line, and nobody was waiting on the merge (ADR-0087). `BLOCKED`,
// `UNSTABLE` and `BEHIND` all report blocked checks. Only
// `DIRTY` is excluded, being a different job whose
// transition is already an event. The set belongs to one head: a head change
// discards it, and the new head's failures enter the held/settle path above.
// `failingChecks` empty and non-empty split this predicate from
// `automerge stalled` exactly, so the stall branch and every counter it keeps
// hold their values.
//
// One more event is about a row that does NOT exist. Everything above judges
// rows the rollup carries, so a context the base branch REQUIRES and the head
// has no row for sat in no set at all: a CI run can end `failure` with every
// job green and its fan-in job never created, and the ruleset then keeps the
// pull request `BLOCKED` while this file reads `failing-checks=[]
// pending-checks=[]` and `watching (no change)`. The merge gate judges the rows
// that exist too, so nothing woke the loop again (ADR-0007). So the baseline
// reads the required contexts of the branch the pull request merges into —
// `stack.base.ref` when stacked, `base.ref` otherwise, in ordinary and
// `--layer-only` watches alike, once per watch — and names the set on its own line
// when it is not empty; unreadable warns once and detects nothing, empty says
// nothing and detects nothing. The rule lives in `required-missing.mjs`: a
// required name is MISSING when no row carries exactly that name, whatever the
// row's kind or conclusion.
//
// A missing name is normal for part of every pull request's life — a fan-in
// job's row is created only when the jobs it `needs` have ended (measured: 8
// seconds after the last lane) — so four things have to hold before it counts.
// The pull request is OPEN; no row is pending and at least one judged check-run
// exists; the last SETTLED mergeability is `BLOCKED` (GitHub starts no
// `pull_request` workflow on a conflicted head, so `DIRTY` has its own event
// and its missing rows mean nothing; `CLEAN` and `UNSTABLE` are GitHub saying
// the required set is satisfied; `BEHIND` is answered by updating the branch,
// which makes a new head); and the head's workflow-run set is non-empty
// with every run `completed`. The last is read off `actions/runs?head_sha=`,
// the reader the fossil lineage already uses, and only on a poll the first
// three hold on — so a head with a pending row, a `DIRTY` head and a `CLEAN`
// head cost no read, and a fossil's lineage read and this one share ONE read of the
// set per poll. A run still in progress restarts the count; so does a
// read that fails, which warns once per head. A poll inside the `UNKNOWN`
// window is not counted and resets nothing.
// STALL_POLLS consecutive counted polls report it: one `required check
// missing: <name>` line per name, then one `required checks missing on <sha7>`
// line naming the runs worth re-running WHOLE (`gh run rerun <id>`, not
// `--failed`) with their `attempt`, and `terminal event`. The candidates are
// the completed runs that concluded anything but success/skipped/neutral, left
// no red row behind and have no successful run of their workflow on the head,
// which is usually the CI run alone. Once per head and missing set; the count and the
// latch start over when the condition lapses or the set changes. It reads no
// label — not `claude-approved`, not an opt-out — because a re-run costs a CI
// round whoever is waiting. One required context is no row of the head's own
// runs: the review writes the `claude-approved` status from a `workflow_run`
// run at the default branch's commit, so "every workflow run of this head
// completed" is true while that review is queued or running. When that context
// is among the missing ones, the poll on which the report is due asks the
// review admission for this head first, and no other poll asks. `pending`
// leaves the context out of the report, starts the count over and prints one
// line per review run that says nothing is to be re-run: a line and no event,
// because starting the DCO run again there is what the old advice led to
// (ADR-0087). Any other answer reports the context, and the summary gives the
// admission's state and reason in place of advice to re-run a workflow. An
// admission that GitHub transiently failed to answer is this poll's failed
// read, and nothing is reported on that poll. The other missing contexts are
// judged as before. The patience is why --ack-standing takes the
// stall's form here rather than the baseline's: the first report of an acked
// watch is line-only, a later one (a new head) exits. A report that carries
// the answer of a review that this watch read as running exits in either case.
// Why "why is the row
// missing" is not asked: the watcher cannot map a missing context to a
// workflow (the row it would read that from is the one that is absent), and a
// required workflow that never started is `BLOCKED` forever just the same.
//
// The quiet notice is for a person, not for the loop, and it is no event: no
// exit, no `terminal` line, nothing a model wakes on. Every event above names
// one state, and a pull request stopped in a state none of them names had only
// the 24-hour budget behind it (ADR-0087: 3 h 26 min and about 2 hours, each
// answered by naming one more state). A QUIET poll is one on which the watch
// printed nothing, or only `watching (no change)`; any other line — a change, a
// hold, a `warn:`, an `error:` — makes the poll not quiet and starts the count
// over. The watch already prints a line for every change worth saying, so
// counting its own silence measures "no event and no change" with no second
// list of fields to keep in step. The count is of polls, not of the wall
// clock: a machine that slept made no polls, and must not read as an hour of
// quiet on waking. When the unbroken count reaches
// `watch.quietNotice.afterMinutes` of the harness config (60 by default, longer
// than the slowest CI job's own timeout, so a hung job fails by GitHub's clock
// first and takes the `check FAILED` path), the watch prints one
// `quiet for <M> minutes` line with the state it last read, and starts
// `watch.quietNotice.command` once: an argument list started without a shell,
// the notice text appended as ONE last argument, waited on for ten seconds.
// The line says how that went (`notified`, `notice command failed (…)`, or `no
// notice command configured` — the default, which starts nothing). Held and
// acknowledged states count too: the two-hour stop above stood in a named,
// acknowledged state. Once per unbroken run of quiet polls; the first poll that
// is not quiet prints `quiet ended after <M> minutes` before its own lines, and
// a later run can notify again. A `--layer-only` watch prints both lines and
// starts nothing: a stopped stack goes quiet on every layer at once, and the
// representative's notice is the one a person needs.
//
// Usage:
//   REPO=<owner>/<repo> pnpm exec mw-watch-pr <pr-number> \
//     [--interval-seconds N=30] [--max-consecutive-errors K=10] \
//     [--alive-every-polls M=20] [--budget-minutes B=1440] [--budget-polls P] \
//     [--ack-standing] [--layer-only]
// The quiet notice has no flag: its threshold and command are the harness
// config's `watch.quietNotice`.
import { spawnSync } from "node:child_process";
import { readJson, readSnapshot, projectCheck } from "./watch-snapshot.ts";
import { PagedReadError, readPagedEnvelope } from "./paged-read.mjs";
import { APPROVED_LABEL, pullCommitsPath, readerPatchRefusal } from "./approval-convention.mjs";
import { NO_JUDGED_ROWS_REASON, hasNoJudgedRows } from "./judged-rows.mjs";
// The row normalisation and the rollup-derived lineage live in
// `./layer-checks.mjs` with the rule that consumes them for a SIBLING layer, so
// one implementation classifies this pull request's rows and its siblings',
// and one thing is never mapped two ways.
import { MAX_LAYERS, rollupLineage, rollupRow, stackChecksHoldReason } from "./layer-checks.mjs";
// The base branch's required-context set, parsed by the repaint's own reader so
// the watcher names exactly the rows the merge path would re-run.
import { parseRequiredContexts } from "./repaint-cancelled.mjs";
import {
  everyRunCompleted,
  missingRequiredContexts,
  rerunCandidateLabel,
  rerunCandidates,
  workflowLabel,
} from "./required-missing.mjs";
import {
  OPEN_PULLS_PER_PAGE,
  MAX_PAGES,
  OPT_OUT_LABEL,
  headOpenPullsPath,
  parseOpenPullsPage,
  selectStackLayers,
  stackHoldReason,
  stackMembership,
} from "./stack-hold.mjs";
import { admitReview, reviewAnswer, transport } from "./review-receipt.ts";
import {
  GitHubReadError,
  githubRead,
  readMemory,
  readTarget,
  transient,
  unreadable,
} from "./github-read.ts";
import { isSuccessorRun, supersedeCancelled } from "./supersede-cancelled.mjs";
import { loadHarnessConfig } from "./harness-config.mjs";
import { repoRoot } from "./repo-root.mjs";

const REVIEW_CHECK = "review";
const LAYER_ROLLUP_PER_LAYER = 100;
// Consecutive polls one fossil may stay deferred before the wait is itself the
// event (see the header). Same count as --alive-every-polls' default, which at
// the default interval is about ten minutes — far past any `cancel-in-progress`
// window and past a cold runner queue.
const MAX_DEFER_POLLS = 20;
// Consecutive polls the failed set of one head may stay HELD behind pending
// rows before the partial set is reported anyway (see the header). Three times
// the deferral's bound — thirty minutes at the default interval — because this
// repository's E2E and VRT lanes outlast ten minutes, and a bound shorter than
// the slowest lane makes the partial report the normal case, which is the
// per-check wake this hold exists to remove (ADR-0087).
const MAX_SETTLE_POLLS = 60;
const STALL_POLLS = 3; // consecutive counted polls before a standing state is reported
// The patience `automerge stalled` alone waits, where a merge automation exists
// to be late: the automation is given longer than it has been measured to take
// (ADR-0007) before a hand is asked to merge in its place. It judges a stack
// one layer after another, so the wait grows with the layers, up to about ten
// minutes.
const AUTOMERGE_STALL_BASE_POLLS = 5;
const AUTOMERGE_STALL_POLLS_PER_LAYER = 2;
const AUTOMERGE_STALL_MAX_POLLS = 20;
const automergeStallPolls = (layers) =>
  Math.min(
    AUTOMERGE_STALL_BASE_POLLS + AUTOMERGE_STALL_POLLS_PER_LAYER * layers,
    AUTOMERGE_STALL_MAX_POLLS,
  );
// Naming the placeholders rather than the actionable values is the fail-closed
// direction: an enum value GitHub adds later is settled, and still wakes the loop.
const COMPUTING_MERGE_STATES = new Set(["UNKNOWN"]);
const UNKNOWN_POLLS = 5; // consecutive computing polls before the window itself is reported
const SECOND_MS = 1000;
const SECONDS_PER_MINUTE = 60;

function usage() {
  console.error(
    "usage: REPO=<owner>/<repo> pnpm exec mw-watch-pr <pr-number> " +
      "[--interval-seconds N] [--max-consecutive-errors K] " +
      "[--alive-every-polls M] [--budget-minutes B] [--budget-polls P] [--ack-standing] [--layer-only]\n" +
      "  the quiet notice (docs/decisions/0087) is set in harness.config.mjs: watch.quietNotice",
  );
  process.exit(2);
}

// The harness config is read on every start, for the quiet notice: a config
// that cannot be read ends the process on the reader's own error (exit 1, no
// `terminal` line: like bad usage, no watch was started), never a watch
// running on defaults in silence. `REPO`/`GH_REPO`
// first; with neither, the config's `repository`.
const config = await loadHarnessConfig(repoRoot());
const repo = process.env.REPO || process.env.GH_REPO || config.repository;
const options = {
  "--interval-seconds": 30,
  "--max-consecutive-errors": 10,
  "--alive-every-polls": 20,
  "--budget-minutes": 1440,
  // A budget by COUNT beside the one by clock: the watch ends after this many
  // polls with the same `budget-expired` line and exit 5. Unbounded by default;
  // the harness pins a hold that never lifts to a poll count instead of racing
  // a wall clock against the spawns those polls cost.
  "--budget-polls": Number.POSITIVE_INFINITY,
};
let layerOnly = false;
let ackStanding = false;
let pr;
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 1) {
  if (argv[i] === "--layer-only") {
    layerOnly = true;
  } else if (argv[i] === "--ack-standing") {
    ackStanding = true;
  } else if (Object.hasOwn(options, argv[i])) {
    const value = Number(argv[i + 1]);
    if (!Number.isFinite(value) || value <= 0) usage();
    options[argv[i]] = value;
    i += 1;
  } else if (pr === undefined && /^\d+$/.test(argv[i])) {
    pr = argv[i];
  } else {
    usage();
  }
}
if (!repo || pr === undefined) usage();

const intervalMs = options["--interval-seconds"] * SECOND_MS;
const maxConsecutiveErrors = options["--max-consecutive-errors"];
const aliveEveryPolls = options["--alive-every-polls"];
const budgetMs = options["--budget-minutes"] * SECONDS_PER_MINUTE * SECOND_MS;
const budgetPolls = options["--budget-polls"];

// The quiet notice (see the header). `quietPolls` is the unbroken run of quiet
// polls, `quietNoticed` whether that run has been announced, and `pollSpoke`
// whether the poll in progress printed anything but the liveness line.
const quietNotice = config.watch.quietNotice;
const quietThresholdPolls = Math.ceil(
  (quietNotice.afterMinutes * SECONDS_PER_MINUTE) / options["--interval-seconds"],
);
const NOTICE_COMMAND_TIMEOUT_MS = 10_000;
// `MW_WATCH_NOTICE_TIMEOUT_MS` is the test seam for that wait, so a suite does
// not sit out ten seconds to see a command that never ends.
const noticeSeam = Number(process.env.MW_WATCH_NOTICE_TIMEOUT_MS);
const noticeTimeoutMs = noticeSeam > 0 ? noticeSeam : NOTICE_COMMAND_TIMEOUT_MS;
let quietPolls = 0;
let quietNoticed = false;
let pollSpoke = false;
let inPoll = false;
const quietMinutes = () =>
  String(Number(((quietPolls * options["--interval-seconds"]) / SECONDS_PER_MINUTE).toFixed(2)));
// Every line this watch prints goes through `speak`, so the poll's silence is
// read at that one place rather than at each of its call sites, and
// `console.log` stays the runtime's own: a line an imported module logs is not
// the watch speaking. The liveness line and the notice's own line are written
// past `speak`, with `console.log`: they are what a quiet poll may print.
function speak(line) {
  if (inPoll && !pollSpoke) {
    pollSpoke = true;
    if (quietNoticed) console.log(`watch-pr: #${pr} quiet ended after ${quietMinutes()} minutes`);
  }
  console.log(line);
}

// Start the configured command with the notice as its last argument and say how
// it went. No shell reads the list, so a check name carrying a quote or `$(`
// arrives as text.
function runNoticeCommand(message) {
  if (layerOnly) return "notice left to the stack's representative watch";
  if (quietNotice.command === null) return "no notice command configured";
  const [program, ...rest] = quietNotice.command;
  const result = spawnSync(program, [...rest, message], {
    stdio: "ignore",
    timeout: noticeTimeoutMs,
    killSignal: "SIGKILL",
  });
  if (result.error?.code === "ETIMEDOUT") {
    return `notice command failed (no exit within ${noticeTimeoutMs / SECOND_MS}s)`;
  }
  if (result.error) return `notice command failed (${result.error.code ?? result.error.message})`;
  if (result.status !== 0) {
    return `notice command failed (${result.status === null ? `signal ${result.signal}` : `exit ${result.status}`})`;
  }
  return "notified";
}

// Close one poll's account: a poll that spoke starts the count over, and the
// quiet poll that reaches the threshold is announced once.
function endPoll(snapshot) {
  inPoll = false;
  if (pollSpoke) {
    quietPolls = 0;
    quietNoticed = false;
    return;
  }
  quietPolls += 1;
  if (quietNoticed || quietPolls < quietThresholdPolls) return;
  quietNoticed = true;
  const names = (values) => `[${values.join(",")}]`.replace(/[\r\n]+/g, " ");
  const state =
    `state=${snapshot.state} mergeStateStatus=${snapshot.mergeStateStatus} ` +
    `${APPROVED_LABEL}=${snapshot.labels.includes(APPROVED_LABEL) ? "present" : "absent"} ` +
    `failing-checks=${names(snapshot.failingChecks)} pending-checks=${names(snapshot.pendingChecks)}`;
  const quiet = `quiet for ${quietMinutes()} minutes`;
  const outcome = runNoticeCommand(`${repo} #${pr} ${quiet}: ${state}`);
  console.log(`watch-pr: #${pr} ${quiet} (${quietPolls} polls) — ${state}; ${outcome}`);
}

// How long a reported termination waits for stdout to drain before giving up on
// it. Bounded because the alternative is a process with no exit at all.
const FLUSH_GRACE_MS = 10_000;

// `process.exit` discards whatever stdout has not yet handed to the OS, and a
// write to a pipe completes synchronously only while the pipe buffer has room
// (64 KiB here) — past that, this line is the one dropped. Setting the code and
// leaving the loop keeps the pending writes as live handles, so node exits once
// they are written, in order. From here the exit code IS the report, so neither way a
// reader can stop taking delivery may cost it: a closed read end raises EPIPE,
// whose default handling replaces the code with a crash, and a read end held
// open without draining would never let the process exit at all.
function terminal(reason, code) {
  speak(`watch-pr: #${pr} terminal ${reason}`);
  process.exitCode = code;
  process.stdout.on("error", () => process.stdout.destroy());
  setTimeout(() => process.exit(code), FLUSH_GRACE_MS).unref();
}

const isQuota = (failure) => ["primary", "secondary", "quota"].includes(failure?.kind);
function propagateQuota(error) {
  if (error instanceof PagedReadError) error = error.cause;
  if (error instanceof GitHubReadError && isQuota(error.failure)) throw error;
}
function stopForQuota(failure) {
  if (!isQuota(failure)) return false;
  const { kind, host, status, observedAt, remaining, resetAt, retryAt, retryAfter } = failure;
  terminal(
    `error quota ${JSON.stringify({ kind, host, status, observedAt, remaining, resetAt, retryAt, retryAfter })}`,
    4,
  );
  return true;
}

// A review admission GitHub transiently failed to answer (`transient`,
// github-read.ts: a 5xx or no response) is this poll's read failure, not a
// blocked review: the same count and the same exit 4 as a failed snapshot, and
// the poll goes on with approval unknown, so a red check still raises its
// event and nothing reads as ready. Unknown is neither a yes nor a no: such a
// poll leaves every latch and streak that reads approval where it was (the
// review hold identities, the stall, the stack hold, the opt-out hold, the
// acknowledged-readiness latch), so a standing state already reported or
// acknowledged is not reported again because one read failed in between. A
// poll counts once however many of its admissions failed. Returns true when
// the watch has ended.
function readFailed(reason, counted) {
  if (!counted) consecutiveErrorCount += 1;
  speak(`watch-pr: #${pr} error: ${reason}`);
  if (consecutiveErrorCount < maxConsecutiveErrors) return false;
  terminal(`error (${consecutiveErrorCount} consecutive poll failures: ${reason})`, 4);
  return true;
}

// Every REST read this watch makes through gh is asked conditionally: the answers live in
// this process's memory, each next identical question carries the validator of
// the last answer, and GitHub's "not modified" returns that answer without
// drawing on the primary quota (ADR-0087). Each poll asks every question it
// asked before; the review admission, asked only at the places the header
// names, reads its pull request, compare and run list again within
// one admission and asks the same way. GraphQL
// reads are POSTs and stay unconditional, as does the receipt archive download.
const remembered = readMemory();
function readRest(path) {
  const body = githubRead(path, undefined, undefined, undefined, undefined, remembered);
  try {
    return JSON.parse(body.toString());
  } catch {
    throw unreadable(readTarget(path), "body is not JSON");
  }
}
const conditionalTransport = (number) => transport(repo, number, undefined, remembered);

// Complete the same total_count envelope as the gate before projecting lineage.
// Failed reads retain the existing null fallback.
function readWorkflowRuns(sha) {
  let out;
  try {
    out = JSON.stringify(
      readPagedEnvelope(readRest, `repos/${repo}/actions/runs?head_sha=${sha}&`, "workflow_runs"),
    );
  } catch (error) {
    propagateQuota(error);
    return null;
  }
  const runs = [];
  for (const line of out.split("\n")) {
    if (line.trim() === "") continue;
    let page;
    try {
      page = JSON.parse(line);
    } catch {
      return null;
    }
    if (!Array.isArray(page)) return null;
    for (const wfRun of page) {
      // A non-numeric id is no lineage key at all, and a set carrying one is a
      // shape this file does not understand — degrade rather than guess.
      if (typeof wfRun?.id !== "number" || typeof wfRun?.workflow_id !== "number") return null;
      runs.push({
        workflow: wfRun.workflow_id,
        run: wfRun.id,
        conclusion: wfRun.conclusion ?? null,
        // GitHub numbers runs in creation order, which is what places a failed
        // fossil before or after its successor (`created_at` is not read: the
        // rollup path has no such field, and the three judges share one key).
        order: wfRun.id,
        // The bit the rollup cannot carry for a run that left no rows: GitHub
        // has CREATED this run and it has not finished. `queued` is the whole
        // window this read exists to close.
        pending: wfRun.status !== "completed",
        // What the missing-required report names a re-run candidate by (see
        // the header); the lineage reads neither.
        attempt: Number.isSafeInteger(wfRun.run_attempt) ? wfRun.run_attempt : null,
        label: workflowLabel(wfRun),
      });
    }
  }
  return runs;
}

// The run set is read at most ONCE per poll, whoever asks: the fossil lineage
// below and the missing-required detection (see the header) both go through
// this, so a poll carrying an unforgiven fossil AND a missing required context
// costs one read, not two. Keyed by the poll and the head; `null` is a failed
// read, shared like any other answer.
let runSetPoll = 0;
let runSetSha = null;
let runSetRuns = null;
function readRunSetThisPoll(sha) {
  if (runSetPoll === pollCount && runSetSha === sha) return runSetRuns;
  runSetPoll = pollCount;
  runSetSha = sha;
  runSetRuns = sha === null ? null : readWorkflowRuns(sha);
  return runSetRuns;
}

// The metering described in the header, as one memo: which head it belongs to,
// which fossil runs (cancelled or failed) it was ASKED about, what it holds
// (null = degraded), and whether it is valid at all. The loop clears
// `lineageRead` after any poll that left a fossil lineage unforgiven, which is what makes an open verdict
// re-read while a forgiven head never reads again.
let lineageSha = null;
let lineageRuns = null;
let lineageRead = false;
let lineageWarned = false;
let lineageSeen = new Set();

function invalidateMemoOnUnseenHandles(handles) {
  if (handles.some((handle) => !lineageSeen.has(handle))) lineageRead = false;
  for (const handle of handles) lineageSeen.add(handle);
}

function warnLookupFailedOnce(sha) {
  if (lineageRuns === null && !lineageWarned) {
    lineageWarned = true;
    speak(
      `watch-pr: warn: workflow-run lookup failed for ${sha ?? "(no head SHA)"} — reading ` +
        `fossil lineage off the rollup instead (ADR-0007's weaker key: workflow display ` +
        `name + the detailsUrl run id), which sees no run that left no rows`,
    );
  }
}

function workflowRunsFor(sha, handles) {
  // A new head is a different set of runs entirely, and everything the memo
  // knows — including that it already warned — is about the old one.
  if (lineageSha !== sha) {
    lineageSha = sha;
    lineageSeen = new Set();
    lineageWarned = false;
    lineageRead = false;
  }
  // A head that has SETTLED can still grow a new fossil: a re-run cancelled by
  // a later re-run leaves a cancelled row whose run did not exist when the memo
  // was taken, and answering it out of that memo would report an unresolvable
  // lineage for a run GitHub can name. So the memo is about the head AND the
  // fossil runs it was asked about — an unseen handle invalidates it exactly
  // once, which is why this cannot loop.
  invalidateMemoOnUnseenHandles(handles);
  if (lineageRead) return lineageRuns;
  lineageRead = true;
  lineageRuns = readRunSetThisPoll(sha);
  // Once per head, not once per read: a degradation that reprints every thirty
  // seconds for a day buries the log it exists to inform. A new head says it
  // again, because that is a new observation.
  warnLookupFailedOnce(sha);
  return lineageRuns;
}

// The faithful lineage: the gate's own numeric keys. The rollup's `detailsUrl`
// run id is a HANDLE, not a key — it is looked up in the run set, and the set is
// what supplies `workflow_id`. A fossil whose run the set does not carry
// therefore has no lineage at all, and the shared rule reports it as
// `unresolvable-lineage` (fail-closed) rather than falling back to its name.
function runSetLineage(fossilRows, workflowRuns) {
  const byId = new Map(workflowRuns.map((wfRun) => [wfRun.run, wfRun]));
  return {
    cancelled: fossilRows.map((row) => {
      const origin = row.run === null ? undefined : byId.get(Number(row.run));
      return {
        row,
        workflow: origin?.workflow ?? null,
        run: origin?.run ?? null,
        conclusion: row.failed ? "failure" : "cancelled",
        order: origin?.order ?? null,
      };
    }),
    runList: workflowRuns,
  };
}

// The reasons that leave a fossil's lineage RESOLVED with its forgiving run not
// yet seen — the only state a deferral can wait out. `unresolvable-lineage` and
// `unresolvable-order` have nothing to wait for.
const DEFERRABLE_REASONS = new Set(["no-green-sibling", "no-later-success"]);

function deferFossilsAwaitingSuccessor(decisions, runList, deferred, deferredChecks) {
  for (const decision of decisions) {
    if (decision.superseded || !DEFERRABLE_REASONS.has(decision.reason)) continue;
    // The successor key is the rule's own (`isSuccessorRun`), so a failed
    // fossil waits only on a LATER run and a cancelled one on any sibling —
    // the same runs that could forgive it once they conclude.
    const successor = runList.find(
      (candidate) => candidate.pending && isSuccessorRun(candidate, decision),
    );
    if (successor === undefined) continue;
    deferred.add(decision.row);
    // Keyed by lineage for the supersession's reason: two fossils sharing a
    // check name but left by different runs each keep their own line.
    const ended = decision.conclusion === "failure" ? "FAILED" : "CANCELLED";
    deferredChecks.set(JSON.stringify([decision.row.name, decision.workflow, decision.run]), {
      line:
        `awaiting successor run: ${decision.row.name} — workflow=${decision.workflow} ` +
        `run=${decision.run} was ${ended} and run=${successor.run} has not concluded; ` +
        `deferring the verdict rather than reporting a failure`,
      name: decision.row.name,
      workflow: decision.workflow,
      run: decision.run,
      ended,
      successor: successor.run,
    });
  }
}

function parsePayloadRows(raw) {
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new Error("unparsable payload (not JSON)");
  }
  if (typeof payload?.state !== "string" || !Array.isArray(payload.labels)) {
    throw new Error("malformed payload (missing state/labels)");
  }
  const rollup = payload.statusCheckRollup ?? [];
  if (!Array.isArray(rollup)) throw new Error("malformed payload (statusCheckRollup)");
  // One row mapping for this pull request and for every sibling layer
  // (`./layer-checks.mjs`): the deploy-preview exclusion, the green allowlist,
  // the CANCELLED tag, the supersession translation and the check-run tag the
  // shared floor needs all live there now, unchanged.
  const rows = rollup.map(rollupRow);
  return { payload, rows };
}

// Reduce the complete projected GraphQL payload to the actionable snapshot. Throws on any
// malformed shape — the caller treats that as a poll error, never as a diff.
function snapshotOf(raw) {
  const { payload, rows } = parsePayloadRows(raw);
  // The head's run set uses the gate's numeric keys and includes successors
  // whose jobs have yet to start. Fall back to the rollup if unavailable.
  // Skip the run-set read when no rows are cancelled or failed.
  const fossilRows = rows.filter((row) => row.cancelled || row.failed);
  const held = payload.labels.some((label) => OPT_OUT_LABEL.test(String(label?.name)));
  const headRefOid = typeof payload.headRefOid === "string" ? payload.headRefOid : null;
  const workflowRuns =
    fossilRows.length === 0
      ? null
      : workflowRunsFor(
          headRefOid,
          fossilRows.map((row) => row.run),
        );
  const { cancelled, runList } =
    workflowRuns === null
      ? rollupLineage(rows, fossilRows)
      : runSetLineage(fossilRows, workflowRuns);
  const { superseded, decisions } = supersedeCancelled(cancelled, runList);
  // The third classification (see the header): lineage RESOLVED, no forgiving
  // run YET, and a successor run still running. The successor search uses the
  // SAME key forgiveness does — the rule's own `isSuccessorRun` — so the two can
  // never disagree about which runs are this fossil's successors; only the
  // question asked of them differs (`green` there, `pending` here). Reading the
  // shared rule's own reason code is what keeps that key single: an
  // `unresolvable-lineage` row has no siblings to wait for, and it is the rule,
  // not this file, that decides a row is in that state.
  //
  // `decision.superseded` is tested beside the reason and is redundant TODAY —
  // the rule nulls the reason of a forgiven row — which is why it is written
  // out rather than dropped: branch order (forgiveness outranks deferral) is
  // this file's rule, and leaning on how the other file happens to encode a
  // forgiven decision would make that order an accident of the encoding.
  const deferred = new Set();
  const deferredChecks = new Map();
  deferFossilsAwaitingSuccessor(decisions, runList, deferred, deferredChecks);
  const failingChecks = new Set();
  const failedChecks = new Map(); // name -> details URL of a failed (COMPLETED, non-green) row
  // Rows this head is still waiting on — the settle question (see the header).
  // A row not completed, or a cancelled fossil whose verdict is deferred: its
  // successor's conclusion is a verdict this head still owes, and reporting the
  // other failures before it concludes would wake the loop twice for one head when
  // the successor ends red.
  const pendingChecks = new Set();
  const checkNames = new Set();
  for (const row of rows) {
    if (row.preview) continue; // excluded from the decision, both buckets (ADR-0007)
    // The approval status restates the label this file reads off the pull
    // request, and is the label's business below. A merge-hold row is set aside
    // only while a hold label is on the pull request, where its red is the hold
    // and never `check FAILED`; without one it is judged like any row, as the
    // gate judges it, so a running or red hold row still holds the head.
    if (row.signal && (!row.checkRun || held)) continue;
    checkNames.add(row.name);
    if (superseded.has(row)) continue; // a forgiving run already carried this workflow
    if (!row.completed || deferred.has(row)) pendingChecks.add(row.name);
    if (!row.green) failingChecks.add(row.name); // per-row: any red row keeps the name failing
    // A deferred fossil drops out of `failedChecks` ONLY — hence its place
    // below the line above rather than beside the supersession's `continue`.
    // `failingChecks` is what mergeability reads, and holding a verdict open is
    // no reason to tell those readers the head got better.
    if (deferred.has(row)) continue;
    if (row.completed && !row.green && !failedChecks.has(row.name)) {
      failedChecks.set(row.name, row.url);
    }
  }
  // Excluding a row is a judgment input like any other, so it is named in the
  // log rather than merely absent — silence is never success (see the header).
  // Keyed by context AND state so a preview that changes state says so once
  // more, while a standing one does not reprint every poll.
  const excludedPreviews = new Map(
    rows
      .filter((row) => row.preview)
      .map((row) => [
        `${row.name}${row.state}`,
        `excluded deploy-preview status: ${row.name} — state=${row.state} ` +
          `(ephemeral environment, not a merge-decision input — ADR-0007)`,
      ]),
  );
  // Keyed by lineage, not name: two fossils sharing a check name but coming
  // from different runs each keep their own line.
  const supersededChecks = new Map(
    decisions
      .filter((decision) => decision.superseded)
      .map((decision) => [
        JSON.stringify([decision.row.name, decision.workflow, decision.run]),
        decision.conclusion === "failure"
          ? `superseded failed check-run: ${decision.row.name} — workflow=${decision.workflow} run=${decision.run} forgiven by later ${decision.by.conclusion} run=${decision.by.run}`
          : `superseded cancelled check-run: ${decision.row.name} — workflow=${decision.workflow} run=${decision.run} forgiven by ${decision.by.conclusion} run=${decision.by.run}`,
      ]),
  );
  return {
    supersededChecks,
    deferredChecks,
    // Whether any fossil on this head is still unforgiven — the loop
    // reads it to decide whether the run set has to be read again next poll.
    // Forgiveness never reverses, so a settled head never re-reads.
    unforgivenLineage: decisions.some((decision) => !decision.superseded),
    excludedPreviews,
    // The one thing that explains an UNSTABLE GitHub cannot: a preview the gate
    // ignores and GitHub's own roll-up does not (see the stall detector).
    previewNotGreen: rows.some((row) => row.preview && !row.green),
    // The approval status written red on this head: the review cleared it or
    // the base changed, and the gate refuses a red status whatever the label.
    approvalStatusRed: rows.some((row) => row.signal && !row.checkRun && !row.green),
    // The approval status as written on this head, state, run and node id:
    // part of the key a refusal is kept under (see the header). The id is the
    // one write of the status: a second attempt of the same run writes the
    // same state and URL again.
    approvalStatus: rows.flatMap((row, index) =>
      row.signal && !row.checkRun
        ? [[row.state, row.url, payload.statusCheckRollup?.[index]?.id ?? null]]
        : [],
    ),
    // A merge-hold row not green, which a hold label explains (see the self-hold).
    holdRowNotGreen: rows.some((row) => row.signal && row.checkRun && !row.green),
    // The gate's floor, read off the same rows (see the stall detector). Asked
    // of the whole set rather than of the failure buckets: a preview is a
    // StatusContext and so was never a judged row to begin with.
    noJudgedRows: hasNoJudgedRows(rows),
    state: payload.state,
    draft: Boolean(payload.isDraft),
    labels: payload.labels.map((label) => String(label?.name)).sort(),
    mergeStateStatus: payload.mergeStateStatus ?? "(unknown)",
    reviewDecision: payload.reviewDecision || "(none)",
    failingChecks: [...failingChecks].sort(),
    failedChecks,
    judgedChecks: checkNames,
    pendingChecks: [...pendingChecks].sort(),
    head: headRefOid,
    // The missing-required rule's two inputs (`required-missing.mjs`): the name
    // of EVERY row — previews and forgiven fossils included, since a row that
    // exists is not missing whatever this file thinks of it (`checkNames` skips
    // previews and so cannot answer) — and the runs that left a completed
    // non-green row, which are the runs `check FAILED` already explains.
    rowNames: rows.map((row) => row.name),
    redRuns: rows
      .filter((row) => row.completed && !row.green && row.run !== null)
      .map((row) => row.run),
    // Review check present and every same-named row green (per-row semantics).
    reviewCheckGreen: checkNames.has(REVIEW_CHECK) && !failingChecks.has(REVIEW_CHECK),
    merged: payload.state === "MERGED" || Boolean(payload.mergedAt),
  };
}

const list = (values) => `[${values.join(",")}]`;

// One poll's change lines. `actionable` is true when any actionable field
// changed; the failing-check and pending-check set diffs are informational
// only (see header).
// `mergeStateStatus` is NOT judged here — it is judged against the last
// settled value by `mergeStateEvent`, which needs state across polls.
function diffLines(prev, next) {
  const lines = [];
  let actionable = false;
  const changed = (field, oldValue, newValue, isActionable) => {
    lines.push(`watch-pr: #${pr} ${field} ${oldValue} -> ${newValue}`);
    actionable ||= isActionable;
  };
  if (prev.state !== next.state) changed("state", prev.state, next.state, true);
  if (prev.draft !== next.draft) changed("draft", prev.draft, next.draft, true);
  if (list(prev.labels) !== list(next.labels))
    changed("labels", list(prev.labels), list(next.labels), true);
  if (prev.reviewDecision !== next.reviewDecision)
    changed("reviewDecision", prev.reviewDecision, next.reviewDecision, true);
  if (list(prev.failingChecks) !== list(next.failingChecks))
    changed("failing-checks", list(prev.failingChecks), list(next.failingChecks), false);
  // A pending row completing red leaves the failing set unchanged (same name,
  // still not green), so this is the only change line that flip prints.
  if (list(prev.pendingChecks) !== list(next.pendingChecks))
    changed("pending-checks", list(prev.pendingChecks), list(next.pendingChecks), false);
  return { lines, actionable };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const startedAt = Date.now();
let previous = null;
let consecutiveErrorCount = 0;
let pollCount = 0;
let approvalWithheldEmitted = false;
// The head that the `review` check's `approval withheld` was printed for, so
// that the red status's answer does not report the same review again.
let approvalWithheldHead = null;
// The red approval status (see the header): the consecutive polls that read it
// with no refusal kept, the pending review last named (one line per review
// run), and the admitted answer that waits for the next poll's status.
let redStatusStreak = 0;
let redStatusPendingSaid = null;
let redStatusAdmitted = null;
let stackInfo = null; // {number, size, position} once the baseline poll resolves membership
// The required contexts of the branch this pull request merges into, read ONCE on
// the baseline (`repos/{repo}/rules/branches/{base}`). Two readers: the
// sibling-layer hold names a cancelled REQUIRED row the gate forgives but
// GitHub's stack merge refuses (`layer-checks.mjs`), and the missing-required
// event names a required context with no row on this head
// (`required-missing.mjs`). `null` — unreadable — names neither: the watcher
// reports and merges nothing, so the fail-open direction costs the old silence
// and never a wrong merge.
let requiredContexts = null;
// …and the branch that set was read for, printed with the set on the baseline.
let requiredBase = null;
// The missing-required event's state (see the header): the consecutive counted
// polls, the head-and-set the count belongs to, whether that identity has been
// reported, and the head a failed run-set read was last warned about.
let missingStreak = 0;
let missingIdentity = null;
let missingReported = false;
let missingWarnedHead = null;
// The names of that identity already reported, and the pending review last
// named while `claude-approved` had no row (one line per review run).
let missingSaid = new Set();
let missingReviewSaid = null;
// Same shape as stallAckBudget, same reason: the report needs STALL_POLLS polls
// to build, so the baseline-only rule cannot apply — the first one of an acked
// watch is the acknowledged one, any later one exits. A report that carries the
// answer of a review in `reviewsSeenRunning` exits and spends nothing.
let missingAckBudget = ackStanding ? 1 : 0;
let stackedDraftEmitted = false;
let reviewHoldIdentity = null;
let siblingReviewIdentity = null;
// The last admission that refused (see the header): the key it was read under
// and its answer, for the watched pull request and for its siblings. While the
// key stands the receipt is not read again: the refusal is the approval this
// watch reads. A `pending` answer is never kept — its review run ends.
let ownRefusal = null;
let siblingRefusal = null;
// The last commits read the merge automation refuses for (see the header): the
// head it read and the reason. While that head stands, no line asks for a
// merge and the commits are not read again.
let commitsRefusal = null;
// Same shape as stallAckBudget, same reason: the admission is read only at the
// places the header names, several polls into the watch, so the
// baseline-only rule cannot apply — the first refusal an acked watch reports is
// the acknowledged one, any later one exits, and a settled change this watch
// saw to the merge automation's turn spends it. A refusal about a review in
// `reviewsSeenRunning` exits and spends nothing.
let refusalAckBudget = ackStanding ? 1 : 0;
// Each pull request and head whose review an admission answered `pending` for
// in this watch, at any of the four places that ask. A refusal about one of
// them is no standing state: the review ended while this watch ran. Kept in
// memory only, by number and head, so one layer's review never speaks for
// another's and a new head starts unknown.
const reviewsSeenRunning = new Set();
const reviewKey = (number, head) => `${number}@${head ?? ""}`;
const sawReviewRunning = (number, head) => reviewsSeenRunning.has(reviewKey(number, head));
const noteReviewRunning = (number, head) => reviewsSeenRunning.add(reviewKey(number, head));
// What a refusal is kept under: the heads it read, the watched pull request's
// labels, and the approval status on its head, so a review that clears and
// writes again changes the key even where the label poll missed the gap.
const approvalKey = (snapshot, heads) =>
  JSON.stringify([heads, snapshot.labels, snapshot.approvalStatus]);
const layerHeads = (rows) => rows.map((row) => [row.number, row.head?.sha ?? null]);
let stallStreak = 0;
let stallEmitted = false;
// Consecutive polls each deferred fossil has been held, keyed by the same
// lineage its line is keyed by (see the header). Per fossil rather than one
// counter: two fossils held for ten polls each is not one held for twenty.
const deferStreaks = new Map();
// The failed names of the current head that entered the bucket while the head
// still had pending rows, unreported until it settles (see the header): name ->
// details URL. `settleHead` is the head they belong to, and `settleStreak` the
// consecutive polls they have been held against pending rows — the bound's
// counter, and a claim about ONE unbroken hold, like the deferral's.
const heldChecks = new Map();
// The names that left `heldChecks` because their check runs again, so that the
// watch can say how that run ended.
const rerunChecks = new Set();
let settleHead = null;
let settleStreak = 0;
// The abstention keeps its own streak and latch rather than borrowing the
// stall's: the two are mutually exclusive per poll, so one counter could not
// tell "ready but nothing judged for 3 polls" from "ready for 3 polls".
let abstainStreak = 0;
let abstainEmitted = false;
// And the sibling-layer hold keeps its own pair for the same reason: it is
// mutually exclusive with both of the others per poll, and a shared counter
// could not tell "held by a sibling for 3 polls" from "ready for 3 polls".
let stackHoldStreak = 0;
let stackHoldEmitted = false;
// …and the sibling hold's IDENTITY, so a hold that changes reason is a new
// observation rather than the same one still standing. Without it the latch
// below would print the first reason and swallow every later one: a layer that
// stopped lacking approval and started failing CI would go on being reported as
// unapproved for the rest of the watch, which is the silent kind of wrong
// ADR-0087 bans. Reset restarts the STALL_POLLS cadence, so a flapping reason
// cannot print faster than a standing one.
let stackHoldIdentity = null;
// And the watched pull request's OWN opt-out label keeps a fourth pair, for the
// same reason and one step further out: this one is mutually exclusive with all
// three above by CONSTRUCTION rather than by branch order, because the label
// that starts its streak is the same label that makes `automergeReady` false —
// so the three counters above are being RESET on exactly the polls this one
// counts, and no counter of theirs could ever hold its number.
let selfHoldStreak = 0;
let selfHoldEmitted = false;
// --ack-standing covers a stall that already existed when the watch started:
// the streak needs several polls to rebuild, so the baseline-only rule cannot
// apply — the first emission is the acknowledged one, any later re-stall exits.
// A pull request seen TURNING ready during the watch spends the budget there.
let stallAckBudget = ackStanding ? 1 : 0;
// The acknowledged set (see the header): the names the --ack-standing baseline
// printed as `check FAILED:`, on the head it read them from. Empty without the
// flag, so the readiness event below can never fire on a watch started without it.
let ackedChecks = new Set();
// …and the readiness event's latch: once per EPISODE, reset while the predicate
// is false (a name leaving or entering the failing set, a label, a draft).
let readyButForAckedEmitted = false;
let lastSettled = null; // newest mergeStateStatus that was not a computing placeholder
let unknownStreak = 0;
let unknownLimitEmitted = false;
// Same shape as stallAckBudget, same reason: without it a wedged UNKNOWN exits
// at the limit, is started again acked, rebuilds the streak from its own baseline
// and exits again — a busy loop every UNKNOWN_POLLS polls. One per WATCH, not
// per window: what is acknowledged is this watch's standing state, so a second
// window later in the same watch is a new report and exits.
let unknownAckBudget = ackStanding ? 1 : 0;

// Explicit raw pages become the same complete page stream the stack rule reads.
function readArrayPages(base, maxPages, perPage) {
  const pages = [];
  for (let page = 1; page <= maxPages; page++) {
    const rows = readRest(`${base}&page=${page}`);
    if (!Array.isArray(rows)) throw new Error("malformed list");
    pages.push(JSON.stringify(rows));
    if (rows.length < perPage) return pages.join("\n");
  }
  throw new Error("list page bound exhausted");
}

// This pull request's stack membership, off its row in the open list filtered
// to its head branch: the single pull request read (`rest`) does not reliably
// carry `stack` (ADR-0150), so it only supplies the head label. Returns the
// shared rule's answer; quota and every other read failure throw to the caller,
// whose posture differs (the representative degrades, a follower ends).
function readMembership(rest) {
  const path = headOpenPullsPath(rest?.head?.label);
  if (path === null) return { state: "unreadable", reason: "no head label" };
  return stackMembership(JSON.parse(JSON.stringify(readRest(`repos/${repo}/${path}`))), pr);
}

function readStackLayers() {
  try {
    return readArrayPages(
      `repos/${repo}/pulls?state=open&per_page=${OPEN_PULLS_PER_PAGE}`,
      MAX_PAGES,
      OPEN_PULLS_PER_PAGE,
    );
  } catch (error) {
    propagateQuota(error);
    return null;
  }
}

// The stack layers' check rollups, as ONE `gh api graphql`, or null when the
// read failed or the layer set is not one this rule will vouch for — both of
// which the shared rule reads as held (`./layer-checks.mjs`).
//
// One call for the whole stack rather than one per layer, and the choice is
// about COST and AGREEMENT rather than permission — all three instruments run
// under the operator's own credentials (measured). Spawning `automerge-gate.mjs`
// per layer agrees by definition but costs eleven node processes and 22 REST
// calls per probe (~13.5s on twelve layers); reading the Checks API per layer
// costs 22–33 REST calls AND rewrites the gate's reduction here, which would
// classify one thing two ways. The batched rollup costs ONE
// call at `rateLimit.cost = 1` (measured: 1.76s, 92 KB on twelve layers) and
// reads the rows through the gate's own modules. It adds no new
// budget surface either: this pull request's own snapshot is already a `POST /graphql`
// (measured with GH_DEBUG=api). The numbers are checked before they are spliced
// into the query — a set this rule will not vouch for is one to hold on rather
// than to ask about.
function readLayerRollups(numbers) {
  const isUnvouchedLayerSet =
    numbers.length === 0 ||
    numbers.length > MAX_LAYERS ||
    !numbers.every((number) => Number.isInteger(number) && number > 0);
  if (isUnvouchedLayerSet) return null;
  const [owner, name] = String(repo).split("/");
  const layers = numbers
    .map(
      (number, index) =>
        `l${index}: pullRequest(number: ${number}) { number commits(last: 1) { nodes { ` +
        `commit { statusCheckRollup { contexts(first: ${LAYER_ROLLUP_PER_LAYER}) { ` +
        `totalCount nodes { ... on CheckRun { name status conclusion detailsUrl ` +
        `checkSuite { workflowRun { workflow { name } } } } ` +
        `... on StatusContext { context state targetUrl } } ` +
        `} } } } } }`,
    )
    .join(" ");
  // One line, deliberately: the query rides in an argv element a reader of the
  // process list has to be able to take in, and the whole read is one call.
  const query = `query WatchSiblings { repository(owner: "${owner}", name: "${name}") { ${layers} } }`;
  try {
    const data = readJson("graphql", { query }).data.repository;
    return JSON.stringify(
      Object.values(data).map((value) => {
        const contexts = value.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts;
        return {
          pr: value.number,
          total: contexts?.totalCount ?? 0,
          rows: (contexts?.nodes ?? []).map(projectCheck),
        };
      }),
    );
  } catch (error) {
    propagateQuota(error);
    return null;
  }
}

// The gate's own question about the SIBLING layers, asked off the layer list the
// cheap rule has already read and vouched for. Reached only where that rule
// found nothing, so the read never happens on a poll something cheaper already
// decided.
//
// `acknowledged` is the readiness branch's set (see the header) and the stall
// branch's empty set: the stall branch's question is the gate's own, and the gate
// forgives nothing by name.
function layerChecksHold(pages, stack, acknowledged) {
  const layers = selectStackLayers(parseOpenPullsPage(pages), stack.number);
  // A stack whose only open layer is this one has no sibling to ask about and the
  // walk would answer null anyway, so the read is not made. Stacks reach that
  // shape on the way out as lower layers merge, and a watcher started on the last
  // one would otherwise spend a call per poll for an answer that cannot change.
  // The watched pull request is dropped from the QUERY as well as from the walk,
  // and that is not only thrift. The shape check refuses the WHOLE payload when
  // any entry's rollup came back short (`layer-checks.mjs`), so asking about a
  // layer the rule has already promised to skip would let THIS pull request's own
  // head hold the entire stack — under a rule whose whole subject is the
  // siblings.
  const siblings = layers.filter((row) => String(row?.number) !== String(pr));
  if (siblings.length === 0) return null;
  return stackChecksHoldReason({
    layers,
    payload: readLayerRollups(siblings.map((row) => row?.number)),
    watchedPr: pr,
    acknowledged,
    requiredContexts,
  });
}

// The baseline's one read of the base branch's required contexts (see the
// header). Throws only on quota, like every read the baseline makes; any other
// failure — and a lookup that carried no branch to read — leaves the set `null`
// and says so once, because a detection that is off must not look like one
// that found nothing.
function readRequiredContexts(baseRef) {
  requiredBase = typeof baseRef === "string" && baseRef !== "" ? baseRef : null;
  if (requiredBase !== null) {
    try {
      requiredContexts = parseRequiredContexts(
        JSON.parse(
          JSON.stringify(
            readRest(`repos/${repo}/rules/branches/${encodeURIComponent(requiredBase)}`),
          ),
        ),
      );
    } catch (error) {
      propagateQuota(error);
      requiredContexts = null;
    }
  }
  if (requiredContexts === null) {
    speak(
      `watch-pr: warn: required contexts of ${requiredBase ?? "(no base ref)"} unreadable — ` +
        "neither a cancelled required row on a sibling layer nor a required check missing " +
        "from this head will be named",
    );
  }
}

// mergeStateStatus, judged against lastSettled rather than the previous poll
// (see the header). Runs on every poll including the baseline, and mutates the
// module-level window state — hence a statement, not part of `diffLines`.
function mergeStateEvent(previous, snapshot) {
  const lines = [];
  const mergeStateStatus = snapshot.mergeStateStatus;
  const say = (line) => lines.push(`watch-pr: #${pr} ${line}`);
  const from = previous?.mergeStateStatus;
  if (COMPUTING_MERGE_STATES.has(mergeStateStatus)) {
    unknownStreak += 1;
    if (previous !== null && !COMPUTING_MERGE_STATES.has(from)) {
      say(`mergeStateStatus ${lastSettled} -> ${mergeStateStatus} (computing — not an event)`);
    }
    // Fail-closed bound: a window this wide is no longer a recomputation —
    // suspect a wedged base or a token that lost its read on the repo.
    if (unknownStreak >= UNKNOWN_POLLS && !unknownLimitEmitted) {
      unknownLimitEmitted = true;
      say(
        `mergeStateStatus ${mergeStateStatus} for ${unknownStreak} consecutive polls — ` +
          `GitHub has not settled mergeability (last settled: ${lastSettled ?? "(none)"})`,
      );
      if (unknownAckBudget > 0) unknownAckBudget -= 1;
      else return { lines, actionable: true };
    }
    return { lines, actionable: false };
  }
  const settled = lastSettled;
  lastSettled = mergeStateStatus;
  unknownStreak = 0;
  unknownLimitEmitted = false;
  if (settled === null) {
    // No settled value yet (this watch's baseline was itself computing): the
    // first one seeds the comparison rather than being a change from nothing.
    if (previous !== null)
      say(`mergeStateStatus ${from} -> ${mergeStateStatus} (first settled value — no event)`);
    return { lines, actionable: false };
  }
  if (settled === mergeStateStatus) {
    if (previous !== null && COMPUTING_MERGE_STATES.has(from)) {
      say(`mergeStateStatus ${from} -> ${mergeStateStatus} (settled unchanged — no event)`);
    }
    return { lines, actionable: false };
  }
  // A settled change is handed back unjudged: whether it wakes the loop depends
  // on what the pull request reads as on this same poll (see the header), and
  // that is known only further down.
  return { lines, actionable: false, change: `mergeStateStatus ${settled} -> ${mergeStateStatus}` };
}

for (;;) {
  if (Date.now() - startedAt >= budgetMs || pollCount >= budgetPolls) {
    terminal("budget-expired", 5);
    break;
  }
  pollCount += 1;
  inPoll = true;
  pollSpoke = false;
  let snapshot;
  try {
    snapshot = snapshotOf(readSnapshot(repo, pr));
  } catch (error) {
    if (stopForQuota(error instanceof GitHubReadError ? error.failure : null)) break;
    consecutiveErrorCount += 1;
    const reason = (error?.message ?? "unknown error").split("\n")[0];
    speak(`watch-pr: error: ${reason}`);
    if (consecutiveErrorCount >= maxConsecutiveErrors) {
      terminal(`error (${consecutiveErrorCount} consecutive poll failures: ${reason})`, 4);
      break;
    }
    endPoll(null);
    await sleep(intervalMs);
    continue;
  }
  // The count is of polls on which a read failed, and a review admission that
  // GitHub transiently failed to answer is such a read (see `readFailed`
  // above): it goes back to zero at the END of a poll that read everything.
  let readFailedThisPoll = false;
  // A follower reports its own row only; membership loss returns control to
  // the parent, which joins the old handle before selecting a representative.
  // The membership row's `stack.base.ref` is kept for the baseline's
  // required-contexts read below: a follower has no other lookup to take it from.
  let followerBase = null;
  if (layerOnly && snapshot.state === "OPEN") {
    try {
      const rest = JSON.parse(JSON.stringify(readRest(`repos/${repo}/pulls/${pr}`)));
      const membership = readMembership(rest);
      if (membership.state !== "stacked") throw new Error("stack membership unavailable");
      const member = membership.stack;
      followerBase = { ref: member.base.ref };
      if (
        stackInfo &&
        (member.number !== stackInfo.number ||
          member.position !== stackInfo.position ||
          member.size !== stackInfo.size)
      ) {
        throw new Error("stack membership changed");
      }
      stackInfo = member;
    } catch (error) {
      if (stopForQuota(error instanceof GitHubReadError ? error.failure : null)) break;
      terminal("error (layer-only stack membership unavailable or changed; reconcile watches)", 4);
      break;
    }
  }
  // Standing states announced on the baseline poll exit like live events
  // unless this watch acknowledged them with --ack-standing (they still print).
  const standingExits = previous !== null || !ackStanding;
  // Runs on EVERY poll, the baseline included — the baseline is what seeds
  // lastSettled, and the automerge-ready test below reads it this same poll.
  const mergeState = mergeStateEvent(previous, snapshot);
  let eventPending = mergeState.actionable;
  // A refusal of the approval the watch reports is an event, but the first one an acked watch
  // reports is the acknowledged one (`refusalAckBudget`), unless this watch read
  // that review as running (`seenRunning`).
  const refusalEvent = (seenRunning) => {
    if (seenRunning) eventPending = true;
    else if (refusalAckBudget > 0) refusalAckBudget -= 1;
    else eventPending ||= standingExits;
  };
  let changes = mergeState.lines;
  if (previous === null) {
    // Stack membership (ADR-0150) is REST-only enrichment: a failed lookup
    // degrades to unstacked reporting, never to a dead watch.
    if (!layerOnly) {
      try {
        const rest = JSON.parse(JSON.stringify(readRest(`repos/${repo}/pulls/${pr}`)));
        // The open list holds no row for a pull request that is no longer
        // open, so a watch started on one does not ask it: such a watch ends
        // on this poll, and asking would only print a false failed lookup.
        const membership =
          snapshot.state === "OPEN" ? readMembership(rest) : { state: "unstacked" };
        if (membership.state === "unreadable") throw new Error(membership.reason);
        const stacked = membership.state === "stacked";
        if (stacked) stackInfo = membership.stack;
        // Same place, same posture as the lookup: one read per watch, and a
        // failure degrades the two things that read the set to silence rather
        // than the watch. The branch whose ruleset decides is the one the pull
        // request MERGES into: `stack.base.ref` for a stacked layer, never its own
        // `base.ref` — above the bottom layer that is the layer below, whose
        // rules are empty, and an empty set names no row at all (measured: a
        // layer's `base.ref` was a feature branch while its `stack.base.ref`
        // was `main`) — and `base.ref` for a pull request in no stack. No fallback
        // from one to the other: a stacked lookup without `stack.base` reads
        // nothing and says so, rather than reading the wrong branch in silence.
        readRequiredContexts(stacked ? stackInfo.base.ref : rest?.base?.ref);
      } catch (error) {
        if (stopForQuota(error instanceof GitHubReadError ? error.failure : null)) break;
        speak(
          `watch-pr: warn: stack lookup failed — treating #${pr} as unstacked, with no ` +
            "required contexts read (a required check missing from this head will not be named)",
        );
      }
    } else if (followerBase !== null) {
      // A follower's lookup already ran above (it is its membership check), so
      // only the rules read is left. A follower started on a pull request that is
      // no longer OPEN made no lookup and reads nothing: that watch ends on
      // this poll.
      try {
        readRequiredContexts(followerBase.ref);
      } catch (error) {
        if (stopForQuota(error instanceof GitHubReadError ? error.failure : null)) break;
        throw error;
      }
    }
    speak(
      `watch-pr: #${pr} baseline state=${snapshot.state} draft=${snapshot.draft} ` +
        `labels=${list(snapshot.labels)} mergeStateStatus=${snapshot.mergeStateStatus} ` +
        `reviewDecision=${snapshot.reviewDecision} failing-checks=${list(snapshot.failingChecks)} ` +
        // Beside the failing set, never folded into it: the failing set is the
        // mergeability reader's and keeps pending rows (see the header).
        `pending-checks=${list(snapshot.pendingChecks)} ` +
        // No `#` on the stack number: a stack id is not a pull request number and
        // GitHub renders `#2508` as a reference to whatever issue or PR holds
        // that number (measured: stack #2508 resolves to neither). The layer
        // lines below print `#` on real PR numbers only.
        `stack=${stackInfo ? `${stackInfo.number} ${stackInfo.position}/${stackInfo.size}` : "none"}`,
    );
    // The missing-required event's input, named like every other judgment input
    // (see the header). An empty set prints nothing: nothing is required, and
    // nothing will be detected.
    if (requiredContexts !== null && requiredContexts.size > 0) {
      speak(
        `watch-pr: #${pr} required contexts of ${requiredBase}: ${list([...requiredContexts].sort())}`,
      );
    }
  } else {
    const { lines, actionable } = diffLines(previous, snapshot);
    changes = [...lines, ...changes];
    eventPending ||= actionable;
  }
  for (const line of changes) speak(line);
  if (
    previous !== null &&
    changes.length === 0 &&
    mergeState.change === undefined &&
    pollCount % aliveEveryPolls === 0
  ) {
    console.log(`watch-pr: #${pr} watching (no change)`);
  }
  // A forgiven fossil is not an event — but the line says why a CANCELLED row
  // is missing from both failure buckets, so the classification stays
  // reconstructable from the log alone (docs/decisions/0007). Printed when the
  // lineage is first seen; a permanent fossil would otherwise print every poll.
  for (const [lineage, line] of snapshot.supersededChecks) {
    if (!previous?.supersededChecks.has(lineage)) speak(`watch-pr: #${pr} ${line}`);
  }
  // Same shape, same reason, for the rows the deploy-preview exclusion removed
  // from both failure buckets: the classification stays reconstructable from
  // the log alone, and no exclusion is ever an event.
  for (const [key, line] of snapshot.excludedPreviews) {
    if (!previous?.excludedPreviews.has(key)) speak(`watch-pr: #${pr} ${line}`);
  }
  // Same shape, same reason, for a fossil whose verdict is DEFERRED: the line
  // says why a CANCELLED row is missing from `check FAILED` while its successor
  // is still running, and a held verdict is never an event — what wakes the
  // loop is the successor concluding, as forgiveness or as a failure.
  for (const [lineage, held] of snapshot.deferredChecks) {
    if (!previous?.deferredChecks.has(lineage)) speak(`watch-pr: #${pr} ${held.line}`);
  }
  // …and the bound on that hold. A fossil whose deferral lifts drops its streak
  // entirely, so a wait interrupted by a conclusion and resumed by a re-run
  // starts over — MAX_DEFER_POLLS is a claim about ONE unbroken wait.
  for (const lineage of deferStreaks.keys()) {
    if (!snapshot.deferredChecks.has(lineage)) deferStreaks.delete(lineage);
  }
  for (const [lineage, held] of snapshot.deferredChecks) {
    const previousStreak = deferStreaks.get(lineage) ?? 0;
    const streak = previousStreak + 1;
    deferStreaks.set(lineage, streak);
    if (streak < MAX_DEFER_POLLS) continue;
    speak(
      `watch-pr: #${pr} deferred verdict outlasted ${streak} polls: ${held.name} — ` +
        `workflow=${held.workflow} run=${held.run} was ${held.ended} and run=${held.successor} ` +
        `has still not concluded; reporting the wait rather than holding it silently`,
    );
    eventPending = true;
  }
  // Check FAILED: pending -> failed keeps the failing-check set unchanged, so
  // no diff line fires — the event is a name ENTERING the failed bucket (a
  // re-run takes the name out of the bucket, so it can enter again), reported once
  // per HEAD when that head has settled (see the header). On the baseline poll
  // every standing failure is announced at once, pending rows or not: a restart
  // must not sit silently on an actionable state.
  const failedLine = (name, url) => speak(`watch-pr: #${pr} check FAILED: ${name} — ${url}`);
  const sha7 = snapshot.head === null ? "(no head SHA)" : snapshot.head.slice(0, 7);
  const headChanged = snapshot.head !== settleHead;
  if (headChanged) {
    // A new head is a new set of runs: whatever the old head held is that
    // head's business, and its failures re-enter the bucket on their own.
    settleHead = snapshot.head;
    heldChecks.clear();
    rerunChecks.clear();
    settleStreak = 0;
  }
  // "Entering" is judged against the SAME head's previous poll. Across a head
  // change the previous poll's bucket belongs to the old head, so a name red
  // there and red again on the new head's first observation is entering — a
  // fast lane that finishes inside one poll interval would otherwise never
  // report (measured by the judge's probe: exit 0 with no `check FAILED:`).
  const previousFailed = previous === null || headChanged ? new Map() : previous.failedChecks;
  // The acknowledged set is a claim about ONE head (see the header): a new head
  // drops it, and its failures enter the held/settle path like any other.
  if (headChanged) ackedChecks = new Set();
  if (previous === null) {
    for (const [name, url] of snapshot.failedChecks) {
      failedLine(name, url);
      eventPending ||= standingExits;
    }
    if (ackStanding) ackedChecks = new Set(snapshot.failedChecks.keys());
  } else {
    for (const [name, url] of snapshot.failedChecks) {
      if (previousFailed.has(name) || heldChecks.has(name)) continue;
      heldChecks.set(name, url);
      if (snapshot.pendingChecks.length > 0) {
        speak(
          `watch-pr: #${pr} check failing (held): ${name} — ${url} — pending: ${list(snapshot.pendingChecks)}`,
        );
      }
    }
  }
  // A held name that left the bucket before the settle: nothing to report, and
  // the line says why the name is gone (see the header).
  for (const name of new Set([...heldChecks.keys(), ...rerunChecks])) {
    if (snapshot.failedChecks.has(name)) {
      rerunChecks.delete(name);
      continue;
    }
    heldChecks.delete(name);
    if (snapshot.pendingChecks.includes(name)) {
      if (rerunChecks.has(name)) continue;
      rerunChecks.add(name);
      speak(`watch-pr: #${pr} check running again before settle: ${name}`);
      continue;
    }
    rerunChecks.delete(name);
    const now = snapshot.judgedChecks.has(name) ? "recovered" : "no longer judged";
    speak(`watch-pr: #${pr} check ${now} before settle: ${name}`);
  }
  const settled = snapshot.pendingChecks.length === 0;
  settleStreak = heldChecks.size > 0 && !settled ? settleStreak + 1 : 0;
  if (heldChecks.size > 0 && (settled || settleStreak >= MAX_SETTLE_POLLS)) {
    const names = [...heldChecks.keys()].sort();
    for (const name of names) failedLine(name, heldChecks.get(name));
    speak(
      settled
        ? `watch-pr: #${pr} checks settled on ${sha7}: ${names.length} failed ${list(names)}`
        : `watch-pr: #${pr} checks unsettled after ${settleStreak} polls on ${sha7}: reporting the ` +
            `partial set ${list(names)} while ${list(snapshot.pendingChecks)} has not concluded`,
    );
    heldChecks.clear();
    settleStreak = 0;
    eventPending = true;
  }
  // Approval as this poll reads it without the receipt (see the header): the
  // label, unless the last refusal still stands over the same key. The receipt
  // itself is read only where a line would vouch for the approval, below.
  const ownRefusalStands =
    ownRefusal !== null && ownRefusal.key === approvalKey(snapshot, [snapshot.head]);
  // A refusal is kept only while every poll reads it under its own key: once
  // the key moves, even back to where it was, the receipt is read again.
  if (!ownRefusalStands) ownRefusal = null;
  const reviewReady = snapshot.labels.includes(APPROVED_LABEL) && !ownRefusalStands;
  // Approval withheld: review check green + label absent is a steady
  // state no diff line reports — emit it once; a review re-run (check goes
  // non-green) lets the event fire again.
  if (!snapshot.reviewCheckGreen) {
    approvalWithheldEmitted = false;
  } else if (!snapshot.labels.includes(APPROVED_LABEL) && !approvalWithheldEmitted) {
    approvalWithheldEmitted = true;
    approvalWithheldHead = snapshot.head;
    speak(
      `watch-pr: #${pr} review completed WITHOUT ${APPROVED_LABEL} — approval withheld, read the review comment`,
    );
    eventPending ||= standingExits;
  }
  // A stacked layer in draft silently blocks the whole stack's merge — the
  // gh-stack CLI creates layers as drafts by default (ADR-0150).
  if (!snapshot.draft) {
    stackedDraftEmitted = false;
  } else if (stackInfo && !stackedDraftEmitted) {
    stackedDraftEmitted = true;
    speak(
      `watch-pr: #${pr} stacked layer is DRAFT — automation skips the whole stack; mark it ready (gh pr ready ${pr})`,
    );
    eventPending ||= standingExits;
  }
  // Automerge stalled: everything the merge automation needs, yet unmerged —
  // its event triggers can miss a status-only green transition (ADR-0007).
  // The workflow gets its patience (automergeStallPolls) to fire before the
  // stall is declared.
  // Mergeability comes from lastSettled (null reads as not-ready): a single
  // computing poll would otherwise reset the streak, and on a repository whose
  // `main` moves every few minutes the streak never reached its threshold at all.
  // The streak therefore SPANS a computing window, but the stall is only ever
  // DECLARED on a settled poll — telling an orchestrator to merge a PR whose
  // mergeability GitHub is still recomputing is the same miss this file exists
  // to remove, and the recompute can end on DIRTY.
  const settledNow = !COMPUTING_MERGE_STATES.has(snapshot.mergeStateStatus);
  // The deploy-preview exclusion has to reach mergeStateStatus too, because
  // GitHub's roll-up counts the previews the gate ignores: a red preview reads
  // UNSTABLE on a pull request the gate now merges (measured on #2490 —
  // MERGEABLE + UNSTABLE with 25/25 check-runs green and three previews red),
  // and a CLEAN-only test would keep this event silent for exactly that PR.
  // UNSTABLE is accepted only while a non-green preview EXPLAINS it and every
  // judged row is green below — so an UNSTABLE this file cannot account for
  // still refuses, the red non-required check run included, which is the one
  // the gate would refuse to merge. BLOCKED/DIRTY/BEHIND are untouched.
  const unstableOnlyByPreviews = lastSettled === "UNSTABLE" && snapshot.previewNotGreen;
  // Keep the matching spelling for the self-hold message. These are strings,
  // whereas optOutLabelOf expects a layer row. Both use OPT_OUT_LABEL.
  const optOutLabel = snapshot.labels.find((label) => OPT_OUT_LABEL.test(label)) ?? null;
  // A hold label turns its own `do-not-merge` row red, and GitHub's roll-up
  // reads that as UNSTABLE: that explains the UNSTABLE of a held pull request
  // and of no other, so `automergeReady` below is untouched by it.
  const unstableOnlyByHold =
    lastSettled === "UNSTABLE" && optOutLabel !== null && snapshot.holdRowNotGreen;
  let readyButForOptOut =
    snapshot.state === "OPEN" &&
    !snapshot.draft &&
    (lastSettled === "CLEAN" || unstableOnlyByPreviews || unstableOnlyByHold) &&
    snapshot.labels.includes(APPROVED_LABEL) &&
    !snapshot.approvalStatusRed &&
    reviewReady &&
    snapshot.failingChecks.length === 0;
  let automergeReady = readyButForOptOut && optOutLabel === null;
  // The settled mergeStateStatus change of this poll, judged here because its
  // answer is the stall's own predicate: a change that arrives at the state the
  // merge automation merges from is that automation's cue and leaves the loop
  // nothing to decide, so it is a line and no exit (see the header). The stall
  // below is what speaks if the automation does not come. Every other settled
  // change wakes the loop.
  if (mergeState.change !== undefined) {
    const automationsTurn = automergeReady && !snapshot.noJudgedRows;
    speak(
      `watch-pr: #${pr} ${mergeState.change}` +
        (automationsTurn
          ? ` (${APPROVED_LABEL}+all judged checks green — the merge automation's turn, not an event)`
          : ""),
    );
    if (!automationsTurn) eventPending = true;
    // A stall that follows this line is never acknowledged by --ack-standing:
    // the line is no exit, so the stall is the only word left for an
    // automation that does not come, and it has to exit.
    // The same holds for a refusal: the pull request turned ready during this
    // watch, so no refusal the stall's admission meets stood at its start.
    else {
      stallAckBudget = 0;
      refusalAckBudget = 0;
    }
  }
  // Ready BUT FOR the acknowledged set (see the header): the gate's merge
  // condition with `failingChecks` empty replaced by "non-empty and wholly
  // acknowledged", so the two predicates are exclusive by construction and the
  // stall branch keeps every value it had. Settled by this file's own rule
  // (`pendingChecks` counts a deferred fossil), floored by the gate's, and
  // judged against the last SETTLED mergeability like the stall: `DIRTY` is the
  // one value excluded, and `null` means nothing settled yet.
  let readyButForAcked =
    snapshot.state === "OPEN" &&
    !snapshot.draft &&
    snapshot.labels.includes(APPROVED_LABEL) &&
    // A red approval status voids the label (a base change leaves it on).
    !snapshot.approvalStatusRed &&
    reviewReady &&
    optOutLabel === null &&
    !snapshot.noJudgedRows &&
    snapshot.pendingChecks.length === 0 &&
    snapshot.failingChecks.length > 0 &&
    snapshot.failingChecks.every((name) => ackedChecks.has(name)) &&
    lastSettled !== null &&
    lastSettled !== "DIRTY";
  if (!readyButForAcked && !readFailedThisPoll) readyButForAckedEmitted = false;
  // A commits refusal kept under this head (see the header) stands in the way
  // of the three lines that vouch, and of nothing above: the settled change
  // just printed is still the merge automation's turn to refuse.
  if (commitsRefusal !== null && commitsRefusal.head !== snapshot.head) commitsRefusal = null;
  if (commitsRefusal !== null) {
    readyButForOptOut = false;
    automergeReady = false;
    readyButForAcked = false;
  }
  // The floor ADR-0007 already assumes (see `./judged-rows.mjs`): its
  // Consequences admit a conditional UNSTABLE on the bound that "the watcher has
  // judged every row it did not exclude", and with zero judged rows that premise
  // is vacuously true — `failingChecks.length === 0` is satisfied by the empty
  // set, so a head no check-run has reported on used to reach `automerge
  // stalled` and print `gh pr merge`, which does not re-run the gate. The gate
  // reads that same head as `judged=0` and abstains, so this branch abstains
  // too, in the gate's own word.
  //
  // Kept a term of its own rather than folded into `automergeReady`: that
  // predicate answers "is everything the merge automation needs present", and
  // this asks whether the judgment had any INPUT — two questions. Folding it in
  // would also drop the streak on every poll of the window, and the abstention
  // has to wait its own STALL_POLLS before it speaks (a re-push to an
  // approved PR empties the rollup for a moment, and the label survives it).
  // The sibling-layer read, written as its own statement rather than as a term
  // inside `automergeReady`: that predicate answers "is everything the merge
  // automation needs present", and this asks whether something OUTSIDE this PR
  // is holding the merge — two questions. Folding them together would drop
  // the streak on every poll (the reason the abstention above is its own
  // branch too) and would put a `gh` call behind an evaluation order instead of
  // behind a state. The guard IS the condition: an unstacked PR and a head
  // with nothing judged on it each make zero extra calls.
  const stackEligible = automergeReady && !snapshot.noJudgedRows && stackInfo !== null;
  // The readiness event's place at the same read (see the header): a stacked
  // layer ready but for the acknowledged set asks the same two rules of its
  // siblings, with the set forgiving a sibling's completed red by name, and
  // only until the event has fired — after that the steady state costs nothing.
  const ackedEligible = readyButForAcked && !readyButForAckedEmitted && stackInfo !== null;
  const layerSeat = !layerOnly && (stackEligible || ackedEligible);
  let layerPages;
  try {
    layerPages = layerSeat ? readStackLayers() : null;
  } catch (error) {
    if (stopForQuota(error instanceof GitHubReadError ? error.failure : null)) break;
    throw error;
  }
  const cheapHold = layerSeat
    ? stackHoldReason({ pages: layerPages, stack: stackInfo, watchedPr: pr })
    : null;
  // …and the gate's own half of the same conjunction, asked ONLY where the cheap
  // rule found nothing (`./layer-checks.mjs`). The two compose into ONE hold, so
  // every counter, latch and line below is the stack hold's, unchanged, and this
  // adds no branch and no exit path.
  // The order is `automerge-stack.mjs`'s: it walks every layer's LABELS before it
  // spawns a single gate, so a layer that is both held and red reports the hold.
  let ciHold = null;
  try {
    if (layerSeat && cheapHold === null)
      ciHold = layerChecksHold(layerPages, stackInfo, ackedEligible ? ackedChecks : new Set());
  } catch (error) {
    if (stopForQuota(error instanceof GitHubReadError ? error.failure : null)) break;
    throw error;
  }
  // The receipt is read where a line would vouch for the approval, and only
  // there (see the header): `automerge stalled` and the acknowledged readiness,
  // which ask for a merge, and the self-hold, which says nothing else holds this
  // pull request. Each condition below is its line's own arm in the chain
  // further down, asked just before it so the answer can stop the line.
  const layerRows = layerSeat
    ? selectStackLayers(parseOpenPullsPage(layerPages), stackInfo.number)
    : [];
  // A sibling refusal still standing over the same key holds the stack without
  // a new read.
  let receiptHold =
    layerSeat &&
    cheapHold === null &&
    ciHold === null &&
    siblingRefusal !== null &&
    siblingRefusal.key === approvalKey(snapshot, layerHeads(layerRows))
      ? siblingRefusal.hold
      : null;
  // The same for a sibling: a poll that holds the stack on anything else, or
  // reads another key, lets the refusal go (#11 losing its label and getting
  // it back on the same head is a new review).
  if (receiptHold === null) siblingRefusal = null;
  let siblingPending = null;
  let stackHold =
    cheapHold ??
    ciHold ??
    (receiptHold ? { pr: null, kind: "review", reason: receiptHold.reason } : null);
  const stallPatience = automergeStallPolls(
    Number.isSafeInteger(stackInfo?.size) && stackInfo.size >= 1 ? stackInfo.size : 1,
  );
  const stallDue =
    !readFailedThisPoll &&
    !layerOnly &&
    automergeReady &&
    !snapshot.noJudgedRows &&
    stackHold === null &&
    stallStreak + 1 >= stallPatience &&
    !stallEmitted &&
    settledNow;
  const ackedDue =
    !readFailedThisPoll &&
    !layerOnly &&
    readyButForAcked &&
    stackHold === null &&
    !readyButForAckedEmitted &&
    settledNow;
  const selfHoldDue =
    !readFailedThisPoll &&
    readyButForOptOut &&
    optOutLabel !== null &&
    !snapshot.noJudgedRows &&
    selfHoldStreak + 1 >= STALL_POLLS &&
    !selfHoldEmitted &&
    settledNow;
  // Whether this poll's vouching line may print: false while an admission it
  // asked for did not admit, whatever the reason.
  let vouched = true;
  let ownHold = null;
  // Whether this watch read as running the review of the sibling that this
  // poll's sibling answer is about.
  let siblingSeenRunning = false;
  // Why the merge automation refuses this pull request for its commits, when
  // this poll read them and they say so.
  let commitsReason = null;
  if (stallDue || ackedDue || selfHoldDue) {
    const own = await admitReview(
      repo,
      Number(pr),
      snapshot.head,
      conditionalTransport(Number(pr)),
    );
    if (stopForQuota(own.failure)) break;
    if (own.state === "blocked" && transient(own.failure)) {
      if (readFailed(`review admission: ${own.reason}`, readFailedThisPoll)) break;
      readFailedThisPoll = true;
      vouched = false;
    } else if (own.state !== "admitted") {
      if (own.state === "pending") noteReviewRunning(pr, snapshot.head);
      ownHold = own;
      vouched = false;
    } else {
      // The commits, by the merge paths' own rule (see the header). A read that
      // failed is this poll's failed read, like the admission's above.
      let commits;
      let unread = null;
      try {
        commits = readRest(pullCommitsPath(repo, pr));
      } catch (error) {
        if (!(error instanceof GitHubReadError)) throw error;
        unread = error;
      }
      if (stopForQuota(unread?.failure)) break;
      if (unread === null) commitsReason = readerPatchRefusal(commits);
      if (unread !== null) {
        if (readFailed(unread.message, readFailedThisPoll)) break;
        readFailedThisPoll = true;
        vouched = false;
      } else if (commitsReason !== null) {
        vouched = false;
      } else if ((stallDue || ackedDue) && layerRows.length > 0) {
        let sibling = null;
        for (const row of layerRows) {
          if (String(row.number) === String(pr)) continue;
          const result = await admitReview(
            repo,
            row.number,
            row.head?.sha,
            conditionalTransport(row.number),
          );
          if (result.state !== "admitted") {
            if (result.state === "pending") noteReviewRunning(row.number, row.head?.sha);
            siblingSeenRunning = sawReviewRunning(row.number, row.head?.sha);
            sibling = { ...result, reason: `layer #${row.number} ${result.reason}` };
            break;
          }
        }
        if (stopForQuota(sibling?.failure)) break;
        if (sibling?.state === "blocked" && transient(sibling.failure)) {
          if (readFailed(`review admission: ${sibling.reason}`, readFailedThisPoll)) break;
          readFailedThisPoll = true;
          vouched = false;
        } else if (sibling?.state === "pending") {
          siblingPending = sibling;
          vouched = false;
        } else if (sibling !== null) {
          receiptHold = sibling;
          siblingRefusal = { key: approvalKey(snapshot, layerHeads(layerRows)), hold: sibling };
          stackHold = { pr: null, kind: "review", reason: sibling.reason };
        }
      }
    }
  }
  // The red approval status (see the header). None of the three places above
  // asks on a poll that reads one, so a poll makes at most one of these two
  // questions about its own pull request.
  const redStatusStands =
    snapshot.state === "OPEN" && !snapshot.draft && snapshot.approvalStatusRed && !ownRefusalStands;
  if (!redStatusStands) {
    redStatusStreak = 0;
    redStatusAdmitted = null;
  } else if (!readFailedThisPoll) redStatusStreak += 1;
  // The line of this poll's refusal where it is not the admission's own, and
  // whether the `review` check already reported that review.
  let redStatusLine = null;
  let reportedByReviewCheck = false;
  if (redStatusStands && redStatusAdmitted !== null) {
    const key = approvalKey(snapshot, [snapshot.head]);
    if (redStatusAdmitted.key === key) {
      const { reason, run } = redStatusAdmitted;
      speak(
        `watch-pr: #${pr} ${APPROVED_LABEL} is red on ${sha7} although review admitted: ${reason} — ` +
          "the review passed and its status was not written; run the review run again with " +
          `\`gh run rerun ${run?.id ?? "<id>"}\``,
      );
      refusalEvent(sawReviewRunning(pr, snapshot.head));
      ownRefusal = { key, identity: JSON.stringify([snapshot.head, "admitted", reason]) };
    }
    redStatusAdmitted = null;
    redStatusStreak = 0;
  } else if (redStatusStands && !readFailedThisPoll && redStatusStreak >= STALL_POLLS) {
    const own = await reviewAnswer(
      repo,
      Number(pr),
      snapshot.head,
      conditionalTransport(Number(pr)),
    );
    if (stopForQuota(own.failure)) break;
    // Every answer starts the count over, so that a status written again is
    // read for three polls before it is asked about. A read that failed is no
    // answer: the next poll asks again.
    if (!(own.state === "blocked" && transient(own.failure))) redStatusStreak = 0;
    if (own.state === "blocked" && transient(own.failure)) {
      if (readFailed(`review admission: ${own.reason}`, readFailedThisPoll)) break;
      readFailedThisPoll = true;
    } else if (own.state === "pending") {
      noteReviewRunning(pr, snapshot.head);
      if (redStatusPendingSaid !== own.reason) {
        redStatusPendingSaid = own.reason;
        speak(`watch-pr: #${pr} review pending: ${own.reason}`);
      }
    } else if (own.state === "admitted") {
      redStatusAdmitted = {
        key: approvalKey(snapshot, [snapshot.head]),
        reason: own.reason,
        run: own.run,
      };
    } else {
      ownHold = own;
      if (own.state === "blocked" && own.run && own.verdict != null && own.verdict !== "PASS") {
        if (approvalWithheldHead === snapshot.head) reportedByReviewCheck = true;
        else
          redStatusLine =
            `watch-pr: #${pr} review completed WITHOUT ${APPROVED_LABEL} — approval withheld, ` +
            `read the review comment (run ${own.run.id}, attempt ${own.run.attempt})`;
      } else if (
        own.state === "blocked" &&
        own.run &&
        own.verdict === null &&
        own.run.conclusion !== "success"
      ) {
        redStatusLine =
          `watch-pr: #${pr} review blocked: ${own.reason} — the review run ended without a ` +
          `verdict; run it again with \`gh run rerun ${own.run.id} --failed\``;
      }
    }
  }
  // `closed` (the PR merged or closed after the snapshot, before or partway
  // through the admission's reads) is printed once as evidence but raises no
  // event: the next snapshot is terminal on its own.
  const reviewIdentity = ownHold
    ? JSON.stringify([snapshot.head, ownHold.state, ownHold.reason])
    : ownRefusalStands
      ? ownRefusal.identity
      : null;
  if (ownHold && reviewIdentity !== reviewHoldIdentity && !reportedByReviewCheck) {
    speak(redStatusLine ?? `watch-pr: #${pr} review ${ownHold.state}: ${ownHold.reason}`);
    if (ownHold.state === "blocked") refusalEvent(sawReviewRunning(pr, snapshot.head));
  }
  if (!readFailedThisPoll) reviewHoldIdentity = reviewIdentity;
  // A refusal is the approval until its key changes: nothing on this poll
  // vouches for it, and the next polls read it without asking again.
  if (ownHold && ownHold.state !== "pending") {
    ownRefusal = { key: approvalKey(snapshot, [snapshot.head]), identity: reviewIdentity };
    readyButForOptOut = false;
    automergeReady = false;
    readyButForAcked = false;
  }
  // The same for the commits, under the head alone: the three lines stay
  // silent, and this one says why nobody is asked to merge. A line and no
  // event: the loop has no move on a pull request the automation refuses.
  if (commitsReason !== null) {
    commitsRefusal = { head: snapshot.head, reason: commitsReason };
    readyButForOptOut = false;
    automergeReady = false;
    readyButForAcked = false;
    speak(
      `watch-pr: #${pr} the merge automation refuses this pull request: ${commitsReason} — ` +
        `this is NOT a stall, and the loop is asked for no merge while this head stands`,
    );
  }
  const siblingAnswer = receiptHold ?? siblingPending;
  const siblingIdentity = siblingAnswer ? JSON.stringify(siblingAnswer) : null;
  if (siblingIdentity !== siblingReviewIdentity && siblingAnswer) {
    speak(`watch-pr: #${pr} sibling review ${siblingAnswer.state}: ${siblingAnswer.reason}`);
    if (siblingAnswer.state === "blocked") refusalEvent(siblingSeenRunning);
  }
  if (!readFailedThisPoll) siblingReviewIdentity = siblingIdentity;
  // The watched pull request's OWN opt-out label, reported on the same
  // STALL_POLLS cadence as the sibling-layer hold above and LINE ONLY, for the
  // same reason: the orchestrator's only move is to wait for whoever placed the
  // label, and waking it would cost a new watch that burns this state into a new
  // baseline (ADR-0087).
  //
  // Why a line at all, when `labels=[…]` on the baseline names this very label:
  // because the baseline enumerates STATE and no line anywhere attributes the
  // CONJUNCTION — "everything else is present and this label alone is what is
  // left". This file already decided that question the same way once, three
  // branches up: `approval withheld` has BOTH of its components on the baseline
  // line (`labels=[]` and the review check) and is emitted anyway, "a steady
  // state no diff line reports". Silence is never success (ADR-0087), and the
  // silence here was measured to be worse than neutral — 25 polls of `watching
  // (no change)`, which is an active claim that nothing is happening, and, when
  // the label arrives after a stall was declared, a live `gh pr merge` recipe
  // left standing above a labels diff that does not retract it.
  //
  // Placed OUTSIDE the if/else chain below: this label makes `automergeReady`
  // and `readyButForAcked` both FALSE, and the chain's arm for that pair only
  // resets counters.
  //
  // No sibling read rides on this: `stackHold` above stays behind the same two,
  // so a self-held layer reads neither the sibling list nor the siblings' check
  // rollups (a test holds the sibling list's count at zero).
  //
  // The clause is written HERE rather than borrowed from `stack-hold.mjs`.
  // `layerHoldReason` reads a ROW and takes its label objects from `row.labels`,
  // while `snapshot.labels` is already a flat `string[]` — so there is no
  // spelling of the reuse that answers correctly, and the two wrong answers
  // fail differently (both measured):
  //   layerHoldReason(snapshot.labels)     → "has no readable label list"
  //   layerHoldReason({labels: snapshot.labels}) → "lacks claude-approved"
  // The first is at least fail-closed — the `Array.isArray(row?.labels)` guard
  // catches an array handed in where a row belongs. The second is the dangerous
  // one: wrapping to satisfy that guard yields a plausible FALSE clause naming
  // the approval label, thrown by nothing, on a pull request that carries the
  // approval label. And wrapping properly (`{labels: [{name}]}`) answers
  // `carries opt-out label "…" (holds it and every layer above)`, which is a
  // true sentence about a LAYER and a false one about the unstacked pull
  // request this branch mostly fires for — every clause in that file has a
  // layer for its subject. What the two files share is `OPT_OUT_LABEL`, which
  // is the spelling — the thing that must not be duplicated — and it was
  // already imported here.
  // `noJudgedRows` is excluded here for the reason the sibling statement above
  // excludes it, and it is not optional: `readyButForOptOut` carries
  // `failingChecks.length === 0`, which the EMPTY SET satisfies for free
  // (`./judged-rows.mjs` opens on that trap). On a head no check-run has
  // reported, removing the label would NOT bring the merge — the gate abstains
  // as `no checks yet` (ADR-0007) — so "everything else the merge automation
  // needs is present" would be a false attribution, and a false clause that
  // reads plausibly is the exact defect this file refuses to import from
  // `stack-hold.mjs`. Such a poll stays silent rather than claiming the wrong
  // reason, the same posture every other arm here takes.
  if (readFailedThisPoll) {
    // Approval unknown this poll (`readFailed`): the hold neither counts nor resets.
  } else if (!readyButForOptOut || optOutLabel === null || snapshot.noJudgedRows) {
    selfHoldStreak = 0;
    selfHoldEmitted = false;
  } else {
    selfHoldStreak += 1;
    if (selfHoldStreak >= STALL_POLLS && !selfHoldEmitted && settledNow && vouched) {
      selfHoldEmitted = true;
      // The claim is scoped to the row this poll actually READ, and that is the
      // whole of what it may say. This branch sits where no sibling list
      // has been fetched (a test holds that read at zero), so a stacked pull
      // request reaching here has siblings nobody looked at — and
      // `automerge-stack.mjs` judges every layer and skips while any one of
      // them holds (ADR-0150). "Everything the merge automation needs is
      // present" and "nothing to finish until that label is removed" are both
      // therefore unsayable from here: on a held stack each is false, and each
      // is exactly the plausible-but-wrong clause this file refuses to import.
      // What IS true, and is the state no other line reports, is that this pull
      // request's own row is otherwise clear.
      speak(
        `watch-pr: #${pr} held for ${selfHoldStreak} polls by its own opt-out label ` +
          `"${optOutLabel}" — nothing else on this pull request's own row is holding it, so ` +
          `this is NOT a stall and the loop has no move while that label sits there`,
      );
    }
  }
  // Both readiness paths share the sibling hold and its reporting cadence.
  // Only automergeReady can count towards abstention or a stall.
  if (readFailedThisPoll) {
    // Approval unknown this poll (`readFailed`): no streak below counts or resets.
  } else if (layerOnly || (!automergeReady && !readyButForAcked)) {
    stallStreak = 0;
    stallEmitted = false;
    abstainStreak = 0;
    abstainEmitted = false;
    stackHoldStreak = 0;
    stackHoldEmitted = false;
    stackHoldIdentity = null;
  } else if (automergeReady && snapshot.noJudgedRows) {
    // Not a stall, so it banks no stall streak — otherwise the polls spent
    // waiting for CI to report would be spent toward a stall, and the first
    // green check-run would trip the threshold instantly, handing out a merge
    // recipe without ever giving the automation its patience to fire.
    stallStreak = 0;
    stallEmitted = false;
    stackHoldStreak = 0;
    stackHoldEmitted = false;
    stackHoldIdentity = null;
    abstainStreak += 1;
    if (abstainStreak >= STALL_POLLS && !abstainEmitted && settledNow) {
      abstainEmitted = true;
      // Line only, never an event: there is nothing for the loop to do — no
      // recipe, nothing wedged, just checks that have not reported yet. Silence
      // is never success (ADR-0087), so it says so; waking an orchestrator that
      // can only wait would be the busy loop --ack-standing exists to prevent.
      speak(
        `watch-pr: #${pr} no judged check-runs on this head for ${abstainStreak} polls — ` +
          `the merge gate abstains here ("${NO_JUDGED_ROWS_REASON}", ADR-0007), so this is NOT ` +
          `a stall and there is nothing to finish; waiting for checks to report`,
      );
    }
  } else if (stackHold !== null) {
    abstainStreak = 0;
    abstainEmitted = false;
    // The held polls are not stall polls: a release restarts the stall's
    // patience from zero, so the automation gets its full grace on the head it
    // can finally act on.
    stallStreak = 0;
    stallEmitted = false;
    // A hold whose IDENTITY changed is a different observation, not the same one
    // still standing: the latch goes back and the new reason gets its own
    // STALL_POLLS before it speaks. The identity is the hold's CLASS, never the
    // clause it prints — a CI clause names the ROWS, which genuinely differ every
    // poll while a sibling's CI spins up, so latching on the clause would reset
    // every poll, never reach STALL_POLLS, and leave the whole watch silent about
    // a layer it is holding on (ADR-0087's ban from the other side). The cheap
    // rule's clauses carry no such list and fall back to themselves.
    const identity = JSON.stringify([stackHold.pr, stackHold.kind ?? stackHold.reason]);
    if (identity !== stackHoldIdentity) {
      stackHoldIdentity = identity;
      stackHoldStreak = 0;
      stackHoldEmitted = false;
    }
    stackHoldStreak += 1;
    if (stackHoldStreak >= STALL_POLLS && !stackHoldEmitted && settledNow) {
      stackHoldEmitted = true;
      // Line only, never an event, for the abstention's reason: the orchestrator
      // has no move but to wait for whoever placed the hold, and waking it would
      // cost a new watch that burns this state into a new baseline (ADR-0087).
      // Silence is never success (ADR-0087), so the suppression names itself —
      // and names the LAYER, which is the state no other line in this log
      // reports.
      speak(
        `watch-pr: #${pr} stack ${stackInfo.number} held for ${stackHoldStreak} polls — ` +
          `${stackHold.pr === null ? "" : `#${stackHold.pr} `}${stackHold.reason}; ` +
          `a native stack merges whole (ADR-0150), so this is NOT a stall and there is nothing ` +
          `to finish until that layer clears`,
      );
    }
  } else if (readyButForAcked) {
    abstainStreak = 0;
    abstainEmitted = false;
    stackHoldStreak = 0;
    stackHoldEmitted = false;
    stackHoldIdentity = null;
    stallStreak = 0;
    stallEmitted = false;
    // No patience (see the header): the gate refuses this head, so no automation
    // is late and the only thing waited for is a settled mergeability — a line
    // inside the UNKNOWN window would name a state GitHub has not settled.
    // On the baseline the line prints without exiting, the flag's own
    // posture; a non-baseline poll reaching here is the transition, and exits.
    if (!readyButForAckedEmitted && settledNow && vouched) {
      readyButForAckedEmitted = true;
      const names = list(snapshot.failingChecks);
      speak(
        `watch-pr: #${pr} merge blocked by acknowledged standing checks ${names} — ` +
          `${lastSettled}+${APPROVED_LABEL}+every other judged ` +
          `check green on ${sha7}; keep the PR open and recover the failed checks — DELIVERY.md Gate 2` +
          (stackInfo ? `; stacked: every open layer reads the same modulo ${names}` : ""),
      );
      eventPending ||= standingExits;
    }
  } else {
    abstainStreak = 0;
    abstainEmitted = false;
    stackHoldStreak = 0;
    stackHoldEmitted = false;
    stackHoldIdentity = null;
    stallStreak += 1;
    if (stallStreak >= stallPatience && !stallEmitted && settledNow && vouched) {
      stallEmitted = true;
      // An UNSTABLE stall must say that only deploy previews were ignored.
      const mergeability =
        lastSettled === "CLEAN" ? "CLEAN" : `${lastSettled} (deploy previews only)`;
      speak(
        `watch-pr: #${pr} automerge stalled — ${mergeability}+${APPROVED_LABEL}+all judged checks green but unmerged for ${stallStreak} polls; ` +
          (stackInfo
            ? `stacked: merge via \`pnpm exec mw-automerge-stack ${pr}\` (ADR-0150)`
            : snapshot.head
              ? `merge with \`gh pr merge ${pr} --squash --match-head-commit ${snapshot.head}\` (GitHub deletes the head branch, ADR-0076)`
              : "head unreadable; reread before merging"),
      );
      if (stallAckBudget > 0) {
        stallAckBudget -= 1;
      } else {
        eventPending = true;
      }
    }
  }
  // Required check missing (see the header): a required context with no row at
  // all, on a head whose runs have all ended, while GitHub keeps the pull
  // request BLOCKED. Seated beside the chain above rather than in it: it reads
  // no label and none of that chain's counters, and it asks the review
  // admission only before it would report `claude-approved` itself as missing.
  const missing = missingRequiredContexts(requiredContexts, snapshot.rowNames);
  const missEligible =
    snapshot.state === "OPEN" &&
    missing.length > 0 &&
    snapshot.pendingChecks.length === 0 &&
    !snapshot.noJudgedRows &&
    lastSettled === "BLOCKED";
  if (!missEligible) {
    missingStreak = 0;
    missingIdentity = null;
    missingReported = false;
  } else if (settledNow) {
    // The count belongs to ONE head and ONE missing set: either changing is a
    // different observation and starts over, latch included.
    const identity = JSON.stringify([snapshot.head, missing]);
    if (identity !== missingIdentity) {
      missingIdentity = identity;
      missingStreak = 0;
      missingReported = false;
      missingSaid = new Set();
    }
    // The run set is read only here — an eligible, settled poll whose identity
    // has not been reported — so a reported miss an acked watch sits on costs no
    // further read.
    if (!missingReported) {
      let runs;
      try {
        runs = readRunSetThisPoll(snapshot.head);
      } catch (error) {
        if (stopForQuota(error instanceof GitHubReadError ? error.failure : null)) break;
        throw error;
      }
      if (runs === null && missingWarnedHead !== snapshot.head) {
        missingWarnedHead = snapshot.head;
        speak(
          `watch-pr: warn: workflow-run lookup failed for ${snapshot.head ?? "(no head SHA)"} — ` +
            `required ${list(missing)} has no row on this head, but a run still in progress ` +
            `cannot be ruled out, so nothing is reported until the lookup answers`,
        );
      }
      // A run still in progress may yet create the row, and an unreadable set
      // proves nothing: both start the count over.
      missingStreak = everyRunCompleted(runs) ? missingStreak + 1 : 0;
      if (missingStreak >= STALL_POLLS) {
        const polls = missingStreak;
        let due = missing.filter((name) => !missingSaid.has(name));
        // The review's answer for this head, asked only here and only while
        // `claude-approved` is to be reported (see the header).
        let review = null;
        let unread = false;
        if (due.includes(APPROVED_LABEL)) {
          review = await admitReview(
            repo,
            Number(pr),
            snapshot.head,
            conditionalTransport(Number(pr)),
          );
          if (stopForQuota(review.failure)) break;
          if (review.state === "blocked" && transient(review.failure)) {
            if (readFailed(`review admission: ${review.reason}`, readFailedThisPoll)) break;
            readFailedThisPoll = true;
            unread = true;
          } else if (review.state === "pending") {
            noteReviewRunning(pr, snapshot.head);
            if (missingReviewSaid !== review.reason) {
              missingReviewSaid = review.reason;
              speak(
                `watch-pr: #${pr} ${APPROVED_LABEL} has no row on ${sha7} yet: ${review.reason} — ` +
                  "the review writes it when it ends; re-run nothing, this watch waits (not an event)",
              );
            }
            due = due.filter((name) => name !== APPROVED_LABEL);
            missingStreak = 0;
            review = null;
          }
        }
        if (!unread && due.length > 0) {
          for (const name of due) {
            missingSaid.add(name);
            speak(`watch-pr: #${pr} required check missing: ${name}`);
          }
          const advice = [];
          if (review !== null)
            advice.push(
              `${APPROVED_LABEL} comes from the review and from no run of this head: ` +
                `review ${review.state}: ${review.reason}`,
            );
          if (due.some((name) => name !== APPROVED_LABEL)) {
            const candidates = rerunCandidates(runs, snapshot.redRuns);
            advice.push(
              candidates.length > 0
                ? `re-run candidates: ${candidates.map(rerunCandidateLabel).join(", ")}; re-run one ` +
                    "WHOLE with `gh run rerun <id>` (not `--failed`)"
                : "re-run candidates: none among this head's runs; find the workflow that emits " +
                    "the missing context and re-run it WHOLE with `gh run rerun <id>` (not `--failed`)",
            );
          }
          speak(
            `watch-pr: #${pr} required checks missing on ${sha7}: ${list(due)} required by ` +
              `${requiredBase} with no row, every workflow run of this head completed, BLOCKED ` +
              `for ${polls} polls — ${advice.join("; ")} — DELIVERY.md Gate 2`,
          );
          // The answer of a review that this watch read as running is news,
          // whatever the acknowledgement still holds.
          if (review !== null && sawReviewRunning(pr, snapshot.head)) eventPending = true;
          else if (missingAckBudget > 0) missingAckBudget -= 1;
          else eventPending = true;
        }
        missingReported = missing.every((name) => missingSaid.has(name));
      }
    }
  }
  // The run set is re-read next poll only while this head still owes a verdict
  // on a fossil (see the header): a deferral has to see its successor
  // conclude, and a degraded read has to be allowed to recover, while a head
  // whose fossils are all forgiven is settled for good.
  if (snapshot.unforgivenLineage) lineageRead = false;
  if (!readFailedThisPoll) consecutiveErrorCount = 0;
  previous = snapshot;
  if (snapshot.merged) {
    terminal("merged", 0);
    break;
  }
  if (snapshot.state === "CLOSED") {
    terminal("closed-without-merge", 3);
    break;
  }
  if (eventPending) {
    terminal("event", 6);
    break;
  }
  endPoll(snapshot);
  await sleep(intervalMs);
}

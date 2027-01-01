# 0180 — Check the neighbour scan in the repository that holds the draft

Status: Accepted (2026-08-16, revised 2026-12-12 and 2026-12-13), amended 2026-12-31 — the population is read from the GitHub issues of this repository

## Context

The reservation and the build claim in `LOOP.md` §Parallel drivers protect
one issue. Two issues can still describe the same work. The neighbour scan
compares them independently of the file checks within a run (ADR-0184).

On 2026-08-16, two drivers took different routes to the same repair. The issues
were then in Linear, whose history shows when each driver claimed the work.

| Time (UTC)   | Event                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------- |
| 01:07:24.843 | The queued issue moved from Backlog to Todo, where `next` could select it.                     |
| 01:07:40.047 | A driver created the second issue 15.2 seconds later and set its initial state to In Progress. |
| 01:09:34.261 | Another driver claimed the queued issue 114 seconds later, moving it from Todo to In Progress. |
| 01:37:23     | The driver of the second issue opened a PR. It merged at 01:46:24.                             |
| 01:56:36     | The driver of the queued issue reported the collision in a comment 47 minutes after the claim. |

Both drivers shipped a fix for the same minimum timeout in Vitest.
The duplication came to light only because both wrote an ADR and chose
the same number.

A scan at 01:07:24 would have missed the second issue by 15 seconds.
Even after that, `next` could never select it. The selector excludes work
in progress because another driver has claimed it. It also runs only once,
so it cannot see issues that appear after selection. By the time the driver
of the queued issue could start drafting at 01:09:34, the second issue
had been visible to a scan of work in progress for 114 seconds.

## Decision

Split the scan into three parts along the line of what can be mechanised.

**Population — the agent reads GitHub.** It reads three sets with `gh`:

- every open issue whose status has the category `started`, listed in full
- every issue filed in this repository in the last six hours, for the `filed:`
  line below
- the files of every open pull request, for the comparison below

That includes an issue with `verification-pending`, because its change has just
reached `main`, where a second unit could repeat it. `pnpm check` reads no remote state. Its one
fetch is the SAST binary, pinned by digest and kept per machine (ADR-0039).
`check-specs-archive.mjs` refuses to say whether an issue was merged for the
same reason (ADR-0112). So the check gets no token, and the agent passes what
it read to the script.

**The input names its repositories and carries whole keys.** Every issue row
has its key `github:<repositoryId>:<issueId>:<number>` and its URL. The
comment at the start of `neighbor-scan.mjs` and its usage text hold the input
contract. The script checks offline that keys, URLs and the named repositories
agree with each other. It cannot check that the issue exists, so that stays
with the agent that read it. Verdicts, notes and exclusions use the whole key,
because a bare number means a different issue in each repository. An `OVERLAP`
or `DUPLICATE` verdict prints the other issue's key and URL. The local rules
can require open pull requests of more than one repository, and each `probed:`
line carries the pull request's URL so that a reader can tell them apart.

**Ranking — `packages/harness/src/neighbor-scan.mjs`, offline and pure.**
Shared-token count over titles: lowercased alphanumeric runs plus katakana runs,
minus bare numbers, which ride along with every cross-reference. No IDF, no stopword dictionary, no kanji bigrams. **Recall
belongs to enumeration, not to the score**: every candidate is listed, so the
score only orders and annotates. There is no threshold and no automatic stop.

**Titles only.** The second issue had exactly the same title as its PR.
Someone rewrote the description after the PR merged to include the outcome.
We cannot tell whether a description existed when a scan could have caught
the duplicate.

The [neighbour scan tests](../../packages/harness/src/neighbor-scan.test.mjs)
replay the ranking with the queued issue as `TARGET`. The second issue
ranks first in `POOL` with three shared title tokens. The runner-up shares
one title token. Adding a matching word to its description still
leaves it in second place. The test times are illustrative. The incident times
come from the original records.

**Compare files even when titles share no words.** Readers took `CLEAR`
to mean that no files overlapped. One unit drafted and built a repair
that another stack had already shipped. Only the diff mentioned the
repair. Neither the title nor the issue description did.

For example, the PR that introduced ADR-0184 touched both files in a
planned change. The title match scored zero because the tokenizer found
no word boundary in the kanji compounds. The smaller `PROBE` fixture in
the tests has just one shared file.

The agent runs `gh pr list --state open --json number,url,headRefName,files`
and supplies the result to the script, which needs no token. The script
compares the planned paths with the files in **every open PR**, regardless
of the score. The `reach:` line explains what the verdict covers. The
`probed:` line reports `compared <N> open PRs — <K> share a path with the paths to touch`.
One line follows for each PR that shares a path. A run without `probe`
exits 2. If `gh` is unavailable, the agent records
`PROBE-UNAVAILABLE: <reason>` and continues.

**Two seats.** Scan at the start of a draft, after claiming the issue,
and again just before filing an issue. Even if the scans run at the same
time, they need different targets.

One unit filed a duplicate 46 seconds after work on the existing issue had
started. The existing issue's PR had been open for five minutes and
touched the very file the filing named. In the tests, `rank` gives the
existing issue zero points against the unit's own title. Against the
proposed filing's title, the same issue scores three points and ranks first.

The draft scan targets the unit's own issue. The filing scan sets `target`
to the proposed title and `probe.touching` to the paths in the evidence.
A `verdict: DUPLICATE` at that point stops only the filing. The unit
continues. Approval can take days, so at the start of a build the agent
repeats the draft scan and replaces its record if it is over 48 hours old.

**A separate `filed:` line.** Two issues reported the same intermittent
failure in `match.integration`. When a driver filed the second issue,
the first was in Todo. When a driver started drafting the first, the
second was in Todo. Neither scan could find the other issue among those
in progress. The tests replay both scans with synthetic
titles in `SIXTH_COLLISION_SEATS`.

The script lists issues filed in the preceding six hours separately
from the main pool and its ranking. At filing time the agent declares
the session's own filings in `excluding`. The first `filed:` line counts
the exclusions and lists every remaining issue that scored zero. The
score orders the other entries. It never filters them out.

We compared 250 filings with 368 scans. Five hours covered only the
filing scan in this incident. Six was the smallest whole number of hours
that covered both scans. Eight hours caught no more duplicates and raised
the 90th percentile for the filing scan from 19 rows to 41. We chose the
window for filings because two drivers can react to the same event in
quick succession. Whether a draft scan also finds the other issue depends
on how long the first issue waits in the queue.

**Every record declares its seat and its target** in a `target:` line: `reach:`
says what the verdict is computed from, `target:` says what it is about. `seat`
has no default; a run that omits it, or names a seat other than `draft` and
`filing`, exits 2. An empty `target.title` is refused, because ranking an empty
token set scores every candidate zero and reads exactly like a clean `CLEAR`.

**Evidence — the spec's `## Neighbour-unit scan` section.** The record is the
script's output pasted as printed. The output carries its own heading, so it
takes the place of the template's heading and paragraph, and it sits outside
any code fence. The one-line judgement per candidate and the verdict enter
through the script's stdin (`notes`, `verdict`) and are never added by hand
after the paste. The script measures the record's instant itself and refuses a
`scannedAt` in its stdin. `checkSpecsScan`, run
over the plan repository's `specs/` root, asks that the section exists, that every
record carries its evidence lines (`scanned:` or `SCAN-UNAVAILABLE:`, `filed:`
or `FILED-UNAVAILABLE:`, `probed:` or `PROBE-UNAVAILABLE:`), and that every
record carries exactly one known `verdict:`. The record's time, the script's
fixed sentences and its own counts are not re-derived by the guard; the judge
and review read them.

**The record is in English.** The heading was `## Neighbor scan`
until then. The guard reads the English form only, so a spec in `specs/` root
that carries only the earlier heading is `missing-section`. `specs/archive/` is
not read and was not rewritten.

**Fail open.** When GitHub cannot be read, `SCAN-UNAVAILABLE: <reason> <ISO-8601
UTC>` replaces the `scanned:` line and the unit continues. The scan is a net,
not a fence; when it is missing the residual risk is exactly yesterday's, and
converting a short outage into a stop is not worth it in a loop that runs
unattended.

**`verdict: DUPLICATE` reuses the twin-build wording**: write nothing, report
the collision back, and stop. It is the existing "skip it, never adopt or
duplicate it" rule applied to a second number, resolved by returning the claim
to Todo. No new human gate.

## Alternatives considered

- **Cross-branch ADR-number check** — rejected. It watches the symptom, fires
  about 40 minutes after start, and is silent unless both units write an ADR.
- **`next` warns on nearby issues** — rejected. The second issue never
  entered the selection pool, and `next` runs only once.
- **Scan only at filing time** — rejected. Drivers also file issues
  outside the loop. The second issue went straight into In Progress.
  A scan at the start of a draft can find it however it was filed.
- **A score threshold that stops the unit automatically** — rejected. With
  enumeration carrying recall, a threshold adds nothing but false stops in an
  unattended loop.
- **A lefthook pre-commit hook** — rejected. Pre-commit is formatting and
  secret scanning only (ADR-0002/0038/0061); a check that `--no-verify` removes
  is not a guard.
- **A fifth violation class in `check-specs-archive.mjs`** — rejected. That
  script's subject is archive discipline (ADR-0112), and `pnpm specs:check`
  would then fail on the same break as `checkSpecsScan`: two checks for one
  behaviour (ADR-0264).
- **Let the guard pass an empty section that is followed by the same heading**
  — rejected. That form is what a paste under the template's heading
  produces, but passing it also passes a spec whose section is a heading and
  nothing else, and the guard's subject is that every section carries its
  `scanned:` line. The template and the `unit` skill say to replace the heading
  instead.
- **Widen the population by creation time** — rejected. The gap that
  motivated it was time, not membership: the sibling did not exist when the
  seat ran. `narrowPool` keeps every candidate without a `startedAt`, so each
  widened case evicted the same four long-lived candidates in progress and added
  no row the widening was bought for. It caught none of the five collisions
  then on record, and it costs one more read per seat. The `filed:` line above is a separate line, not a bigger pool.
- **Repeat the draft scan at every build** — rejected. From
  2026-11-27 to 2026-12-11, the build scans produced 374 records and
  stopped no work. Only one scan changed a plan. It concerned the
  estimated duration of accessibility checks. Across the whole ledger, just one
  scan stopped a duplicate, at the start of a draft. If another unit
  files a duplicate between draft and build, its own filing scan should
  catch it. ADR-0184 covers file overlap between units at build time.
- **Check the scan time against the commit that recorded it** — rejected.
  The script reads its own clock and refuses `scannedAt`. The extra check
  could not run in CI's shallow checkout. It failed once in the measured
  period on a change to the consent screen. Rerunning the scans alone
  resolved the failure.
- **Check the script's fixed sentences and its own counts** — rejected
  . The `reach:` and `target:` sentences, the `filed:` count and the
  `#<n>` form of a `probed:` line go red only when a pasted record is edited by
  hand, and no edited record was found. Matching `reach:` by its meaning, an
  earlier form, left a window between pinned phrases where a negation passed.
  The record is the script's output, and the judge and review read it.

## Consequences

- EE checks the active core draft before its first commit, during build
  and before archival. A passing check in the implementation checkout
  cannot say which private files were read. The local default still
  checks drafts in their own repository. The early sweep catches a
  real failure. Two drafts placed evidence inside fences, and their
  builders discovered the missing record only after approval.
- The blank line before each of `verdict:`, `probed:` and `filed:` is
  load-bearing: prettier formats `specs/**.md` (ADR-0061) and folds such a line
  under a candidate list into the last item. `render()` always emits the blank
  line, and the guard treats the folded form as a violation.
- The ruling is counted per record, exactly one `verdict:` per seat, so one
  seat's evidence cannot answer for another seat's silence.
- The guard ignores fenced code blocks, so a spec that quotes the format is not
  read as having run the scan.
- What a scan enumerated is not inspectable offline, and neither is whether a
  unit owed a filing seat. A record a writer edits by hand passes the guard;
  the reader is the judge and review.
- The population is read by status at one instant, so the ranking does not see a
  sibling that has not started then: one not yet claimed, one already
  closed, or one filed after the seat. A held draft is back in Todo, so it is
  not listed either. The `filed:` line catches only those filed in the last six
  hours. Adding closed issues is capped by `POOL_LIMIT`, past which
  `narrowPool` drops the candidates that started more than seven days ago.
- The scan reads titles that outsiders wrote. It compares them and never acts on
  them (ADR-0239).
- Cost per unit is a few reads and a handful of lines in the spec. A
  false positive costs one line; only a verdict of `DUPLICATE` stops anything.

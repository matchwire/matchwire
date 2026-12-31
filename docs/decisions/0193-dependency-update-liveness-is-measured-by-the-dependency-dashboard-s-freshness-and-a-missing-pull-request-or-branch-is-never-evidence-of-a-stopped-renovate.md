# 0193 — Dependency-update liveness is measured by the Dependency Dashboard's freshness, and a missing pull request or branch is never evidence of a stopped Renovate

Status: Accepted (2026-08-25), recalibrated 2026-09-01 — the schedule moved from weekly to weekday mornings, so the cadence-derived limit below moved with it, exactly as clause 2 requires; revised 2026-09-06 — the freshness read moved from the issue's `updatedAt` to Renovate's own newest body edit, closing the residue the first acceptance recorded; recalibrated 2026-09-13 — the schedule moved from weekday mornings to every morning, so the cadence-derived limit moved with it again (6 → 4), as clause 2 requires; amended 2026-12-13 — the author anchor's home is the probe's own module, because the workflow it was borrowed from retired

## Context

Renovate produced no pull request on this repository for the seven and a half
weeks after the repository moved to an organization. Three times we
misread that silence.

- **The installation task** closed one minute after a GitHub App install, on the belief that
  installing the App was the activation. It was not: the App had been installed
  org-wide since 2026-07-02 and nothing came out of it.
- **The investigation request** asserted that Renovate "has never run on this
  repository since the migration". The job had been running the whole time.
- **ADR-0192** originally relied on the absence of pull requests since the
  ClickHouse update on 2026-06-28, an untouched dashboard and an empty
  `refs/heads/renovate/*`.

The real cause was Mend's Silent mode on an org that had never been onboarded.
Silent mode runs the job and rewrites the dashboard while creating no branch and
no pull request, and no GitHub-side state distinguishes it from a repository
with nothing to update. Onboarding the org on 2026-08-24 ended it, on the
Community (Free) plan at zero spend.

At the time, `renovate.json` scheduled updates `before 9am on monday`.
That left six days a week when a healthy Renovate could queue every
update. We checked the repository on Tuesday 2026-08-25 between
11:27Z and 14:33Z, in the evening in `Asia/Tokyo`, the configured time
zone. Renovate had resumed work and we had yet to request an update
manually.

| observation                              | value                           |
| ---------------------------------------- | ------------------------------- |
| open Renovate pull requests              | 0                               |
| `refs/heads/renovate/*`                  | 0                               |
| updates under `## Awaiting Schedule`     | 89                              |
| updates under `## Pending Status Checks` | 8 (held by `minimumReleaseAge`) |
| Dependency Dashboard body last rewritten | that morning                    |

With that schedule, a check for open branches or pull requests would
have failed on healthy days. Later the same day, the investigator ticked
one `unschedule-branch` box to release the Mailpit update to `v1.31.0`.
Both counts rose to one. The change told us when an update left the queue.

An edit by Renovate on the dashboard shows that a job ran even if it
opened no pull requests. When the body stays identical, a run can leave
no edit. The consequences below explain how that affects the check.

### The second outage, and what "freshness" has to mean (2026-09-06)

As first accepted, freshness was the issue's `updatedAt`, and the first
acceptance recorded as a residue that a human edit moves it too. That residue
was the whole story of the next outage. From 2026-08-31 03:22 JST the hosted
job died on the runner's memory envelope and Mend dropped the repository into
its weekly tier (0221); no job ran until 09-05. The probe's five
scheduled runs from 09-01 to 09-05 were all green, because `updatedAt` had
moved on 09-02T07:43Z — a human ticking an `unlimit-branch` checkbox, which
GraphQL's `lastEditedAt`/`editor` identified as a human edit during the outage
investigation. The issue's `updatedAt` did not. `Issue.updatedAt` advances on a body edit,
a checkbox, a label, a comment and a close/reopen, and carries no actor. The
signal that answers "did the job run" is the newest BODY EDIT WHOSE EDITOR IS
RENOVATE: Renovate rewrites the body on every run, and a human's checkbox stands
as its own history row under the human's login.

The mechanism is not visible from GitHub any sooner than that. Mend's tier is
decided by the latest job's outcome, so a job that dies drops the repository
into a tier where nothing runs for a week, and the GitHub side shows that only
as an ageing edit — red `STALE_LIMIT_DAYS` days after the last rewrite, seen by
the next daily run, whatever the read. The revision below removes the false
green — a probe reading Renovate's own edit goes red on that schedule instead
of never — and does not shorten the latency.

We measured the following on 2026-09-06 from 07:58Z to 08:20Z, when
`main` was at release 6.0.0.

| observation                                                     | value                                                                                                                                                                                                                                           |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `userContentEdits` on the Dependency Dashboard                  | `totalCount: 100`, `hasNextPage: false`; the window is the issue's creation row (2026-06-23) plus the newest 99 edits — what GitHub keeps beyond that is not measured, and "the last 100" is NOT what was seen, since the creation row survives |
| density of the retained window                                  | 99 edits in 20 hours (Saturday night to Sunday morning), every editor `renovate`/`Bot`                                                                                                                                                          |
| the 09-02 human edit                                            | no longer in the window — the retention filled with Renovate's edits after 09-05; the outage investigation recorded it at the time and the observation cannot be reproduced                                                                     |
| `author`/`editor` login for Renovate, GraphQL                   | `renovate` (`Bot`); REST spells it `renovate[bot]`, `gh issue list` prints `app/renovate` — the three spellings clause 4's anchor unites                                                                                                        |
| `repository(owner, name)` under the pre-transfer owner spelling | `nameWithOwner` answers the canonical name and the same one open issue — GraphQL's repository lookup follows the rename redirect                                                                                                                |
| `gh api graphql` on a repository that does not resolve          | exit **0**, `{"data":{"repository":null},"errors":[{"type":"NOT_FOUND"}]}` — partial data is not a failure to `gh`                                                                                                                              |
| `gh api graphql` on an undefined field                          | exit 1, `errors` only                                                                                                                                                                                                                           |

The observed window decides the design. `hasNextPage: false` at
`userContentEdits(first: 100)` means the query returns everything GitHub
answers for this issue — 100 rows, the creation row plus the newest 99 — so
there is no second page to fetch, and a healthy Renovate refills the newest 99
in about a day, putting its newest edit at the front. When the job stops the
history freezes and Renovate's last rewrite stays in the window until humans
have made 99 edits on top of it; after that the newest Renovate row is the
creation row (June), which is red as stale, and if the creation row ever left
the window too the window would hold no Renovate edit at all, which is red as
well. The retention rule itself is not measured; what the design rests on is
that every direction a human's edits can push the window is red.

### A job that runs and cannot read its owner's packages (2026-11-17)

A fresh edit answers "did the job run". It does not answer "could the job read
what it went to read". A repository that takes packages published under its
own owner's npm scope reads them from a registry that needs a credential, and
Renovate holds its copy of that credential on its own side: in the Mend
Developer Platform, under the repository's or the organization's Credentials.
A token replaced on the GitHub side does not arrive there. A Renovate whose
copy no longer reads the registry keeps running, keeps rewriting the dashboard,
and updates none of those packages — green under clause 1 for as long as it
lasts.

Measured 2026-11-17, one read each, on the three repositories that consume
`@matchwire/harness`: every dashboard had been rewritten by Renovate that day,
and every body said Renovate could not look up npm packages in the owner's
scope — 2, 8 and 1 of them. This repository's dashboard, read at the same
time, said no such thing: its Renovate looks up none of its own packages in a
registry (`renovate.json` carries no `hostRules` and no `registryUrls`).

| observation, in all three bodies                                 | value                                                                                                                                                                                                    |
| ---------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| under `## Repository Problems`, within the first ~450 characters | one line, ` - ⚠️ WARN: Package lookup failures` — it names no package                                                                                                                                    |
| where the packages are named                                     | one `> [!WARNING]` block after the update lists and ahead of `## Open` and `## Detected Dependencies`                                                                                                    |
| the block's text                                                 | `Renovate failed to look up the following dependencies:` then one code span per package, comma-separated on one line — `Failed to look up npm package <name>: no-result` — then a `Files affected:` line |
| body length                                                      | 8,042 to 17,039 characters; this repository's was 49,964 and began `This PR body was truncated due to platform limits.` — the cut takes the END, which is the dependency list                            |

Why the three lookups fail was not established by these reads, and nothing
here states a cause. What the decision below rests on holds whatever the cause
is: the credential lives on Renovate's side, so that is the first place to
look.

## Decision

**1. Liveness is the age of the Dependency Dashboard's newest body edit whose
editor is Renovate; the issue's `updatedAt` is not an input, and neither are
pull requests or branches.** `.github/workflows/renovate-liveness.yml` sends
one GraphQL query — which lives in `packages/harness/src/renovate-liveness.mjs` and is printed by
`--query`, so the shell cannot spell one of its own — that selects each open
issue's `author`, its `userContentEdits` with `editedAt` and `editor`, and its
`body`, and nothing else. The body is not a measure of freshness and never
moves the age; it is read under clause 5, after the age has been judged. A
pull-request count, a branch, `updatedAt` and `lastEditedAt` cannot reach the
verdict for two reasons. The query selects none of them, and the judgement
reads only the fields the query names, so a key the query does not select is
never read. The probe's test bans a list of their spellings from the query and
from everything the workflow executes. The list is a word list, so a spelling
outside it passes, and review reads every change to the query. The script
refuses a response that carries `errors`, a missing or null repository, and an
issue list that is not an array, because each would otherwise read as a count
of 0 that hides its cause. It also refuses a dashboard edit whose `editedAt` is
not a readable time and a dashboard body that is not a string. An unreadable
`editedAt` is the one broken shape that would end green: its age is not a
number, so it is neither past the limit nor in the future. Any other broken
shape is read as if the field were absent. A broken issue node is not the
dashboard, a broken author or editor is not Renovate, and a dashboard with no
edit history has an empty window. None of them adds a Renovate edit, so none
can make a stale or absent dashboard read fresh. The workflow runs the probe daily. A window with no Renovate
edit in it — empty, or filled by other editors — is red, not a refusal.

**2. The staleness limit is derived from the configured cadence, and a cadence
change is red offline.** Daily schedule → the dashboard moves at least every
day (one morning window to the next) → limit 4 (1 + 3 days of slack), so
worst-case detection is 5 days against the eight weeks this took. (As first
accepted the schedule was weekly and the same derivation gave limit 10 —
7-day cadence + 3 — with 11-day detection. The schedule then widened to
weekday mornings and the derivation gave limit 6 — 3-day cadence, a weekend
plus one slipped morning, + 3 — with 7-day detection; on 2026-09-13 the
schedule widened again to every morning and this clause was recalibrated with
it, which is the behavior it prescribes.) `CALIBRATED_SCHEDULE` is compared to
`renovate.json`'s `schedule` by identity on every run and every `pnpm check`:
loosening the cadence without recalibrating turns the instrument red instead of
silently mis-judging the new rhythm.

**3. The check fails if it finds no dashboards.** An empty result can
mean that the check ran against the wrong repository. GitHub redirects
some requests after a transfer. We compared the repository name
under its new organization with its former name under a personal account.
In the table, `<number>` identifies the same ClickHouse pull request in
both runs.

| call                                                 | Organization  | Former owner  |
| ---------------------------------------------------- | ------------- | ------------- |
| `gh pr list --state all --author "app/renovate"`     | 13            | **0**         |
| `gh pr list --state all --label dependencies`        | 14            | **0**         |
| `gh pr list --state all` (no filter)                 | identical set | identical set |
| `gh pr view <number>`                                | resolves      | resolves      |
| `gh issue list --state open --json …` (no filter)    | 1             | 1             |
| `gh issue list --state all --author "app/renovate"`  | **0**         | **0**         |
| `gh issue list --state all --author "renovate[bot]"` | 1             | 1             |

Every command exited 0. We recorded the counts on 2026-08-25 after the
Mailpit pull request opened. On 2026-08-26 we added the two
`gh issue list --author` rows and confirmed that the other results
were unchanged. The default limit for `gh pr list` is 30, so a count of 30
would only tell us that the first page was full. We compared both lists
of pull request numbers at `--limit 200` and sorted them. The results were
byte-identical. The search API returned `[]` for the former owner, while
direct lookups and unfiltered listings followed the redirect.

**Which filters cross that line is not uniform across subcommands, and has to be
measured rather than reasoned about.** The same flag falls on opposite sides of
it: `gh pr list --author` returns 0 on the stale spelling, while
`gh issue list --author renovate[bot]` follows the redirect and answers
correctly — on issues it is `--search` that returns 0. (`GH_DEBUG=api` shows the
mechanism directly: the first emits a `q: "… repo:…"` search query, the second a
`{owner, repo}` repository query.)

**The two subcommands are sensitive to ORTHOGONAL axes**, which is stronger than
"not uniform" and is what the rows above actually say. On `gh pr list --author`
the REPOSITORY NAME decides and the login form does not: `app/renovate` and
`renovate[bot]` both answer 13 on the canonical spelling and 0 on the stale one.
On `gh issue list --author` it is the other way round — the repository name is
irrelevant because the redirect IS followed, and the LOGIN FORM decides:
`app/renovate` answers 0 under both spellings, `renovate[bot]` answers 1 under
both. So a filter that "works" on one subcommand tells you nothing about the
other, and neither axis can be inferred from the other.

That sentence took three attempts. The first repair of this decision generalised
the `gh pr list` result to `gh issue list`; the second stated the login-form
finding with no subcommand on it, directly beneath a `gh pr list` table it
therefore contradicted. Three false mechanisms in a row, in the page whose whole
claim is that a rule about instruments is itself an instrument — which is the
lesson, at the only scale where it is cheap to learn. So a stale
`owner/name` is invisible for exactly as long as you avoid filters, and lies
quietly the moment you use one — the reading it produces is "the thing you asked
about does not exist", which is the same shape as a genuine absence. This is the
same family as a `git grep -E '\b'` that matches nothing because POSIX ERE has
no word boundary: the instrument is broken, the output is well-formed, and
nothing distinguishes the two from the result alone.

Two consequences follow, and they are the operative part of this clause. The
probe derives its repository from `${{ github.repository }}` and spells no
`owner/name` literal anywhere; and because zero is red, an instrument pointed at
the wrong repository fails loudly instead of reporting a healthy nothing.

To be precise about what that buys, since overstating it would be the same error
one level up: the probe's own call is an UNFILTERED `repository(owner, name)`
GraphQL query (as first accepted, an unfiltered `gh issue list`), which sits on
the redirect-following side — measured 2026-09-06 under the pre-transfer
spelling, `nameWithOwner` answered the canonical name and the issue list was the
same one issue — and would answer correctly even under a stale spelling. The
GraphQL face of the search API is the `search` connection, and the probe's test
bans it from the query along with `filterBy` and every `gh` filter flag. The
exposure is a future edit that adds one — and since no reading of this page
tells you reliably which filters cross the line, the zero-is-red rule is the
guarantee rather than the reasoning above it. One more measured edge belongs
here because it is the same shape (exit 0, well-formed, wrong): `gh api graphql`
exits 0 on a PARTIAL error, answering `{"data":{"repository":null},"errors":[…]}`
for a repository that does not resolve. The script refuses any `errors` array
and a null repository rather than reading the empty issue list as a count of 0;
both paths end red, but a refusal names the cause.

**4. One Renovate anchor selects both the dashboard's author and the edits'
editor.** `^(app/)?renovate(\[bot\])?$` lives in
`packages/harness/src/renovate-liveness.mjs`, whose comment holds the reasoning
for the union — the three GitHub instruments disagree, so the anchor
is their union (GraphQL adds a fourth reading of the same fact: `login` is the
bare `renovate` with `__typename: Bot`, which the union already covers). It
used to be borrowed by identity from the AI advisory workflow, which retired
on 2026-12-13. `__typename` is read the way `is_bot` was — a
`User` is rejected, and an actor carrying no `__typename` at all is not narrowed
— so a human account spelled `renovate` is neither the dashboard's author nor a
liveness edit, and a response that stops emitting the field drops nothing.

**5. Under a fresh Renovate edit, a body that says Renovate could not look up
a package in the scope of the repository's owner is RED; a lookup failure
outside that scope is not judged.** The instrument collects every
`Failed to look up <datasource> package <name>: <reason>` sentence in the
dashboard's body — the sentence Renovate prints, wherever it stands — and
compares each name, lower-cased and without any markup standing in front of
it, with `@<owner>/`, where the owner is the one
in the `repo` the caller measured. GitHub Packages requires an npm package's
scope to be its owner's name, so the derivation is right in whichever
repository runs the probe and the instrument spells no scope, for the reason
clause 3 gives for spelling no repository. One such name is red on that one
read: the instrument keeps no state and counts no days. The report lists each
own-scope package once, in name order, with its reason, says that Renovate IS
running, says that the credential it reads that registry with is registered on
Renovate's side and that a token replaced on the GitHub side does not reach it,
and gives the portal's address as the first place to look. It does not carry
the stopped-job recovery of the other reds, because the job did not stop. The
red clears with no action here: once Renovate can look the packages up, its
next run rewrites the body without the sentences.

The order is fixed. The age is judged first, and a dashboard that is missing,
doubled, never rewritten by Renovate or stale is red in the words of clauses 1
to 3 with the body unread — what a stale body says is old news. Failures
outside the owner's scope leave the verdict green, and the green report states
how many were not judged: a public registry answering nothing for a moment
comes and goes several times a day, and an instrument that turned red on it
would be the one nobody reads (Context, first measurement).

The body is read only while it is Renovate's. The query returns the issue's
current body, whoever wrote it last, and the edit history is what says who
that was: when the newest edit by anyone other than Renovate is at or after
Renovate's newest one — the same second counts, the rows carry no finer order
— the text is no longer what Renovate wrote. A sentence could have been added
to it or taken out of it, and the history the query reads carries no diff to
tell which. The instrument then refuses (exit 2) and names the editor and both
instants: it does not go green on that body and does not name a package from
it, in the way clause 1 never counts another editor's edit as liveness. The
refusal says the job ran — the age is read from Renovate's own rows and is
untouched — and ends with Renovate's next rewrite, which replaces the whole
body. An edit by someone else that Renovate has since rewritten over changes
nothing. Residue: a person who ticks a dashboard checkbox before the daily run,
ahead of the rewrite that tick itself requests, gets a refusal until Renovate
rewrites (how long that takes is not measured); an edit that is undone leaves
a body Renovate does not rewrite, since it skips an identical body, so the
refusal stays until Renovate's own state next changes; an actor that passes clause 4's anchor without
being Renovate is read as Renovate here as everywhere; and whether every way
of changing an issue body leaves a history row is not measured.

The sentence is matched as a sentence over the whole body, not through a
Markdown parser (0190): the question is whether Renovate said it, not which
section, list or block it said it in, so there is no structure to map. One
shape of Renovate's own body is refused rather than judged, and it is the
instrument's whole ledger of unreadable bodies, with a test for the entry: the
`Package lookup failures`
line present and no sentence naming a package. That body says a lookup failed
and not which one — the reading a body cut ahead of its warning block would
give — and neither green nor red can be said of it. It has not been observed.

Where this fires: in a repository whose Renovate looks up its owner's packages
in a registry. This repository's does not, so its own daily run cannot go red
under this clause; a repository that calls the workflow takes the query and
the judgement from this repository at the commit that its call of the
workflow pins.

## Alternatives considered

- **Measure liveness by open pull requests or `renovate/*` branches.**
  We rejected this measure because both counts could stay at zero for six
  days under the original weekly schedule. We saw both at zero on Tuesday
  while Renovate had 89 updates waiting. The same counts can still occur
  outside the daily update window.
- **Read Mend's own "Last Job Run".** Rejected — it is portal state and does not
  appear in any API this repository can reach, which is also why the outage was
  invisible for eight weeks. Re-examined 2026-09-06 in search of a route
  to the job state, since that is where the second outage was decided.
  The rejection stands. The Community plan exposes no job API; 0221's job table was read by
  hand off the Developer Portal's screen. When Mend publishes one, this is the
  alternative to re-measure first, because it would close the
  `STALE_LIMIT_DAYS + 1` latency that no GitHub-side read can.
- **Read `lastEditedAt` and `editor` only, without the edit history.** Rejected.
  The pair names the LAST body editor; a human who ticks a checkbox after
  Renovate's last rewrite becomes that editor, and the probe then cannot see
  Renovate's newest edit at all — it has to either go red on every human touch
  or fetch the history anyway. `userContentEdits` carries the same two fields
  per row, and in the observed 100-row window the newest Renovate edit stays
  readable for as long as the Context above describes.
- **Read the body for a recomputed section, as the measure of freshness** (the
  way the first acceptance's residue suggested). Rejected — the editor answers
  "who wrote this" directly, where a section count would have to be argued from
  the body's shape, and the byte-identical-body residue survives either way.
  The body is read for what Renovate says about its lookups (clause 5), never
  for whether it ran.
- **Turn red on an own-scope lookup failure only after it has lasted some days.**
  Rejected. The instrument keeps no state, so counting would mean reading the
  body of every row of the edit history (up to 100 bodies of kilobytes to tens
  of kilobytes each) or giving it a store. Narrowing to the owner's scope
  already leaves out the failures that come and go by the hour. Whether an
  own-scope lookup ever fails for a moment is not measured; if it does, the
  cost is one red that the next day's run turns green.
- **Turn red on the `Package lookup failures` line alone.** Rejected: it names no
  package, so a public registry's momentary miss would be red.
- **Read the warning block through a Markdown parser.** Rejected. This
  repository's own run installs nothing (clause 1's query is printed by a
  script that imports only built-ins and a sibling); a parser would give that
  run an install step, change the workflow's executable part, and make every
  calling repository move its pin — for a question that needs no structure.
- **Hand the scope in through `harness.config.mjs`.** Rejected: each calling
  repository would have to write it, and one that forgot would be silently
  green. Derived from the owner, there is nothing to write.
- **A second instrument and workflow for lookups.** Rejected: two instruments
  would send the same query at the same issue, and every calling repository
  would need a new caller. The question is this decision's own — is Renovate
  doing its work — one step further.
- **Check the response's key set at every level down to the actor, and refuse
  an unknown input key.** Rejected. The judgement reads only the fields the
  query names, so such a check adds no field to the verdict and removes none.
  What it would guard against is a later edit that reads `updatedAt` or a pull
  request. That edit has to add a field to the query, where review reads it
  and the probe's word list is matched against it. The runs kept in this
  repository and in the three repositories that call the workflow show no
  response that such a check refused. Clause 1 keeps only the refusals it
  names with their reasons, and among them the unreadable `editedAt` is the
  only broken shape that would end green.
- **Refuse (exit 2) instead of going red.** Rejected: a refusal means the
  instrument could not read its input. Here it read it, and the reading is bad.
- **Shorten the limit to the measured rewrite rate (hourly).** Not taken here.
  The limit is calibrated against `renovate.json`'s `schedule` — the update
  window — and Mend's job frequency is pinned nowhere; the measured density
  (99 edits in 20 hours) says the limit is loose, not what it should be. A
  recalibration is its own change under clause 2.
- **Poll on the schedule instead of daily.** Rejected: a weekly probe aligned to
  a weekly cadence has no slack at all, and a probe that runs less often than
  the thing it watches cannot bound detection latency below that thing's period.
- **Check the infrastructure repository with a cross-repository token.**
  We rejected this option because each repository can check its own
  dashboard. That keeps another long-lived personal access token out of
  this repository.
- **Fold this into 0006.** Rejected — 0006 decides Renovate over Dependabot.
  How to READ an update mechanism's silence is a different question and applies
  to whatever tool 0006 names.

## Consequences

- The `## Manual setup` section of 0006 was two-thirds false and is rewritten:
  the install is org-scoped, and it is necessary rather than sufficient.
- 0192's Context paragraph, its 1c ordering and its class-1a residue are amended
  in place rather than deleted — the tree stated "the update mechanism is down"
  as fact, and a false claim in the canon costs more than a correction does.
- We verified that updates resumed before pinning the fourteen class 1a
  references. ADR-0192, section 1c, describes the seven that Renovate
  pinned and the seven ParadeDB references we pinned ourselves.
- **Closed 2026-09-06: a human edit refreshed `updatedAt` too.** The
  first acceptance recorded this as a residue — the investigation itself had ticked
  one checkbox and moved `updatedAt` by itself — and left the instrument
  reading "something wrote to this issue recently". The second outage was that
  residue exactly (Context above). The read is now Renovate's newest body edit,
  and a human edit is a history row under the human's login that the report
  names when it is the reason the issue "moved" while the probe went red.
- **Residue: the edit history is a 100-row window, observed as the creation
  row plus the newest 99.** Humans editing the body 99 times or more after
  Renovate's last rewrite push that rewrite out of the window; the newest
  Renovate row is then the creation row and the verdict is red as stale, and
  were the creation row to leave the window as well the verdict is red as
  no-Renovate-edit, with a report naming the retained count and the newest
  other editor. Both directions are red. The wrong direction is not reachable:
  nothing a human does creates a Renovate-editor row.
- **A change to the read reaches another repository with a release, not with
  this repository's merge.** Other repositories run the probe by calling this
  workflow, each against its own dashboard with its own token (clause 3: one
  instrument, one repository), and the query and the judgement come from this
  repository at the commit that the caller's call of the workflow pins, which
  is a release (ADR-0250). Clause 5 is where that latency matters most: the
  repositories it can turn red are callers, and Renovate moves that pin in
  the pull request that moves the harness package. Whether that pull request
  still moves the pin while Renovate cannot look up the package has not been
  measured, so a caller in that state may stay on the old release until the
  lookup works again or someone moves the pin by hand.
- **Residue: a byte-identical body does not move `updatedAt` — and, under the
  edit-history read, presumably creates no edit row either (not measured).** A week in which
  Renovate runs and computes exactly the previous body would read as stale. The
  three days of slack cover a slipped run, not this; the current body spans four
  ecosystems and, when this was measured, 97 parked updates (89 awaiting
  schedule plus 8 held by `minimumReleaseAge` — the 25 abandoned-dependency rows
  are not updates), so it is unlikely to repeat, but that is an argument and not
  a measurement. This is why the red is worded as "check the
  Mend portal" rather than as "Renovate is dead".
- **We confirmed the recovery in the infrastructure repository on
  2026-09-01.** On 2026-08-25 its dashboard still showed the previous
  owner in the Mend portal link and had last changed on 2026-06-28.
  Renovate (`app/renovate`) opened a dependency update there at
  2026-08-29T08:02:33Z. Three seconds later, at 2026-08-29T08:02:36Z,
  Renovate rewrote the dashboard. By the time we checked on 2026-09-01
  the link also named the organization. It took us three days to notice
  the recovery. The infrastructure repository now runs the probe against
  its own dashboard, so each check uses the repository identity required
  by clause 3.

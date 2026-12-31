# 0241 — The job frame stays a person-less condition predicate: the side-job lens and the person's own reject rules narrow the matching-facing counts outside the frame at read time, and search does not change

Status: Accepted (2026-09-22, design review at Gate 1)

## Context

The job frame is the one predicate input every count of "public jobs that fit
this person" is built from: the report's market tiles, the home status row,
the search page's rail, the representative AI's `count_jobs_in_frame` and
`list_jobs_in_frame`, the daily scan and the publication fan-out that write
`frame_matched`, and the conditions page's currency suggestions. It is derived
by one pure function from the person's saved desired conditions (occupation,
location, salary, office frequency and, since the employment arm joined it,
employment type), and its type is deliberately complete and person-less: every
axis is present, "no condition" is an empty spelling, and nothing in it says
who is asking.

Four more things change what matching actually delivers to a person, and none
of them is a saved condition. Three narrow it and one widens it:

- **The side-job lens.** A person whose job-change intent is not outward but
  whose side-job desire is open is matched only against postings that declare
  side-job acceptance (ADR-0165). The scan, the fan-out, the assess stage and
  the person→jobs serve all apply it, through one SQL twin
  (`sideJobAcceptedSql`), keyed on the person's intent — a declaration about
  the person, not about the jobs they want. ADR-0165 ruled that the job's
  side-job acceptance "never enters the frame's axes".
- **The person's own reject rules.** A private condition compiled to
  `reject` drops the pair at the one eligibility seam in both directions
  (ADR-0167, `privateConditionRejectSql`), which is also where the match
  cards' reserve is drawn (ADR-0235). The scan and the fan-out deliberately do
  not read it: they write supply, widened by `relax`, and the decision is made
  at the seam, where switching a rule off restores the pair without a rescan.
- **The person's own relaxations.** A private condition compiled to `relax`
  loosens one preference for the jobs inside its scope (ADR-0167), for example
  "Daily office attendance is fine if it is within Tokyo". The scan and the
  fan-out write `frame_matched` over the loosened frame, so matching can
  deliver a job that the preferences alone refuse.
- **An organization whose matching is paused.** A module of the edition can
  answer that an organization accepts no new relationship now (ADR-0133). The
  scan, the fan-out and the match draw skip its published jobs until it accepts
  one again. This is about the organization, not about the person.

A count of the bare frame therefore differs from what matching can deliver in
four ways. The lens, the `reject` rules and a pause make it too wide, and a
relaxation makes it too narrow: a person can receive a match for a job that the
number says does not exist, and a person who reads zero can conclude that
matching has nothing. Measured on the seeded
market on 2026-09-22 (217 published postings, 29 of them side-job-accepting,
no private condition rows): the 14 running side-job-only people together see
1,196 in-frame jobs on the report while matching serves 163 of them, and four
of the fourteen see a positive number where matching will serve nothing. A
single hypothetical reject rule (no on-site-only jobs) would make the count
over-read by 13 of 217 for a typical frame. The employment arm's widening the
frame taught the shape of the question: an arm the whole frame can carry, or a
change only some readers should apply.

Two lines the maintainer drew hold the answer in place. Matching is passive and
search is active, the two are not related, and nothing matching does moves a
row, a count or a mark on the search page (ADR-0235 §3, D-087). And the
search page's band mirrors the frame arm for arm — every frame axis can be
overridden there without saving (D-102, D-120), so an arm the band cannot
show would break that symmetry.

## Decision

1. **The frame stays a person-less predicate over saved conditions.**
   `JobFrame` gains no key for intent, lens or person identity, and
   `frameFromProfile` stays a pure function over the saved desired conditions.
   The side-job lens is intent, the reject rules and the relaxations are
   private conditions compiled apart from the frame; none is a condition axis
   the band could show or override, so none becomes a frame arm. ADR-0165's
   line that side-job acceptance never enters the frame's axes stands.

2. **The readers that speak for matching apply all four at read time, beside
   the frame.** The person-facing counts that describe
   matching — the home status row's market count and the report's market
   tiles — read `loosened frame ∩ side-job lens ∩ NOT rejected` for the
   person, without the jobs of paused organizations. The person's enabled
   relaxations go to the shared `framePredicates` beside the frame, as the scan and the fan-out pass them,
   so each loosens its preference only inside its own scope, and a job that
   does not disclose a field the scope asks about is judged by the preferences
   alone. The two narrowings are outer predicates: the same two SQL twins the
   engine already uses (`sideJobAcceptedSql`, `privateConditionRejectSql`)
   composed around those predicates, so a `reject` rule wins over a relaxation.
   The pause narrows by organization. Each time it counts, the read asks
   the edition's gate whether each organization that has a job in the count
   accepts new relationships now, and leaves out the jobs of those that do not.
   No answer outlives the read, so the jobs count again at the first read after
   the pause. While no module registers the gate, nothing is asked and the count
   sends the statement it sent before. The number they show is the population
   matching can draw from, with the exceptions that the consequences name. The
   lens is derived from the two intent axes exactly as the run state derives
   it (job-change not outward AND side-job desire open); a person with an
   outward job-change axis reads the full frame as today. The count read
   takes the person's rules and the person as explicit arguments, never an
   ambient viewer, and a caller that passes neither gets the bare frame.

   The report's salary band tile names the registered amount, so its floor stays
   that amount. It counts, among the counted jobs, those that state a salary at
   or above it. A job that a relaxation of place or attendance lets in counts
   there if it pays that much, and a job that only a lower salary lets in never
   does.

3. **Search does not change, and neither do the reads that mirror it.** The
   search list, its rail count, its band and URL grammar, the representative
   AI's `count_jobs_in_frame` and `list_jobs_in_frame` (documented as the
   search page's twins, one `framePredicates` between them), and the
   conditions page's count (which feeds only the currency suggestions) keep
   the bare frame: no lens, no reject rule and no relaxation. The search page
   and the two agent reads leave out the jobs of paused organizations,
   and the conditions page's count includes them. A side-job-only
   person browsing sees the whole market, as they do today; the conditions page
   already tells them in words that only side-job-accepting jobs are matched. ADR-0165's "person-only surfaces run
   under the same lens" names the notifications and the report, the surfaces
   that speak for matching; the search page is the active side that D-087
   keeps apart from matching, so it is not one of them. Applying the
   lens, the `reject` rules and the relaxations outside the frame therefore does
   not count as changing search under D-087: no row, count, chip or line on the
   search page moves.

4. **The supply ledger stays supply; ADR-0167 is unchanged.** The scan and
   the fan-out keep writing `frame_matched` over the relax-widened frame
   without reading `reject`; the seam and the matching-facing counts read
   the rules at read time, so a `reject` rule switched off returns its jobs to
   the count and to the reserve at once, with no rescan. A relaxation switched
   on or off moves the count at once too; the ledger gains the jobs of a new
   relaxation at the person's next scan. The side-job lens on the scan and the
   fan-out is already applied and stays where it is.

5. **The home status row follows the two-axis intent derivation.** Before
   this ruling it hid the market count only when the job-change axis said not
   looking, so a side-job-only person — who is in matching under ADR-0165 —
   saw no count, while a person who had declared no intent at all still saw
   one. With the lens applied to the count, the row shows the lensed number
   for a side-job-only person and the intent row whenever neither axis is
   outward — a person who has declared nothing included, whom the derived
   `openToWork` (ADR-0084) already keeps outside matching — the same
   derivation the report's status uses.

6. **No new sentence explains the difference.** The tile label “Matching current preferences
   Public jobs” and the footnote “Counts reflect your preferences.” stay; the
   conditions page's derived title (“Only postings accepting side jobs qualify for matching
   here”) is the one place that says the lens in words, and a private
   condition is a saved condition on the same page. The change is in the
   number, not in copy, and it is recorded in the design ledger as one ruling
   in the same commit as the code. One existing phrase is left out where it
   would be false: when a relaxation accepts less than the registered amount in a
   currency, the report's line by currency gives that currency's count without
   "matched at … and up", because the count then holds jobs below that amount.

## Alternatives considered

- **Both arms inside the frame (`JobFrame` carries a lens flag derived from
  intent and the reject rules as data or a person id).** One predicate for
  every reader, but the search list would narrow for side-job-only people and
  for anyone with a reject rule — changing search, which D-087 forbids — and
  the band would show a frame it cannot override, breaking the D-102/D-120
  symmetry. Both MCP contracts' `frame` output would gain keys that mean
  nothing to a caller deriving conditions. Rejected.
- **The lens on every face, the reject arm nowhere.** ADR-0165's "person-only
  surfaces run under the same lens" read literally over the search page.
  Changes the search list for side-job-only people, and leaves the count
  over-reading for people with reject rules, whom the canon (§3-3: private
  conditions determine visibility) counts as narrowed. Rejected.
- **The relaxations inside the frame (`JobFrame` carries the loosened
  conditions).** The search page would list the loosened jobs, and one frame
  cannot hold several relaxations that each have their own scope. Rejected.
- **The count reads the recorded `frame_matched` rows.** The ledger keeps jobs
  that were closed or rejected later, and a new relaxation would show only after
  the next scan. Rejected.
- **The band tile lowers its floor to the relaxed amount, or ignores the
  relaxations.** The first makes the tile's text false, because it names the
  registered amount. The second hides a job that pays enough and that the total
  beside it counts. Rejected.
- **Nothing changes; copy explains the gap.** The numbers stay condition
  counts. Honest by label, but a person whose matching will serve nothing
  reads a positive number on their own report, and no sentence can make
  “Public jobs matching current preferences 24 postings” true for them. Rejected.
- **The scan and the fan-out read `reject` too, so the ledger itself narrows.**
  One place to narrow, but a rule switched off would leave its jobs missing
  from `frame_matched` until the next scan, and ADR-0167 put the decision at
  the seam precisely so the owner's switch acts at once. Rejected.
- **A new MCP read for the matching-facing number.** The representative AI
  already reads the lensed, seam-filtered market as match cards; the
  count/list pair stays the search page's twin. Not added.

## Consequences

- Two numbers a person reads become the population matching can draw from
  rather than the conditions alone: for a side-job-only person the report's
  market tiles shrink to the side-job-accepting jobs in frame (163 of 1,196
  across the 14 seeded side-job-only people; zero for four of them, honestly),
  for anyone with a live reject rule the tiles and the home count exclude
  the rejected jobs, and for anyone with a live relaxation they include the jobs
  it lets in, so the home count can be larger than the search page's. A person
  whose job-change axis is outward and who has no live private condition rule
  sees exactly the numbers they saw before, unless an organization with a job in
  their preferences is paused; a person who has
  declared no intent moves from a count to the intent row on the home page.
- The count read (`countPublishedJobsInFrame`) takes the relaxations and the
  two narrowings as explicit, person-scoped options beside the organization
  options; the report and home derivation (`countMarketJobsNow`) takes the
  person, reads their enabled rules and derives the lens from the saved intent
  axes. `JobFrame`, `frameFromProfile`, the two
  MCP contracts, the search page and the conditions page have an empty diff.
- The home status row's gate moves from the job-change axis alone to the
  two-axis derivation the report already uses, so a side-job-only person sees
  their lensed count instead of only the intent row.
- One implementation issue carries the whole change (db count options, the
  report/home derivation, the home gate, tests pinning lens ∧ reject ≡ the
  seam's reading on a fixture), and the design ledger's one ruling goes into
  the same commit as that code. A second layer is not needed: the counted diff
  is well under one layer's budget and every face reads one function. If the
  implementation teaches something this record does not say, the record is
  rewritten in place.
- The count reads the whole market each time Home or the report opens, and a
  scope is tested per job. In a measurement on up to 20,000 copied postings, one
  to three relaxations took about two to six times the processor time of the
  count without rules. On 2,000 postings one relaxation took about as much as one
  `reject` rule, and at the limit of 20 conditions the two kinds cost about the
  same, or `reject` more. The time grows with the number of jobs. A person at
  that limit whose rules name occupations, and who chose no preferred
  occupation, would wait far too long in a market of 20,000 jobs. `reject` rules
  already had this problem, and relaxations now have it too.
- Where a module registers the gate, the count asks it once for each
  organization that has a job in the person's preferences, one after another and
  inside the count's transaction (ADR-0265). With a gate that reads the database
  for each answer, a development machine took about 2 to 3 ms per organization:
  about 0.2 seconds more for 100 organizations, and 2 seconds or more for 1,000.
  The number of jobs matters little beside that. The count holds one connection
  of the pool for that time. The search page and the two MCP reads pay the same
  for each organization. When one person's preferences can reach about 100
  organizations, look again at a gate that answers for many organizations in one
  question.
- The number can still be a little larger than what matching can draw from. It
  includes a job that alone accepts no one while its organization does, and the
  jobs of a company that the person refused, works for or already talks to.
- The over-read the ledger's `frame_matched` stage can carry (rejected jobs
  counted as supply) remains, by ADR-0167's design; the report's funnel is a
  different question from the market tile and is decided separately.

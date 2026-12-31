# 0130 — Market transparency discloses only anonymized floored order-statistic aggregates, the whole feature family is the EE module's, and the core holds only the two report insertion points

Status: Accepted (2026-07-27)

## Context

The analytics feature opens the first cross-organization market statistics — the
distribution of the annual salary published job postings advertise (`jobs`
with `published_at` in the window; each posting's upper bound, else its lower
bound, annualized the way matching compares it) and the proposal→reply rate
from the shipped report funnel — to both sides of the marketplace on the
reports surfaces. Two forces shape the
disclosure form, and both had to be fixed BEFORE data accumulates and
disclosure starts (a later retrofit is a user-visible walk-back):

- **Competition law.** Sharing compensation and behavioral statistics between
  competing employers is the classic information-exchange concern (the
  reference implementation this initiative studied shows per-company figures
  with names — the single most dangerous shape to copy before counsel
  verification). ADR-0093 fixes interim legal postures conservatively;
  market statistics fell outside its original six assumptions.
- **The license boundary.** The 2026-07-27 ruling (option B) placed
  the ENTIRE market-transparency feature family — the shared market-rate
  layer, the later comparison lens, and benchmark subscriptions — on the EE
  side of ADR-0037's advanced-analytics line.

## Decision

**Disclosure form.** Market statistics are disclosed ONLY as anonymized
aggregates that satisfy ALL of:

- (a) at least five contributing organizations;
- (b) at least twenty data points for a distribution;
- (c) data older than three months only, over a twelve-month window (a fixed
  lagged window — never current terms);
- (d) no single organization contributing more than a quarter of a
  distribution's points;
- (e) order statistics only (quartiles, medians — `percentile_disc`): sums
  and averages are never emitted, so a participant cannot reverse-derive
  another's values by subtracting its own contribution;
- (f) the reply-rate median only over organizations with at least five
  conversations opened in the window, and only when at least five such
  organizations remain.

A series below any floor returns `{suppressed: true}` and nothing else — no
partial figure, organization count, or point count leaks through the
suppressed arm (strict schemas make this structural). Organization-
identifiable competitive statistics (named mutual disclosure,
per-organization rankings) are never built. The module's contract test pins
the floors by value, so a change to them is a visible edit, never a silent
one; the read model computes LIVE (nothing materialized), so erasure reflects
on the next read; and every viewer — employer or candidate — receives the
identical snapshot from a viewer-independent read. The read records no
`disclosure_events` row and no impression: an aggregate is not a result set
(ADR-0072). This posture is recorded as ADR-0093's seventh working
assumption, with the counsel question added to the legal review — the expected
correction direction is relaxation (lowering floors), never rework of shipped
behavior.

**Placement across the license boundary.** The whole feature family — the
anonymized snapshot with its contract and its floors, the comparison lens
(an organization's own position against the market), the benchmark
subscriptions and their table, the weekly ping, the MCP mirror, and the
market asides on both the employer's and the candidate's report — is the EE
module's implementation. The AGPL core holds only the two insertion points:
`reportMarketAsidePoint` (`report.market-aside`) on the employer's report,
where the subscription toggle rides the report's intent slot, and
`reportsMarketAsidePoint` (`reports.market-aside`) on the candidate's report. Each point's data type is
module-owned JSON the core never reads into. The module reads the database
through `getDb()` and composes only the SQL windows the core's
`@matchwire/db` lends it (posting visibility, salary annualization). The
mirror's scope, the worker task, the notification kind and the table join the
core's registries at boot through the generic bundles (ADR-0131, ADR-0132).
In community both points are empty: the loaders emit no key, the pages render
no trace — no block, no suppressed line, no upsell (self-hosted deployments
are not advertised at) — and the database does no work, so a community
deployment is observationally identical to the feature not existing. The
vocabulary guard (`scripts/ee-vocabulary-guard.mjs`) keeps the market words
out of the core.

**Where the line runs.** The line between the core's reporting and the
module's advanced analytics is the crossing of organizations, not time. A
number an organization derives from its own activity alone — the per-posting
funnel, its trend, a period window, the band of its own candidate supply, and
on the candidate's side the count of postings matching their own conditions —
is the core's. A number aggregated across several organizations' activity
(the market rate), the comparison against it (the organization's own
position), and the subscription to and notification of its movement are
advanced analytics and the module's. A cohort or a period window never
crosses the line.

**No opt-out toggle.** Contribution to the aggregate is not
organization-toggleable: below the floors nothing is shown at all, and at or
above them no contribution is identifiable, so a toggle would govern an
unobservable difference while making the aggregate gameable (opt out, keep
reading). Revisiting this is a governance change that starts here.

## Alternatives considered

- **Named mutual disclosure (the reference implementation's form)** — the
  highest-information display, but identifiable current-terms exchange between
  competitors is the center of the information-exchange concern; rejected
  outright before counsel review.
- **Sums/averages with a floor but no dominance cap** — an average over a
  floor-passing set still lets a dominant contributor estimate the remainder
  by subtraction; order statistics plus the share cap resist exactly that.
- **Materialized aggregates (table + cron)** — adds ADR-0101 registration,
  erasure follow-up, and freshness management for volumes a live bounded
  aggregate handles; live reads keep erasure semantics automatic.
- **Core (AGPL) shared layer with EE reserved for the comparison lens** — the
  draft's proposal (option A); rejected by the Gate 1 ruling: the initiative is
  EE-labeled and ADR-0037's advanced-analytics line covers the whole family.
  The shared-marketplace-operation core line does NOT include market-rate
  disclosure.
- **Per-organization opt-out toggle** — governs an unobservable difference and
  makes the aggregate gameable; rejected (recorded above).

## Consequences

- Suppression is the healthy default at low liquidity — the surfaces stay
  dark (community: structurally absent; EE below floors: one quiet line)
  rather than showing untrustworthy or deanonymizable figures.
- The comparison lens, the benchmark subscriptions and the MCP mirror inherit
  this disclosure form: they may narrow what a viewer sees, never widen the
  granularity beyond these floors unless this ADR changes first.
- The legal review carries the added §4 question; the verified posture
  goes here in place (AGENTS.md §Conventions — this record is rewritten,
  never given a new number).

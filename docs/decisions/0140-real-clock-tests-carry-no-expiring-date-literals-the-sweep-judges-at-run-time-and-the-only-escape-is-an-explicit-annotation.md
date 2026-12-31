# 0140 — Real-clock tests carry no expiring date literals — the sweep judges at run time and the only escape is an explicit annotation

Status: Accepted (2026-08-01)

## Context

Integration tests run on the real clock against a real database. A fixed
calendar date that must be "in the future" for the test's semantics (an
interview slot's `startsAt`, a resume-at suppression) has a shelf life: the
moment the real clock passes it, fail-closed re-reads and expiry predicates
flip and every PR goes red at once — a whole-lane outage with no code change
(the same class as the month-rollover VRT breakage). Nothing
codified the discipline and no gate enforced it, so expired-date bombs kept
re-accumulating.

The same bomb has a second shape, with the fuse running the other way. A
writer seeds "today" as a fixed instant — the calendar day the line is
written — into a column that a reader cuts with a floor of `now − N days`
(a standing match card's `drawn_at` behind a seven-day floor). The
literal is in the past on the day it merges, so a future-only sweep says
nothing; N days later the seeded row falls out of the floor and the required
check goes red on every head of `main`. Measured over the tree at the time
of that outage: seventeen integration files carried a fixed `NOW`/`AT`, and
in fifteen of them the literal's calendar day was the commit's own day or
within four days of it — writers write today. The floors a test cannot
inject a clock into (SQL `now() − interval` and `Date.now()` reads) are
seven days at the longest; the longer floors (fourteen, thirty, ninety days)
all take `now` as an argument, so a test that injects the same fixed instant
into every reader is safe against them.

Whether a literal "requires the future", or "is read through a floor", is
not statically decidable — intent does not appear in the code. Prior art
constrains the solution: clocks are frozen on the test side only, never via
a product clock seam, and sweeps are explicit-markup + hard-error,
never heuristic rewrites (ADR-0101).

## Decision

A test that runs on the real clock must not contain a date literal that can
expire. Concretely, in the integration lane (`*.integration.test.ts` under
each app's `app/` and each package's `src/`) and the e2e lane (every `.ts`
under `apps/web-e2e/tests` and `apps/web-e2e/helpers` — Playwright specs and
their seed helpers drive a real server on the real clock; their fixed
2026-08-01/02 slot seeds expired the same day as the integration seeds, and they read the
same seven-day SQL floors):

- A date whose meaning is "in the future" is **derived from the run's clock**
  (shared helpers `futureSlotStart(daysAhead)` / `icsUtcStamp(date)` from
  `@matchwire/db/testing`); assertions derive from the same variable, never
  from a second literal.
- A test that needs a specific calendar day **freezes the clock**
  (`vi.setSystemTime` / `vi.useFakeTimers`) — such files are exempt as a
  whole. This escape exists in the integration lane only: an e2e spec drives
  a real server whose clock cannot be frozen from the test side, so the sweep
  ignores freeze markers there (the lane's escapes are relative derivation
  and the `clock-free` annotation).
- A stamp that is never compared to the real clock declares it with
  `// clock-free: <reason>` (reason mandatory) on the same or the immediately
  preceding line. A fixed `NOW` that the test hands to every reader as its
  clock is such a stamp — it is compared to the injected clock, not the real
  one — and its reason records the fact the writer checked: that every
  reader of the value takes it. The sweep never recognises injection on its
  own, and never per file: one failing file injected `now` in six places
  and left a seventh call reading the real clock.

The gate is `pnpm dates:check` (`scripts/check-test-date-literals.mjs`,
wired into `pnpm check` and CI): a regex sweep over string literals for
date shapes (ISO, partial year-month, RFC 5545 compact) whose parsed
calendar day is either **later than the run's current UTC day** or **within
fourteen days before it, the run day included**, failing hard with the three
fixes above and a different sentence for each of the two shapes. Fourteen is
the longest non-injectable floor (seven days) plus seven days for the
distance between writing the literal and the PR merging (measured zero to
four days, three in the seven-day floor failure): a date older than seven days cannot sit
inside any non-injectable floor on the day it is written, so past that age
the writer cannot be betting on one.

Judging at run time is what makes the gate durable: the judgment moves in
one direction only. A future literal already fails the PR that introduces it
(future-at-commit implies future-at-run), and a past literal never becomes a
violation later than the day it is written — the recent-past window admits
a literal only from the future side, where the PR was red already, and
releases it after fourteen days, so the violation set only shrinks as the
calendar advances. Green today is green tomorrow; the sweep itself carries
no time bomb and needs no baseline ratchet. Past-dated literals older than
the window stay legal: backdating past every non-injectable floor cannot
expire, and if a backdated value's semantics break, the test that covers it
breaks by itself. Inside the window a literal needs the declaration, or a clock the
test freezes or derives from.

## Alternatives considered

- **Ban all date literals (annotation required everywhere)** — time-independent
  and pure, but forces annotations or a frozen baseline onto the large
  majority of literals that are past or opaque and can never expire. The
  run-time judgment shrinks the violation set to what is actually dangerous;
  the fourteen-day window is the one slice of the past the ban is taken on.
  Rejected as a whole.
- **A wider or narrower window** — seven days is the longest non-injectable
  floor but not the width of the writer's habit: a PR that sits a week
  leaves the window before it merges. Thirty days would have cost twenty-seven
  files and 138 declarations on the day the rule was added (thirty-seven in
  one file) and would have caught two more of the seventeen fixed-`NOW`
  files, both copied from older tests and both already outside every
  non-injectable floor when written. Ninety days (the longest injectable
  floor) reaches 103 files and 471 lines — the ban-everything burden under
  another name. Rejected.
- **Recognise injection per file (a `now: NOW` argument anywhere in the file
  exempts its literals)** — one file injected `now` in six places.
  The remaining describe used the real clock and failed. A per-file
  exemption waves through exactly the shape that happened. Making the writer
  declare the value and check its readers is the rule's purpose. Rejected.
- **Make the product's readers take a clock so tests can inject one
  everywhere** — creates the product clock seam rejected when fixing
  time-dependent visual tests, and cannot
  reach a SQL `now()` floor at all. Rejected.
- **Judge at commit time (pre-commit / changed-line lint)** — never re-scans
  the existing tree, so bombs planted before the gate existed stay invisible
  until they detonate. Whole-tree scan on every CI run, judged at run time,
  catches them the day they become dangerous at the latest. Rejected.
- **Include the unit lane** — unit tests carry hundreds of future-shaped
  literals that are opaque schema-contract values with no expiry semantics;
  the false-positive load would break the gate's credibility. The integration
  lane is where the real clock and the real database meet; widen later by
  revising this ADR if needed. Rejected. (The e2e lane WAS widened into scope
  by exactly this revision path when its own 2026-08-01 literals detonated —
  it shares the integration lane's real-clock/real-database exposure, and its
  scan of the current tree carries zero opaque-literal false positives. A
  numeric `Date.UTC` is out of a string sweep's reach by construction, so the
  VRT seed carries none: the candidate's proposed interviews are derived from
  the run day — eleven and twelve days after it — and a helper test reading
  the seed file pins the lines that carry them from the day's anchor to the
  database. A fixed future date was once held to be the only deterministic
  render there; it is not one, because the date arrives. A date that follows
  the run day holds a screenshot still together with a mask over the printed
  date and a reserved box wherever its glyph count would change the layout —
  ADR-0194's registry enumerates those faces. What stays date-dependent in
  that seed: the print under a mask, which gains a year when a run-relative
  date lands in the year after the run day's — a face whose box is not
  reserved moves then — and the year-anchored instants (20–22 January of the
  run's year), which lie ahead of the run day in the first three weeks of a
  year.)
- **AST-based detection** — precision is not the bottleneck; date-shaped
  string literals plus an explicit escape annotation cover the failure class
  with a fraction of the machinery (same stance as the other guard sweeps).
  Rejected.

## Consequences

- An expiring date literal fails its own PR immediately instead of failing
  every PR later; lane-wide red days from calendar rollover disappear for
  this class — in both directions, a literal that expires and a literal that
  ages out of a floor.
- Writing integration tests around future dates requires the shared helpers
  or an explicit declaration, and writing "today" as a fixed instant requires
  the declaration or a frozen clock — slightly more ceremony, but the
  ceremony is exactly the documentation of clock intent that was previously
  implicit. On the day the window was added the tree needed twenty-two
  declarations across eleven files, every one a fixed `NOW` every reader
  already took, or an order-only instant no floor reads.
- A literal older than the window placed under a long injectable floor with
  the injection forgotten is the residual hole: a fifteen-day-old fixed date
  in a ninety-day column stays green until it falls out seventy-five days
  later. Whether a value is read through a floor is the reader's intent, and
  a string sweep cannot see it; the window covers the floors a test cannot
  inject into, and the declaration's reason is where the rest is checked.
- The sweep only reads single-line string segments; a date buried in a
  multi-line template literal body escapes it. The dangerous shapes
  (`new Date("…")` seeds, ICS assertion lines) are single-line in practice.
- `clock-free` annotations are trusted, not verified — a wrong annotation is
  a review concern, the same trust model as every other explicit-markup
  sweep.

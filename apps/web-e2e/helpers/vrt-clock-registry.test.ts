import { strict as assert } from "node:assert";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { formatSlotLabel, formatZonedShortDate } from "../../web/app/lib/zoned-time.ts";
import {
  CLOCK_DERIVED_SURFACES,
  type ClockRect,
  isRectCovered,
  paintsPixels,
  registryIdentity,
  YEARLESS_MONTH_DAY,
  YEARLESS_PLANTED_DATE,
  YEARLESS_PAINT_LEDGER,
  yearlessLedgerIdentity,
} from "./vrt-clock-registry.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_APP = resolve(HERE, "../../web/app");
const EN_LOCALES = join(WEB_APP, "locales/en");

const rect = (x: number, y: number, width: number, height: number): ClockRect => ({
  x,
  y,
  width,
  height,
});

// ---- product-source and locale corpora, gathered by walking -----------------
// Completeness belongs to a directory walk, never to a grep: a grep can only
// answer about the paths it was pointed at, and every one of these assertions
// is an existence claim over the whole surface.

function walk(dir: string, keep: (file: string) => boolean): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) found.push(...walk(full, keep));
    else if (keep(entry)) found.push(full);
  }
  return found;
}

// PRODUCT source only. A unit test spelling a testid is not the product
// spelling it, and the difference is not academic: renaming
// `interview-collecting-line` in the component while a route test kept the old
// string left the assertion below green over a selector that matched nothing.
const isTestFile = (file: string): boolean => /\.test\.tsx?$/.test(file);

function isProductSourceFile(f: string) {
  return (f.endsWith(".tsx") || f.endsWith(".ts")) && !isTestFile(f);
}

const SOURCE_FILES = walk(WEB_APP, (f) => isProductSourceFile(f));
const SOURCE_TEXT = SOURCE_FILES.map((f) => readFileSync(f, "utf8")).join("\n");

const LOCALE_FILES = walk(EN_LOCALES, (f) => f.endsWith(".json"));

function stringLeaves(value: unknown, into: string[]): string[] {
  if (typeof value === "string") into.push(value);
  else if (value !== null && typeof value === "object")
    for (const nested of Object.values(value)) stringLeaves(nested, into);
  return into;
}

const EN_COPY: string[] = LOCALE_FILES.flatMap((f) =>
  stringLeaves(JSON.parse(readFileSync(f, "utf8")), []),
);

/** The one locale file whose keys this suite reasons about by name. */
const STAFF_DECISIONS = JSON.parse(
  readFileSync(join(EN_LOCALES, "staffDecisions.json"), "utf8"),
) as { card: Record<string, string> };

/** The job list's origin chip copy (D-066) — the second filtered row reasons about these two keys. */
const JOBS_ROOM_PEOPLE = (
  JSON.parse(readFileSync(join(EN_LOCALES, "jobs.json"), "utf8")) as {
    room: { people: Record<string, string> };
  }
).room.people;

test("the corpora these assertions read are non-empty and real", () => {
  // Every existence check below is `haystack.includes(needle)`, which passes
  // just as happily over an empty haystack. These pins are the only
  // thing standing between a mis-resolved path and a suite that proves
  // nothing at all — so they assert CONTENT, not merely a count.
  assert.ok(SOURCE_FILES.length > 300, `walked ${SOURCE_FILES.length} product files`);
  assert.ok(
    !SOURCE_FILES.some(isTestFile),
    "the product corpus must not contain test files — they spell testids the product may have dropped",
  );
  assert.ok(
    SOURCE_TEXT.includes('data-testid="decision-waiting-line"'),
    "the source walk did not reach employer-decision-card.tsx",
  );
  assert.ok(LOCALE_FILES.length > 20, `walked ${LOCALE_FILES.length} en locale files`);
  assert.ok(
    EN_COPY.some((line) => line.includes("days since the")),
    "the locale walk produced no copy containing the clock-leg wording",
  );
});

// ---- the registry's identity ------------------------------------------------

test("every registered (derivation, selector) pair is pinned by identity", () => {
  // A pin on the derivation set alone could not see a selector being dropped from a
  // derivation that keeps its other rows.
  assert.deepEqual(registryIdentity(), [
    '2FA activation time remaining (expiresAt − now)|[data-testid="security-2fa-code-remaining"]',
    'SMS challenge time remaining (expiresAt − now)|[data-testid="signin-sms-remaining"]',
    'absolute date from a relative seed (application time)|[data-testid="engagement-applied-at"]',
    'absolute date from a relative seed (decline cluster window)|[data-testid="tell-draft-source"]',
    'absolute date from a relative seed (last activity)|[data-testid^="job-last-move-"]',
    'absolute date from a relative seed (slot label)|[data-testid="decision-calendar-agreed"]',
    'absolute date from a relative seed (slot label)|[data-testid^="decision-card-schedule-"]',
    'absolute date from a relative seed (slot label)|[data-testid^="decision-schedule-confirm-"]',
    'absolute dates of events relative to the run date (active room timeline)|[data-testid="engagement-timeline"] > li',
    'absolute dates of interview options relative to the run date (candidate world)|[data-testid^="decision-slot-choose-"]',
    'absolute dates of interview options relative to the run date (candidate world)|[data-testid^="match-row-slot-"] > dd',
    'absolute dates of interview options relative to the run date (candidate world)|[data-testid^="match-row-slot-"] > dt',
    'absolute draw time (matched candidate card origin chip)|[data-testid^="decision-card-matched-"][data-testid$="-origin"]',
    'absolute draw time (matched job room origin chip)|[data-testid^="room-people-origin-"]:not(.bg-ink-tint)',
    'absolute proposal time (matched job card proposal chip)|[data-testid^="decision-card-match-"][data-testid$="-proposal"]',
    'current date (start of the three-day table)|[data-testid="availability-prev"]:enabled:not([data-testid="decision-calendar-panel"] *)',
    'daysSince (home board waiting rows)|[data-testid^="home-board-decision-wait-"]',
    'deriveReportBuckets|[data-testid="report-events"]',
    'deriveReportBuckets|[data-testid="report-trend-start"]',
    'deriveReportBuckets|[data-testid="report-window-range"]',
    'deriveReportBuckets|[data-testid="reports-events"]',
    'expires_at <= now() (expired invitation badge)|[data-testid^="org-invite-expired-"]',
    'externalPublication.validThrough (absolute deadline for the published job)|[data-testid="external-valid-through-stored"]',
    'externalPublication.validThrough (absolute deadline for the published job)|[data-testid="public-job-valid-through"]',
    'fixed seed date (omit the current year)|[data-testid="decision-card-waiting-since"]',
    'fixed seed date (omit the current year)|[data-testid="thread-slots"] > li > [data-testid^="thread-slot-"]:first-child',
    'fixed seed date (omit the current year)|[data-testid^="sys-slot-"]',
    'interestAgoLabel|[data-testid^="interest-verb-"]',
    'jobBoardStallDays|[data-testid^="home-board-stall-"]',
    'job_versions.created_at (absolute date of the last change to job terms)|[data-testid="public-job-posting-updated-at"]',
    'permissionStatus === expired (publication paused after the deadline)|[data-testid="external-publication-expired"]',
    'phone verification time remaining (expiresAt − now)|[data-testid="phone-code-remaining"]',
    'seed timestamp (invitation and expiration dates)|[data-testid="org-invites-list"] > tr > td > span:not([data-testid])',
    'seed timestamp (privacy record)|[data-testid="privacy-history-list"] > li',
    'seed timestamp (privacy record)|[data-testid="privacy-record-latest"] > li',
    'sharingEndDate (post-closure page and room)|[data-testid="conversation-share-ends"]',
    'sharingEndDate (post-closure page and room)|[data-testid="engagement-share-ends"]',
    'sharingEndDaysLeft (grace period row 2)|[data-testid^="shared-grace-"]',
    'suggestion window|[data-testid="report-ask-source"]',
    'suggestion window|[data-testid^="decision-card-fact-"][data-testid$="-source"]',
    'tenureText|[data-testid^="work-group-"][data-testid$="-tenure"]',
    'waitingDaysOf|[data-testid="decision-advance-brief"]',
    'waitingDaysOf|[data-testid="decision-waiting-line"]',
    'waitingDaysOf|[data-testid="interview-collecting-line"]',
    'weekNumbersForJobs|[data-testid^="job-match-interested-"]',
    'weekNumbersForJobs|[data-testid^="job-match-replies-"]',
    'weekStartOf|[data-testid="availability-day-heads"]',
    'weekStartOf|[data-testid="availability-week-range"]',
    'weekStartOf|[data-testid="decision-calendar-head"]',
  ]);
});

// ---- every row can answer for itself ----------------------------------------

test("every row's `why` names a clock granularity", () => {
  // R2's admission rule: a row whose granularity and boundary cannot be
  // written down is not understood well enough to be registered, and an
  // unwritable `why` is how a row becomes decoration.
  for (const row of CLOCK_DERIVED_SURFACES) {
    assert.ok(row.why.trim().length > 0, `${row.selector}: empty why`);
    // The phone verification countdown introduced seconds as the first
    // registered render that updates every second. Years entered the registry with
    // fixed seed instants a year-omitting format prints: they move once, on
    // 1 January.
    assert.ok(
      /\b(?:second|day|week|month|year)\b/.test(row.why),
      `${row.selector}: why names no granularity — ${row.why}`,
    );
  }
});

/**
 * Testids the product NEVER spells as a literal because a runtime value sits in
 * the middle. Keys are pinned by identity below, so this cannot quietly grow
 * into the escape hatch that makes the assertion meaningless; each value is the
 * set of parts that DO exist, and every one of them is required.
 */
const COMPOSED_AT_RUNTIME: Record<string, readonly string[]> = {
  // decision-card.tsx and employer-decision-card.tsx emit
  // `decision-card-${decision.kind}-${decision.ref}`, and "schedule" is a kind
  // (employer-decisions.server.ts). Assert the composition site and the
  // kind, since the concatenation only exists at runtime.
  "decision-card-schedule-": ["data-testid={`decision-card-${", '"schedule"'],
  // The host supplies the prefix and the enrollment component appends the countdown suffix.
  "security-2fa-code-remaining": [
    "testId={`${testIdPrefix}-code-remaining`}",
    'testIdPrefix="security-2fa"',
  ],
  // match-list.tsx stamps `match-row-${row.key}` and the candidate's slot
  // comparison keys its rows `slot-${slot.slotId}` (candidate-context.tsx).
  "match-row-slot-": ["data-testid={`match-row-${row.key}`}", "key: `slot-${slot.slotId}`"],
  // message-thread.tsx stamps every record row `sys-${segment.event.id}`, and
  // the two events a confirmed interview leaves carry the ids
  // `slot-confirmed-${slot.id}` and `slot-cancelled-${slot.id}`.
  "sys-slot-": [
    "testId={`sys-${segment.event.id}`}",
    "id: `slot-confirmed-${slot.id}`",
    "id: `slot-cancelled-${slot.id}`",
  ],
};

/**
 * Assert that the product spells every `data-testid` fragment of `selector`,
 * and return how many fragments were read.
 *
 * Matched BY OPERATOR, not by substring. A bare `includes` cannot tell
 * `decision-calendar-head` from a rename to `decision-calendar-headline`:
 * the substring survives, the exact-match selector dies, and the mask it
 * feeds goes silently dead. The operator is the thing that decides what
 * "spells it" means, so the check has to read it.
 */
function assertSpelled(selector: string): number {
  let checked = 0;
  for (const [, operator, fragment] of selector.matchAll(/\[data-testid([\^$]?)="([^"]+)"\]/g)) {
    const parts = COMPOSED_AT_RUNTIME[fragment as string];
    if (parts !== undefined) {
      for (const part of parts) {
        assert.ok(
          SOURCE_TEXT.includes(part),
          `${selector}: "${fragment}" is composed at runtime, but no product source spells its part "${part}"`,
        );
      }
    } else if (operator === "") {
      assert.ok(
        SOURCE_TEXT.includes(`data-testid="${fragment}"`),
        `${selector}: no product source spells data-testid="${fragment}"`,
      );
    } else if (operator === "^") {
      // A prefix is always built in a template literal — either straight
      // into the attribute or through a testId variable.
      assert.ok(
        SOURCE_TEXT.includes(`\`${fragment}`),
        `${selector}: no product source opens a template literal with "${fragment}"`,
      );
    } else {
      assert.ok(
        SOURCE_TEXT.includes(`${fragment}\``),
        `${selector}: no product source closes a template literal with "${fragment}"`,
      );
    }
    checked += 1;
  }
  return checked;
}

test("every registered selector names a testid the product actually spells", () => {
  // The failure this forbids is a selector assembled by GUESS from a family
  // that looks derivable — the shape that survives a reading precisely
  // because it looks derived. Nothing runs a selector string, so
  // this runs it against the product source (`assertSpelled`).
  let checked = 0;
  for (const row of CLOCK_DERIVED_SURFACES) checked += assertSpelled(row.selector);
  // The loop above is `for … for …`: a selector the regex failed to parse
  // contributes zero fragments and passes in total silence. This is the only
  // thing between that and a vacuous green.
  assert.equal(checked, 55, "every selector must contribute at least one parsed fragment");
  // And the runtime-composed exception list is a set, pinned as one.
  assert.deepEqual(Object.keys(COMPOSED_AT_RUNTIME), [
    "decision-card-schedule-",
    "security-2fa-code-remaining",
    "match-row-slot-",
    "sys-slot-",
  ]);
});

// ---- `onlyWhen` must FIRE, and must NOT fire on the leg it exists to spare ---

test("every `onlyWhen` matches copy that really ships", () => {
  const filtered = CLOCK_DERIVED_SURFACES.filter((row) => row.onlyWhen !== undefined);
  // A filter matching no tests cannot demonstrate coverage.
  assert.deepEqual(
    filtered.map((row) => row.selector),
    [
      '[data-testid="decision-advance-brief"]',
      '[data-testid^="room-people-origin-"]:not(.bg-ink-tint)',
    ],
  );
  for (const row of filtered) {
    const onlyWhen = row.onlyWhen as RegExp;
    assert.ok(
      EN_COPY.some((line) => onlyWhen.test(line)),
      `${row.selector}: ${onlyWhen} matches no en copy in the shipped catalogs`,
    );
  }
});

test("decision-advance-brief's filter separates the clock legs from the fixed leg", () => {
  // The load-bearing case, and the reason the third field exists at all:
  // employer-decision-card.tsx prints ONE testid from two JSX returns. The
  // clock return picks between two copy keys that both count days from
  // `waitingDaysOf`; the other return is fixed copy that is on camera in
  // page-decisions-panel-*.png. A filter that fired on both returns would demand
  // a mask over copy under test.
  const row = CLOCK_DERIVED_SURFACES.find(
    (candidate) => candidate.selector === '[data-testid="decision-advance-brief"]',
  );
  assert.ok(row?.onlyWhen, "decision-advance-brief must carry a filter");
  const onlyWhen = row.onlyWhen as RegExp;

  for (const key of ["advanceOfferedBrief", "advanceAcceptedBrief"]) {
    const copy = STAFF_DECISIONS.card[key];
    assert.ok(typeof copy === "string" && copy.length > 0, `card.${key} is missing`);
    assert.ok(onlyWhen.test(copy), `card.${key} must match ${onlyWhen}: ${copy}`);
  }

  const fixed = STAFF_DECISIONS.card.advanceBrief;
  assert.ok(typeof fixed === "string" && fixed.length > 0, "card.advanceBrief is missing");
  assert.ok(
    !onlyWhen.test(fixed),
    `card.advanceBrief must NOT match ${onlyWhen} — masking it would destroy copy under test: ${fixed}`,
  );
  // And the leg really is the one shipped in the baseline, not a lookalike.
  assert.ok(fixed.includes("{from}") && fixed.includes("{next}"), fixed);
});

test("room-people-origin's filter separates the matched leg (a run-relative card row) from the fixed interested leg", () => {
  // pair-origin-chip.tsx prints ONE testid prefix from two copy keys: the
  // matched leg prints the card row's `drawn_at`, which the seed sets to the
  // day before its run; the expressed_interest leg prints the seed's fixed interested instant and is
  // on camera in page-job-room-*.png. A filter firing on both would mask the
  // fixed date — copy under test.
  const row = CLOCK_DERIVED_SURFACES.find(
    (candidate) => candidate.selector === '[data-testid^="room-people-origin-"]:not(.bg-ink-tint)',
  );
  assert.ok(row?.onlyWhen, "room-people-origin must carry a filter");
  const onlyWhen = row.onlyWhen as RegExp;
  const matched = JOBS_ROOM_PEOPLE.originMatched;
  const interested = JOBS_ROOM_PEOPLE.originInterested;
  assert.ok(typeof matched === "string" && matched.includes("{date}"), "room.people.originMatched");
  assert.ok(
    typeof interested === "string" && interested.includes("{date}"),
    "room.people.originInterested",
  );
  assert.ok(onlyWhen.test(matched), `room.people.originMatched must match ${onlyWhen}: ${matched}`);
  assert.ok(
    !onlyWhen.test(interested),
    `room.people.originInterested must NOT match ${onlyWhen} — masking it would destroy copy under test: ${interested}`,
  );
});

// ---- the containment predicate ---------------------------------------------

test("containment: the six cases the coverage check turns on", () => {
  const mask = rect(10, 10, 100, 20);

  // 1. exact — a mask on the element itself
  assert.equal(isRectCovered(rect(10, 10, 100, 20), [mask]), true);
  // 2. strictly inside — a mask on an ancestor block
  assert.equal(isRectCovered(rect(20, 12, 40, 10), [mask]), true);
  // 3. partial overlap — half the drifting text is on camera
  assert.equal(isRectCovered(rect(80, 10, 100, 20), [mask]), false);
  // 4. adjacent, touching but not overlapping
  assert.equal(isRectCovered(rect(110, 10, 20, 20), [mask]), false);
  // 5. zero size — contained mathematically, but paints nothing either way
  assert.equal(isRectCovered(rect(50, 15, 0, 0), [mask]), true);
  assert.equal(paintsPixels(rect(50, 15, 0, 0)), false);
  assert.equal(paintsPixels(rect(50, 15, 100, 0)), false);
  assert.equal(paintsPixels(rect(50, 15, 1, 1)), true);
  // 6. covered by the UNION of two masks but by neither alone — REPORTED.
  //    This is the specification, not a limitation: two abutting masks leave
  //    a seam, and drifting text crossing that seam is visible in the shot.
  const left = rect(0, 10, 60, 20);
  const right = rect(60, 10, 60, 20);
  assert.equal(isRectCovered(rect(10, 10, 100, 20), [left, right]), false);
  assert.equal(isRectCovered(rect(10, 10, 40, 20), [left, right]), true);
});

test("containment: no mask at all covers nothing", () => {
  // `Array.prototype.some` over an empty array is false — the direction that
  // makes an unmasked entry RED rather than vacuously green. An entry with
  // `masks: () => []` is the single most common state in the spec file, so
  // this is the arm the whole instrument rests on.
  assert.equal(isRectCovered(rect(10, 10, 100, 20), []), false);
});

test("containment: no slack — a fraction of a pixel of overhang is reported", () => {
  const mask = rect(10, 10, 100, 20);
  // Exact agreement is the normal case: a mask on the element itself reads the
  // same box the hit does.
  assert.equal(isRectCovered(rect(10, 10, 100, 20), [mask]), true);
  // Any overhang at all is reported, in each of the four directions. The lane
  // this feeds runs at maxDiffPixels: 0, so a sliver of drifting antialiased
  // text outside the paint is a red shot — calling it covered would be the
  // instrument lying in the one direction that costs a baseline.
  assert.equal(isRectCovered(rect(10, 10, 100.2, 20), [mask]), false);
  assert.equal(isRectCovered(rect(10, 10, 100, 20.2), [mask]), false);
  assert.equal(isRectCovered(rect(9.8, 10, 100, 20), [mask]), false);
  assert.equal(isRectCovered(rect(10, 9.8, 100, 20), [mask]), false);
});

const SEED_FILE = join(HERE, "vrt-seed.ts");

/** The month/day of every `vrtClockYearInstant("MM-DDT…")` call in the seed, as the formats print it. */
function seedClockYearMonthDays(): string[] {
  const source = ts.createSourceFile(
    SEED_FILE,
    readFileSync(SEED_FILE, "utf8"),
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "vrtClockYearInstant"
    ) {
      const [first] = node.arguments;
      assert.ok(
        first !== undefined && ts.isStringLiteral(first),
        "vrtClockYearInstant is called with something other than a string literal — this reading cannot follow it",
      );
      const parsed = /^(\d{2})-(\d{2})T/.exec(first.text);
      assert.ok(parsed, `unreadable anchor ${first.text}`);
      found.push(`${Number(parsed[1])}/${Number(parsed[2])}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

test("the year-less paint ledger is pinned by identity", () => {
  // Every row lets one more string through the shooter's reading unmasked, so
  // a row is added here in the same commit, where a reviewer sees it.
  assert.deepEqual(yearlessLedgerIdentity(), [
    'clock-year-date|[data-testid="candidate-intent-chip"]|1/20',
    'clock-year-date|[data-testid^="member-added-"]|1/21,1/22',
    'count|[data-testid="decision-evaluation-progress"]',
    'count|[data-testid="panel-position"]',
    'count|[data-testid="request-progress"]',
    'count|[data-testid="slide-over-flow-position"]',
    'count|[data-testid="tell-state"]',
    'count|[data-testid^="request-progress-"]',
  ]);
  for (const row of YEARLESS_PAINT_LEDGER) {
    assert.ok(row.why.trim().length > 0, `${row.selector}: empty why`);
  }
});

test("every ledger selector names a testid the product actually spells", () => {
  let checked = 0;
  for (const row of YEARLESS_PAINT_LEDGER) checked += assertSpelled(row.selector);
  assert.equal(checked, 8, "every ledger selector must contribute one parsed fragment");
});

test("a ledger date is a date the seed pins to the clock's year", () => {
  // The row's claim is that its string holds still across 1 January. That is
  // true only of an instant written with vrtClockYearInstant, so the dates a
  // row lists are read against the seed's own calls: a date the seed pins
  // nowhere cannot be listed. The reach stops there — this reads the set of
  // pinned dates, not which call feeds which element, so a fixed instant on
  // a month/day that is also pinned elsewhere passes (vrt-seed.test.ts pins
  // the anchored columns by name).
  const pinned = seedClockYearMonthDays();
  assert.deepEqual([...new Set(pinned)].sort(), ["1/20", "1/21", "1/22"]);
  const dated = YEARLESS_PAINT_LEDGER.filter((row) => row.kind === "clock-year-date");
  assert.deepEqual(
    dated.map((row) => row.selector),
    ['[data-testid="candidate-intent-chip"]', '[data-testid^="member-added-"]'],
  );
  for (const row of dated) {
    assert.ok(row.monthDays.length > 0, `${row.selector}: lists no date`);
    for (const monthDay of row.monthDays) {
      assert.ok(
        pinned.includes(monthDay),
        `${row.selector}: ${monthDay} is not a vrtClockYearInstant in vrt-seed.ts`,
      );
      // A listed date the reading's own pattern cannot match would allow nothing.
      assert.deepEqual(monthDay.match(YEARLESS_MONTH_DAY), [monthDay]);
    }
  }
});

test("no selector stands on both lists", () => {
  // A registry row says "this moves, mask it"; a ledger row says "this holds
  // still, leave it on camera". One element cannot be both.
  const registered = new Set(CLOCK_DERIVED_SURFACES.map((row) => row.selector));
  const both = YEARLESS_PAINT_LEDGER.map((row) => row.selector).filter((selector) =>
    registered.has(selector),
  );
  assert.deepEqual(both, []);
  // The comparison is not blind: a registry selector is found when planted.
  assert.ok(registered.has('[data-testid="decision-card-waiting-since"]'));
});

// ---- the shape the reading looks for ----------------------------------------

test("Tokyo midnight adds the year to both English labels", () => {
  const zone = "Asia/Tokyo";
  // clock-free: both formatters receive an explicit comparison instant.
  const at = new Date("2028-12-31T14:59:00Z");
  const jan = new Date(at.getTime() + 60_000);
  for (const [now, date] of [
    [at, "12/31"],
    [jan, "12/31/2028"],
  ] as const) {
    assert.equal(formatZonedShortDate(at, zone, "en-US", now), date);
    assert.equal(formatSlotLabel(at, null, zone, "en-US", "–", now), `${date}(Sun)23:59`);
  }
});

const matchesOf = (text: string): string[] => text.match(YEARLESS_MONTH_DAY) ?? [];

test("every day of a year, as the year-omitting formats print it, is a year-less month/day — and never once the year is on it", () => {
  // The two formats, restated from apps/web/app/lib/zoned-time.ts in the
  // locale and zone the lane shoots: month/day alone inside the viewer's year,
  // the year at the end outside it. A leap year, so 2/29 is read too.
  const short = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    month: "numeric",
    day: "numeric",
  });
  const withYear = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  const slotParts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  });
  let days = 0;
  for (
    let at = Date.parse("2024-01-01T12:00:00+09:00");
    at < Date.parse("2025-01-01T00:00:00+09:00");
    at += 86_400_000
  ) {
    const instant = new Date(at);
    const sameYear = short.format(instant);
    assert.deepEqual(matchesOf(sameYear), [sameYear], `${sameYear} is not read`);
    assert.deepEqual(matchesOf(`${sameYear}(Wed)12:00〜13:00`), [sameYear]);
    assert.deepEqual(matchesOf(withYear.format(instant)), [], withYear.format(instant));
    // formatSlotLabel's own join of the year-carrying parts: "1/1/2024(Mon)".
    const joined = slotParts
      .formatToParts(instant)
      .filter((part) => part.type === "year" || part.type === "month" || part.type === "day")
      .map((part) => part.value)
      .join("/");
    assert.deepEqual(matchesOf(`${joined}(Wed)12:00`), [], joined);
    days += 1;
  }
  assert.equal(days, 366);
});

test("the planted date is the year-carrying shape both formats print, at its longest, and is not read again", () => {
  // clock-free: formatted only, never compared with the clock
  const instant = new Date("2028-12-28T12:00:00+09:00");
  const withYear = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "numeric",
    day: "numeric",
  });
  assert.equal(withYear.format(instant), YEARLESS_PLANTED_DATE);
  // formatSlotLabel's own join of the year-carrying parts.
  const joined = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Tokyo",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    weekday: "short",
  })
    .formatToParts(instant)
    .filter((part) => part.type === "year" || part.type === "month" || part.type === "day")
    .map((part) => part.value)
    .join("/");
  assert.equal(joined, YEARLESS_PLANTED_DATE);
  // Two digits in the month and in the day: no date either format prints is longer.
  assert.match(YEARLESS_PLANTED_DATE, /^\d{2}\/\d{2}\/\d{4}$/);
  // Planted text is not a year-less month/day, so a second pass finds nothing to plant.
  assert.deepEqual(matchesOf(YEARLESS_PLANTED_DATE), []);
  assert.deepEqual(matchesOf(`${YEARLESS_PLANTED_DATE}(木)12:00〜13:00`), []);
});

test("the shape's edges: what is a year-less month/day and what is not", () => {
  assert.deepEqual(matchesOf("10/26〜11/22"), ["10/26", "11/22"]);
  assert.deepEqual(matchesOf("Continue（1/20）"), ["1/20"]);
  assert.deepEqual(matchesOf("Interview feedback: 1/3 received"), ["1/3"]);
  assert.deepEqual(matchesOf("2026/1/17"), []);
  assert.deepEqual(matchesOf("1/17/2026"), []);
  assert.deepEqual(matchesOf("13/1 0/5 1/32 1/0"), []);
  assert.deepEqual(matchesOf("01/02"), []);
  assert.deepEqual(matchesOf("12:00〜13:00 3 items"), []);
});

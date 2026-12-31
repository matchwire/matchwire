import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { vrtClockYearInstant, vrtZonedYear } from "./vrt-clock.ts";

/**
 * Fixture-shape contracts for the VRT seed, pinned here rather than in a VRT
 * spec because the visual lane runs on PRs but its baselines only move when a
 * human harvests them — a fixture that quietly stopped covering what it was
 * built to cover would ship as a baseline diff nobody could read as a loss.
 * Sibling of `vrt-font-contract.test.ts`, same posture: read the tracked file,
 * assert the property, no browser and no database.
 */

const SEED_FILE = join(dirname(fileURLToPath(import.meta.url)), "vrt-seed.ts");

/** Both fictional companies' `intro` open with this heading, by design. */
const HEADING = "About us";

/** The seeder that opens the `/search/:jobId` world; everything before it is the staff world. */
const SEARCH_WORLD = "export async function seedVrtSearchWorld";

test("the two company intros keep their Markdown heading asymmetry", () => {
  const seed = readFileSync(SEED_FILE, "utf8");

  // The shared Markdown renderer resolves `### ` headings and nothing above
  // them, so these two intros cover both sides of that boundary: the
  // `/company` one renders its prefix as LITERAL text, the `/search/:jobId`
  // one renders as a real heading. Flatten either onto the other and the
  // literal-render coverage disappears inside a baseline diff that looks like
  // an ordinary copy change.
  assert.equal(seed.split(HEADING).length - 1, 2, "expected exactly two company intros");

  // Split at the second seeder rather than trusting file order, so a swap of
  // the two prefixes cannot pass by staying in the same relative positions.
  const boundary = seed.indexOf(SEARCH_WORLD);
  assert.notEqual(boundary, -1, `${SEARCH_WORLD} is gone — this pin is reading the wrong file`);
  const staffWorld = seed.slice(0, boundary);
  const searchWorld = seed.slice(boundary);

  // `"## ` cannot match inside `"### `, so each assertion excludes the other
  // prefix on its own; the negative pairs make the exclusion explicit.
  assert.ok(staffWorld.includes(`"## ${HEADING}`), "the /company intro lost its literal `## `");
  assert.ok(!staffWorld.includes(`"### ${HEADING}`));
  assert.ok(
    searchWorld.includes(`"### ${HEADING}`),
    "the /search/:jobId intro lost its rendered `### `",
  );
  assert.ok(!searchWorld.includes(`"## ${HEADING}`));
});

/**
 * The year-anchored seed instants (the columns whose surfaces abbreviate a
 * same-year date to month/day). Two pins, because either alone is silent
 * about the other: the behaviour one says the anchor keeps that abbreviation
 * on in any calendar year, the scan one says the seed actually uses it.
 *
 * The scan pin's reach is these five COLUMNS and not the family: it is a
 * snapshot of known sites, so a NEW column seeded with a hard-coded year is
 * outside it and stays green. Banning the family is not available here —
 * the seed carries dozens of other fixed literals feeding always-with-year
 * formats, so the ban would need the same hand-kept list it is trying to
 * replace.
 */

/**
 * One row per anchored column: the month/day/time it carries, the date its
 * surface prints, and how many times the hard-year spelling legitimately
 * survives ELSEWHERE in the seed. `stillFixed` is a count rather than a ban
 * because two out-of-scope chapters reuse these stamps on surfaces that
 * always print the year — two interview evaluation requests rendered to the
 * minute, and one saved-interest row rendered with `dateStyle: "medium"`.
 * Neither format has a same-year branch to flip, so both stay fixed on
 * purpose. Counting still catches a restoration here: an anchored site
 * coming back would push the number up.
 */
const ANCHORED: ReadonlyArray<{
  monthDayTime: string;
  printsAs: string;
  stillFixed: number;
}> = [
  { monthDayTime: "01-20T10:00:00+09:00", printsAs: "1/20", stillFixed: 1 },
  { monthDayTime: "01-21T09:00:00+09:00", printsAs: "1/21", stillFixed: 0 },
  { monthDayTime: "01-21T09:05:00+09:00", printsAs: "1/21", stillFixed: 0 },
  { monthDayTime: "01-22T09:00:00+09:00", printsAs: "1/22", stillFixed: 2 },
  { monthDayTime: "01-22T10:00:00+09:00", printsAs: "1/22", stillFixed: 0 },
];

/** The zone used for date calculations. The test checks it against each project's settings. */
const VRT_TIME_ZONE = "Asia/Tokyo";

// Deliberately `Intl` in the display zone rather than the seed's fixed +9h
// arithmetic: that is what the rendered surfaces do, so the two agreeing is a
// fact about the zone and not a restatement of the anchor's own definition.
const tokyoYear = (instant: Date): number =>
  Number(
    new Intl.DateTimeFormat("en", { timeZone: VRT_TIME_ZONE, year: "numeric" }).format(instant),
  );
const tokyoMonthDay = (instant: Date): string =>
  new Intl.DateTimeFormat("en-US", {
    timeZone: VRT_TIME_ZONE,
    month: "numeric",
    day: "numeric",
  }).format(instant);

test("the shots are taken in the zone this file anchors against", () => {
  // Read by value in a child: importing the config patches this process's
  // http Agent (`releaseIdleSocketsBeforeTheServerCloses`). Each project's
  // `use` lands over the top-level one, so the zone a shot is taken in is
  // the merge of the two.
  const probe = spawnSync(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      `import config from ${JSON.stringify(new URL("../playwright.vrt.config.ts", import.meta.url).href)};
      process.stdout.write(JSON.stringify(config.projects.map((project) => [
        project.name,
        { ...config.use, ...project.use }.timezoneId,
        { ...config.use, ...project.use }.locale,
      ])));`,
    ],
    { encoding: "utf8" },
  );
  assert.equal(probe.status, 0, probe.stderr);
  const zones = JSON.parse(probe.stdout) as Array<[string, unknown, unknown]>;
  assert.ok(zones.length > 0, "the VRT config has no projects");
  for (const [project, zone, locale] of zones) {
    assert.equal(locale, "en-US", project);
    assert.equal(
      zone,
      VRT_TIME_ZONE,
      `${project} no longer shoots in ${VRT_TIME_ZONE} — every anchor below is anchored to the wrong zone`,
    );
  }
});

test("the year anchor follows the clock's year and keeps the printed date put", () => {
  // Injected `now` values for a pure derivation, spelled year-apart so no
  // future calendar day sits in this file as a literal. The 23:30 and 00:30
  // clocks straddle the JST new-year hour, where a wrong zone offset lands
  // the anchor on the far side of the boundary.
  const clocks = [
    [2026, "06-01T12:00:00+09:00"],
    [2026, "12-31T23:30:00+09:00"],
    [2027, "01-01T00:30:00+09:00"],
    [2027, "06-15T12:00:00+09:00"],
    [2028, "01-01T12:00:00+09:00"],
  ] as const;
  for (const [year, dayTime] of clocks) {
    const clock = `${year}-${dayTime}`;
    const now = new Date(clock);
    for (const { monthDayTime, printsAs } of ANCHORED) {
      const anchored = vrtClockYearInstant(monthDayTime, now);
      // The branch `formatZonedShortDate` takes: equal years print month/day
      // alone, unequal years add the year and repaint the shot.
      assert.equal(
        tokyoYear(anchored),
        tokyoYear(now),
        `${monthDayTime} left the clock's year at ${clock}`,
      );
      assert.equal(
        tokyoMonthDay(anchored),
        printsAs,
        `${monthDayTime} stopped printing ${printsAs} at ${clock}`,
      );
    }
  }
});

test("an anchor whose day is missing from the clock's year is refused", () => {
  // A day that does not exist rolls FORWARD instead of failing to parse, so
  // Feb 29 would print 2/29 in a leap year and 3/1 in the other three —
  // exactly the calendar-driven repaint this module exists to remove.
  // Years spelled apart for the reason given above the clock table.
  const leapYear = 2028;
  const commonYear = leapYear - 1;
  const leap = new Date(`${leapYear}-03-04T05:06:07+09:00`);
  const common = new Date(`${commonYear}-03-04T05:06:07+09:00`);
  const feb29 = vrtClockYearInstant("02-29T10:00:00+09:00", leap);
  assert.equal(vrtZonedYear(feb29), leapYear);
  assert.equal(tokyoMonthDay(feb29), "2/29");
  assert.throws(
    () => vrtClockYearInstant("02-29T10:00:00+09:00", common),
    new RegExp(`does not exist in ${commonYear}`),
  );
  // A well-formed day the year DOES have must still come back untouched.
  assert.equal(tokyoMonthDay(vrtClockYearInstant("02-28T10:00:00+09:00", common)), "2/28");
  // The shape the format regex already refuses, kept apart from the one above
  // so a widened regex cannot quietly inherit its green.
  assert.throws(() => vrtClockYearInstant("13-01T10:00:00+09:00", common), /MM-DDTHH:mm:ss/);
});

test("a 2026 clock reproduces the instants the committed baselines were shot with", () => {
  const before = [
    "2026-01-20T10:00:00+09:00",
    "2026-01-21T09:00:00+09:00",
    "2026-01-21T09:05:00+09:00",
    "2026-01-22T09:00:00+09:00",
    "2026-01-22T10:00:00+09:00",
  ];
  assert.equal(before.length, ANCHORED.length);
  // An arbitrary instant inside the year the committed baselines were shot in.
  const now = new Date("2026-03-04T05:06:07+09:00");
  assert.equal(vrtZonedYear(now), 2026);
  for (const [i, { monthDayTime }] of ANCHORED.entries()) {
    assert.equal(
      vrtClockYearInstant(monthDayTime, now).toISOString(),
      new Date(before[i] as string).toISOString(),
      `${monthDayTime} moved off the instant the committed baselines hold`,
    );
  }
});

function assertSeedNonVacuity(seed: string) {
  assert.ok(seed.length > 50_000, `seed file read back short (${seed.length} chars)`);
  assert.ok(
    seed.includes(
      'import { vrtCandidateSlotScene, vrtClockYearInstant, vrtDayAnchor } from "./vrt-clock";',
    ),
    "the seed stopped importing the year anchor",
  );
  assert.equal(
    seed.split("vrtClockYearInstant(").length - 1,
    ANCHORED.length,
    "the seed's year-anchored call count moved — one call per anchored column",
  );
}

test("the anchored columns keep no hard-coded year in the seed", () => {
  const seed = readFileSync(SEED_FILE, "utf8");

  // Non-vacuity: the verdict below is `!includes`, which passes just as
  // happily over a file that came back empty or short.
  assertSeedNonVacuity(seed);

  for (const { monthDayTime, stillFixed } of ANCHORED) {
    assert.ok(
      seed.includes(`vrtClockYearInstant("${monthDayTime}")`),
      `${monthDayTime} is no longer derived from the clock's year`,
    );
    // The literal each one replaced, in every year it could be restored to,
    // counted WITHOUT its quotes: the SQL spelling used single quotes and the
    // JS one double, and a pin that picks a side is blind to the other.
    for (const year of [2025, 2026, 2027]) {
      assert.equal(
        seed.split(`${year}-${monthDayTime}`).length - 1,
        year === 2026 ? stillFixed : 0,
        `a hard-coded ${year}-${monthDayTime} moved in the seed`,
      );
    }
  }
});

/**
 * A fixed FUTURE instant in the seed always arrives: the faces that draw it
 * change the day it enters their window, and the lane stops seeding the day
 * it passes. The candidate slot scene is derived from the run day; the
 * spellings below are the numeric ones a fixed instant was written in
 * before, and a string literal is `pnpm dates:check`'s to find. Arithmetic
 * on the scene between the derivation and the database moves it off the
 * windows that contain it, which the lane's own shots show.
 */
const NUMERIC_INSTANT_SPELLINGS = [
  /\bDate\.UTC\s*\(/,
  /\bnew Date\(\s*-?\d/,
  /\bVRT_SLOT_UTC_ANCHOR\b/,
] as const;

test("the seed carries none of the numeric spellings a fixed instant was written in", () => {
  const seed = readFileSync(SEED_FILE, "utf8");
  assertSeedNonVacuity(seed);

  // Each spelling fires on a planted hit before it is trusted to find none.
  for (const [index, planted] of [
    "const anchor = Date.UTC(2031, 0, 1);",
    "{ startsAt: new Date(2031, 11, 11, 12) }",
    "new Date(VRT_SLOT_UTC_ANCHOR + 11 * DAY)",
  ].entries()) {
    assert.ok(NUMERIC_INSTANT_SPELLINGS[index]?.test(planted), planted);
  }
  assert.ok(NUMERIC_INSTANT_SPELLINGS[1].test("new Date(1797044400000)"));
  assert.ok(!NUMERIC_INSTANT_SPELLINGS[1].test("new Date(anchor.getTime() - 3 * DAY)"));
  for (const spelling of NUMERIC_INSTANT_SPELLINGS) {
    assert.ok(!spelling.test(seed), `the seed spells ${spelling} — a fixed instant is back`);
  }
});

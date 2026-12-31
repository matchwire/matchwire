/**
 * The width reservations' binding suite — browser-free, so it runs in
 * `pnpm test` rather than only behind a VRT lane.
 *
 * A width reservation (`fixedWidth` in vrt-clock-css.ts) covers the GEOMETRY
 * of a clock-driven span whose mask covers its pixels, and the registry
 * (vrt-clock-registry.ts) enumerates the renders that drift. The shooter's
 * coverage check pins mask ⊇ registry against each shot's DOM, but no browser
 * lane notices when a reservation's selector alone stops matching: the mask
 * still covers, the coverage check still passes, and the drift comes back
 * silently on the next day the glyph count changes. So the binding is pinned
 * here, by identity: every width reservation's selector is, byte for byte, a
 * registry row's selector, and every exported `*_VRT_CSS` is named in one of
 * three lists — a width reservation, a line pin, or another rule with the
 * reason it is neither — so that an addition is pinned or says why it is not.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as clockCss from "./vrt-clock-css.ts";
import { CLOCK_DERIVED_SURFACES } from "./vrt-clock-registry.ts";

/** The exact text `fixedWidth` emits; a string of any other shape is not a width reservation. */
const FIXED_WIDTH_SHAPE =
  /^(?<selector>.+) \{ display: inline-block; width: (?<width>\d+)px; overflow: hidden; white-space: nowrap; \}$/;

/**
 * Every exported width reservation, by name — the scan set's own identity
 * pin. A rule that reserves no width is in `LINE_PINS` or `OTHER_RULES`, and
 * the shape test below keeps it out of here.
 */
const WIDTH_RESERVATIONS = [
  "PROFILE_TENURE_VRT_CSS",
  "JOB_LAST_MOVE_VRT_CSS",
  "REPORT_WINDOW_RANGE_VRT_CSS",
  "REPORT_ASK_SOURCE_VRT_CSS",
  "REPORT_TREND_START_VRT_CSS",
  "PHONE_CODE_REMAINING_VRT_CSS",
  "SECURITY_2FA_CODE_REMAINING_VRT_CSS",
  "SIGNIN_SMS_REMAINING_VRT_CSS",
  "MATCHED_ORIGIN_VRT_CSS",
  "ROOM_MATCHED_ORIGIN_VRT_CSS",
  "INVITE_DATE_VRT_CSS",
  "INTEREST_VERB_VRT_CSS",
  "CANDIDATE_SLOT_CHIP_VRT_CSS",
  "CANDIDATE_SLOT_ROW_ITEM_VRT_CSS",
  "STAFF_SLOT_CONFIRM_VRT_CSS",
  "THREAD_SLOT_LABEL_VRT_CSS",
  "THREAD_SYS_SLOT_VRT_CSS",
] as const;

/**
 * The reservations that pin a line count rather than a width, each with the
 * registry selector its own selector opens with and the declarations that do
 * the pinning: the same binding as the width reservations', for a string the
 * width census cannot parse.
 */
const LINE_PINS = [
  [
    "CANDIDATE_SLOT_ROW_VALUES_VRT_CSS",
    clockCss.CANDIDATE_SLOT_ROW_VALUES_VRT_CSS,
    '[data-testid^="match-row-slot-"] > dd',
    " { overflow: hidden; white-space: nowrap; }",
  ],
  [
    "ENGAGEMENT_TIMELINE_VRT_CSS",
    clockCss.ENGAGEMENT_TIMELINE_VRT_CSS,
    '[data-testid="engagement-timeline"] > li',
    " > p { height: 1lh; overflow: hidden; }",
  ],
  [
    "REPORTS_EVENTS_VRT_CSS",
    clockCss.REPORTS_EVENTS_VRT_CSS,
    '[data-testid="reports-events"]',
    " > li { height: 1lh; overflow: hidden; }",
  ],
  [
    "STAFF_SLOT_AGREED_VRT_CSS",
    clockCss.STAFF_SLOT_AGREED_VRT_CSS,
    '[data-testid="decision-calendar-agreed"]',
    " { overflow: hidden; white-space: nowrap; }",
  ],
  [
    "AVAILABILITY_RANGE_VRT_CSS",
    clockCss.AVAILABILITY_RANGE_VRT_CSS,
    '[data-testid="availability-week-range"]',
    " { overflow: hidden; white-space: nowrap; }",
  ],
  [
    "PRIVACY_RECORD_LATEST_VRT_CSS",
    clockCss.PRIVACY_RECORD_LATEST_VRT_CSS,
    '[data-testid="privacy-record-latest"] > li',
    " { overflow: hidden; white-space: nowrap; }",
  ],
  [
    "PRIVACY_HISTORY_VRT_CSS",
    clockCss.PRIVACY_HISTORY_VRT_CSS,
    '[data-testid="privacy-history-list"] > li',
    " { overflow: hidden; white-space: nowrap; }",
  ],
] as const;

/** The exported rules that are neither, each with the reason. */
const OTHER_RULES: Readonly<Record<string, string>> = {
  AVAILABILITY_CLOCK_VRT_CSS:
    "hides the now-line and the past and lead overlays outright, and carries AVAILABILITY_RANGE_VRT_CSS",
  REPORT_EVENTS_VRT_CSS:
    "pins the row height of two lists in one string; the registry names only the first",
  MATCH_PROPOSAL_VRT_CSS:
    "keeps the proposal row on one line; the registry names the chip inside it, not the row",
};

function parseReservation(css: string): { selector: string; width: number } | undefined {
  const groups = FIXED_WIDTH_SHAPE.exec(css)?.groups;
  const selector = groups?.selector;
  const width = groups?.width;
  if (selector === undefined || width === undefined) return undefined;
  return { selector, width: Number(width) };
}

const exportedReservations = (): Map<string, { selector: string; width: number }> => {
  const found = new Map<string, { selector: string; width: number }>();
  for (const [name, value] of Object.entries(clockCss)) {
    if (typeof value !== "string") continue;
    const parsed = parseReservation(value);
    if (parsed) found.set(name, parsed);
  }
  return found;
};

test("the fixedWidth shape fires on a planted reservation and stays quiet on the other shapes", () => {
  const planted = parseReservation(
    '[data-testid="planted"] { display: inline-block; width: 1px; overflow: hidden; white-space: nowrap; }',
  );
  assert.deepEqual(planted, { selector: '[data-testid="planted"]', width: 1 });
  assert.equal(parseReservation(clockCss.AVAILABILITY_CLOCK_VRT_CSS), undefined);
  assert.equal(parseReservation(clockCss.REPORT_EVENTS_VRT_CSS), undefined);
  assert.equal(parseReservation(clockCss.REPORTS_EVENTS_VRT_CSS), undefined);
  assert.equal(parseReservation(clockCss.CANDIDATE_SLOT_ROW_VALUES_VRT_CSS), undefined);
  assert.equal(parseReservation(clockCss.ENGAGEMENT_TIMELINE_VRT_CSS), undefined);
  assert.equal(parseReservation(clockCss.STAFF_SLOT_AGREED_VRT_CSS), undefined);
});

/**
 * Any declaration that pins a horizontal size other than a `min-width` —
 * `width`, its logical twin `inline-size`, or a flex basis. The one spelling
 * of a width reservation the census above cannot see is a hand-written or
 * composed one, and this predicate is what drags it into the pin.
 */
const DECLARES_WIDTH = /(?<!min-)(?:width|inline-size|flex-basis|flex)\s*:/;

test("every exported string that declares a width is a fixedWidth reservation, nothing else", () => {
  // The predicate fires on a hand-written reservation the shape pin would skip,
  // in each spelling.
  const smuggled =
    '[data-testid="nope"] { display:inline-block; width:100px; overflow:hidden; white-space:nowrap; }';
  assert.ok(DECLARES_WIDTH.test(smuggled));
  assert.equal(parseReservation(smuggled), undefined);
  assert.ok(DECLARES_WIDTH.test("[x] { inline-size: 100px; }"));
  assert.ok(DECLARES_WIDTH.test("[x] { flex: 0 0 100px; }"));
  assert.ok(DECLARES_WIDTH.test("[x] { flex-basis: 100px; }"));
  assert.ok(!DECLARES_WIDTH.test("[x] { min-width: 1px; display: inline-flex; flex-wrap: wrap; }"));
  for (const [name, value] of Object.entries(clockCss)) {
    if (typeof value !== "string" || !DECLARES_WIDTH.test(value)) continue;
    assert.ok(
      parseReservation(value),
      `${name} declares a width outside the fixedWidth shape, so the registry binding below cannot see it`,
    );
  }
});

test("every exported *_VRT_CSS is in one list, and the width reservations are exactly the named set", () => {
  assert.deepEqual(
    Object.keys(clockCss)
      .filter((name) => name.endsWith("_VRT_CSS"))
      .sort(),
    [...WIDTH_RESERVATIONS, ...LINE_PINS.map(([name]) => name), ...Object.keys(OTHER_RULES)].sort(),
    "an exported rule joined or left vrt-clock-css.ts without a list here following it",
  );
  assert.deepEqual(
    [...exportedReservations().keys()].sort(),
    [...WIDTH_RESERVATIONS].sort(),
    "a fixedWidth export joined or left vrt-clock-css.ts without the identity pin following it",
  );
});

test("every width reservation's selector is a registry row's selector, byte for byte", () => {
  const registered = new Set(CLOCK_DERIVED_SURFACES.map((row) => row.selector));
  const reservations = exportedReservations();
  for (const name of WIDTH_RESERVATIONS) {
    const reservation = reservations.get(name);
    assert.ok(reservation, `${name} is not a width reservation`);
    assert.ok(
      registered.has(reservation.selector),
      `${name} reserves width for ${reservation.selector}, which no registry row names — the shooter would still pass coverage while the drift returns unpinned`,
    );
    assert.ok(reservation.width > 0, `${name} reserves no width`);
  }
});

test("every line pin is a registry row's selector and its one-line declarations, and the proposal row keeps its own, byte for byte", () => {
  const registered = new Set(CLOCK_DERIVED_SURFACES.map((row) => row.selector));
  for (const [name, css, selector, tail] of LINE_PINS) {
    assert.ok(registered.has(selector), `${name}: no registry row names ${selector}`);
    assert.equal(
      css,
      `${selector}${tail}`,
      `${name} is no longer its registry row's selector and the one-line pin`,
    );
  }
  // The row's selector is the constant its mask uses, so the shooter's
  // coverage check holds the selector; the declarations are held here.
  assert.equal(
    clockCss.MATCH_PROPOSAL_VRT_CSS,
    `${clockCss.MATCH_PROPOSAL_ROW} { overflow: hidden; white-space: nowrap; }`,
  );
});

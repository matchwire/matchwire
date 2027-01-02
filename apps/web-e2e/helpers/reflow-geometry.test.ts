import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  BOX_CONTENT_STOP_EXEMPTIONS,
  bandWidthTableProblems,
  circleMeetsBox,
  contentWiderThanBox,
  type EdgeElement,
  elementsPastRightEdge,
  fineUndersizedTargets,
  ONE_LINE_BUTTON_ROWS,
  type OneLineButtonReading,
  oneLineButtonProblems,
  oneLineButtonRowsProblems,
  isLaneStop,
  overlappingVisibleTargets,
  PLANTED_WORD,
  PLANTED_WORD_ROWS,
  PLANTED_WORD_WIDE_VIEWPORT,
  type PlantedSurroundings,
  pageOverflowPx,
  plantedBesideProblems,
  plantedWordProblems,
  plantedWordTableProblems,
  REFLOW_BAND_RANGE,
  REFLOW_BAND_STOP_HEIGHT,
  REFLOW_BAND_WIDTHS,
  REFLOW_STOP_EXEMPTIONS,
  REFLOW_VIEWPORTS,
  type ReflowStopExemption,
  type ReflowTarget,
  reflowStopExemption,
  reflowStopTableProblems,
  SWITCH_TABLE_ROWS,
  staleReflowStopExemptions,
  switchTableProblems,
  switchTableRowsProblems,
  TEXT_SPACING_CSS,
} from "./reflow-geometry.ts";
import {
  type CoarseTargetExemption,
  exemptionTableProblems,
  FINE_TARGET_EXEMPTIONS,
  FINE_TARGET_MIN_PX,
  REPAIRED_TARGET_SELECTORS,
  reExemptedTargets,
  staleExemptionsOnFace,
} from "./target-size.ts";
import { stableScanTargets } from "./vrt-inventory-ids.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const INVENTORY_PATH = resolve(HERE, "vrt-inventory.ts");
const LANE_SPEC = readFileSync(resolve(HERE, "../tests/axe/reflow.axe.spec.ts"), "utf8");
const HELPER = readFileSync(resolve(HERE, "reflow-geometry.ts"), "utf8");
const faces = new Set(stableScanTargets(readFileSync(INVENTORY_PATH, "utf8")).map((t) => t.id));

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const target = (
  label: string,
  hit: ReturnType<typeof box>,
  extra: Partial<ReflowTarget> = {},
): ReflowTarget => ({
  label,
  own: hit,
  hit,
  face: null,
  exemption: null,
  repaired: false,
  visible: hit,
  ...extra,
});
const edge = (
  label: string,
  b: ReturnType<typeof box>,
  extra: Partial<EdgeElement> = {},
): EdgeElement => ({
  label,
  box: b,
  visible: b,
  fixed: false,
  ...extra,
});

test("the lane's constants: four widths in ascending order, the 1.4.12 override, the 24px floor", () => {
  assert.deepEqual(
    REFLOW_VIEWPORTS.map((v) => v.width),
    [320, 640, 768, 1440],
  );
  assert.match(TEXT_SPACING_CSS, /line-height: 1\.5 !important/);
  assert.match(TEXT_SPACING_CSS, /letter-spacing: 0\.12em !important/);
  assert.match(TEXT_SPACING_CSS, /word-spacing: 0\.16em !important/);
  assert.match(TEXT_SPACING_CSS, /p \{ margin-bottom: 2em !important; \}/);
  assert.equal(FINE_TARGET_MIN_PX, 24);
});

test("the lane walks the stable scan inventory itself: the spec iterates every realm and names no realm list of its own", () => {
  assert.match(
    LANE_SPEC,
    /for \(const realm of Object\.keys\(VRT_STABLE_REALMS\) as VrtStableRealm\[\]\)/,
  );
  assert.match(LANE_SPEC, /VRT_STABLE_SCAN_TARGETS\.filter\(\(entry\) => entry\.realm === realm\)/);
  assert.doesNotMatch(LANE_SPEC, /REALMS\b(?<!VRT_STABLE_REALMS)/);
});

test("page overflow reads the scrollport: 320 wide, 305 scrollport is 15, whatever clientWidth says", () => {
  assert.equal(pageOverflowPx({ scrollWidth: 320, offsetWidth: 305 }), 15);
  assert.equal(pageOverflowPx({ scrollWidth: 320, offsetWidth: 305, clientWidth: 320 }), 15);
  assert.equal(pageOverflowPx({ scrollWidth: 305, offsetWidth: 305, clientWidth: 320 }), 0);
});

test("elements past the right edge: a clipped right edge reads as nothing, a fixed overlay is judged against the viewport", () => {
  const metrics = { offsetWidth: 305, clientWidth: 320 };
  const poking = edge("span “Long”", box(200, 10, 150, 20));
  const clippedAway = edge("div “slot”", box(400, 10, 50, 20), { visible: null });
  const clippedToEdge = edge("div “grid”", box(100, 10, 400, 20), {
    visible: box(100, 10, 205, 20),
  });
  const scrim = edge("div “scrim”", box(0, 0, 320, 800), { fixed: true });
  const fixedPoking = edge("div “sheet”", box(0, 0, 340, 800), { fixed: true });
  assert.deepEqual(elementsPastRightEdge([clippedAway, clippedToEdge, scrim], metrics), []);
  assert.deepEqual(elementsPastRightEdge([poking, fixedPoking], metrics), [
    "span “Long”: right 350",
    "div “sheet”: right 340",
  ]);
  // An empty box never reaches scrollable overflow, so it is not past the edge either.
  assert.deepEqual(elementsPastRightEdge([edge("empty", box(400, 10, 50, 0))], metrics), []);
  // A hairline past the edge is rounding, not overflow.
  assert.deepEqual(elementsPastRightEdge([edge("a", box(0, 0, 306, 10))], metrics), []);
});

test("a 24px circle meets a box when it reaches inside it, not when it touches the edge", () => {
  assert.equal(circleMeetsBox({ x: 8, y: 8 }, 12, box(16, 0, 16, 16)), true);
  assert.equal(circleMeetsBox({ x: 8, y: 8 }, 12, box(20, 0, 16, 16)), false);
  assert.equal(circleMeetsBox({ x: 8, y: 8 }, 12, box(0, 100, 16, 16)), false);
});

test("fine size: two 16×16 targets pass 24px apart, redden at 20px apart, and a small target touching a 44px box reddens", () => {
  const a = target("a", box(0, 0, 16, 16));
  const farEnough = target("b", box(24, 0, 16, 16)); // centres 24 apart, circles touch, boxes clear of the circle
  const tooClose = target("c", box(20, 0, 16, 16)); // centres 20 apart
  assert.deepEqual(fineUndersizedTargets([a, farEnough], 24), []);
  const red = fineUndersizedTargets([a, tooClose], 24);
  assert.equal(red.length, 2, red.join("\n"));
  assert.match(red[0] as string, /^a: 16×16 @0,0 — 24px circle intersects c \(16×16 @20,0\)$/);
  const big = target("big", box(16, 0, 44, 44));
  assert.deepEqual(fineUndersizedTargets([a, big], 24), [
    "a: 16×16 @0,0 — 24px circle intersects big (44×44 @16,0)",
  ]);
  // A lone small target earns the exception; one at 24×24 is never judged.
  assert.deepEqual(fineUndersizedTargets([a], 24), []);
  assert.deepEqual(
    fineUndersizedTargets(
      [target("ok", box(0, 0, 24, 24)), target("far", box(100, 0, 16, 16))],
      24,
    ),
    [],
  );
});

test("fine size: exempt rows, clipped-away targets and clipped-away neighbours are not judged", () => {
  const a = target("a", box(0, 0, 16, 16));
  const exempt = target("e", box(20, 0, 16, 16), { exemption: 0 });
  const hidden = target("h", box(20, 0, 16, 16), { visible: null });
  assert.deepEqual(fineUndersizedTargets([a, hidden], 24), []);
  assert.deepEqual(fineUndersizedTargets([hidden, target("x", box(100, 0, 16, 16))], 24), []);
  // The exempt row is not reported, but it still spoils its neighbour's exception.
  assert.equal(fineUndersizedTargets([a, exempt], 24).length, 1);
});

test("overlap reads the visible region: a pair with an empty visible region is not counted", () => {
  const a = target("a", box(0, 0, 44, 44));
  const inside = target("inside", box(10, 10, 44, 44));
  const clipped = target("slot", box(10, 10, 44, 44), { visible: null });
  const partlyClipped = target("partly", box(10, 10, 44, 44), { visible: box(50, 10, 4, 44) });
  assert.deepEqual(overlappingVisibleTargets([a, clipped]), []);
  assert.deepEqual(overlappingVisibleTargets([a, partlyClipped]), []);
  assert.deepEqual(overlappingVisibleTargets([a, inside]), [
    "a (44×44 @0,0) × inside (44×44 @10,10)",
  ]);
  const exemptA = target("ea", box(200, 0, 44, 44), { exemption: 0 });
  const exemptB = target("eb", box(210, 0, 44, 44), { exemption: 1 });
  assert.deepEqual(overlappingVisibleTargets([exemptA, exemptB]), []);
});

test("the fine exemption table is well-formed, empty today, and names no kind the shared parts repaired", () => {
  assert.deepEqual(exemptionTableProblems(FINE_TARGET_EXEMPTIONS, faces), []);
  assert.deepEqual([...FINE_TARGET_EXEMPTIONS], []);
  for (const row of FINE_TARGET_EXEMPTIONS) {
    for (const repaired of REPAIRED_TARGET_SELECTORS) assert.notEqual(row.selector, repaired);
  }
  assert.deepEqual(
    exemptionTableProblems(
      [{ selector: ".coarse-hit-target", issue: "#1", face: "find-pool-detail", reason: "x" }],
      faces,
    ),
    ["row 1: re-exempts a repaired kind .coarse-hit-target"],
  );
});

test("the fine table's two face judges: one line for a row matching nothing on its face, one for a repaired kind matched by a row", () => {
  const rows: CoarseTargetExemption[] = [
    { selector: ".gone", issue: "#1", face: "find-pool-detail", reason: "x" },
    { selector: "button[role=tab]", issue: "#2", face: "find-pool-detail", reason: "respelled" },
  ];
  const targets = [
    target('button[role="tab"] “Write”', box(0, 0, 50, 16), { exemption: 1, repaired: true }),
  ];
  assert.deepEqual(staleExemptionsOnFace("find-pool-detail", targets, rows), [
    "#1 .gone: find-pool-detail: no matching element (stale)",
  ]);
  assert.deepEqual(reExemptedTargets(targets, rows), [
    'button[role="tab"] “Write”: repaired target still matches exemption #2 button[role=tab]',
  ]);
  assert.ok(faces.has("find-pool-detail"));
});

test("the stop table is well-formed, names only known faces and lane widths, and is empty today", () => {
  assert.deepEqual(reflowStopTableProblems(REFLOW_STOP_EXEMPTIONS, faces), []);
  assert.deepEqual(
    REFLOW_STOP_EXEMPTIONS.map((row) => [row.face, row.locale, row.width, row.spacing, row.issue]),
    [],
  );
  const rows: ReflowStopExemption[] = [
    { face: "nowhere", locale: "ja", width: 320, spacing: "plain", issue: "#1", reason: "x" },
    {
      face: "find-pool-detail",
      locale: "ja",
      width: 321,
      spacing: "plain",
      issue: "TODO",
      reason: "",
    },
    {
      face: "find-pool-detail",
      locale: "ja",
      width: 320,
      spacing: "plain",
      issue: "#2",
      reason: "x",
    },
    {
      face: "find-pool-detail",
      locale: "ja",
      width: 320,
      spacing: "plain",
      issue: "#3",
      reason: "y",
    },
  ];
  assert.deepEqual(reflowStopTableProblems(rows, faces), [
    "row 1: unknown face nowhere",
    "row 2: ja 321px plain is not a stop of the lane",
    "row 2: issue must be #<n>, got TODO",
    "row 2: empty reason",
    "row 4: duplicate stop find-pool-detail ja 320 plain",
  ]);
});

test("a stop row covers exactly its stop, and goes stale when that stop shows no red", () => {
  const row: ReflowStopExemption = {
    face: "find-pool-detail",
    locale: "en",
    width: 320,
    spacing: "wide",
    issue: "#1",
    reason: "x",
  };
  const stop = {
    face: "find-pool-detail",
    locale: "en" as const,
    width: 320,
    spacing: "wide" as const,
  };
  assert.equal(reflowStopExemption([row], stop), row);
  assert.equal(reflowStopExemption([row], { ...stop, spacing: "plain" }), undefined);
  assert.equal(reflowStopExemption([row], { ...stop, locale: "ja" }), undefined);
  assert.equal(reflowStopExemption([row], { ...stop, width: 640 }), undefined);
  assert.deepEqual(staleReflowStopExemptions("find-pool-detail", [stop], [row]), []);
  assert.deepEqual(staleReflowStopExemptions("find-pool-detail", [], [row]), [
    "#1 en 320px wide: find-pool-detail: no failures at this viewport (stale)",
  ]);
  assert.deepEqual(staleReflowStopExemptions("staff-company", [], [row]), []);
});

test("reading 4 compares one layer: the onboarding band's button over the flow content under it is not a crossing", () => {
  // Measured at 320: the profile summary in the flow, the sticky band's Next button over it.
  const summary = (layer: number | null) =>
    target("basics-summary", box(45, 723.3, 215, 96), { layer });
  const next = (layer: number | null) =>
    target("onboarding-profile-next", box(224.3, 753.8, 56.7, 34.3), { layer });
  assert.deepEqual(overlappingVisibleTargets([summary(null), next(0)]), []);
  assert.deepEqual(overlappingVisibleTargets([summary(null), next(null)]), [
    "basics-summary (215×96 @45,723.3) × onboarding-profile-next (56.7×34.3 @224.3,753.8)",
  ]);
  assert.deepEqual(overlappingVisibleTargets([summary(0), next(0)]), [
    "basics-summary (215×96 @45,723.3) × onboarding-profile-next (56.7×34.3 @224.3,753.8)",
  ]);
  // A target that carries no layer reads as the flow.
  assert.deepEqual(overlappingVisibleTargets([target("a", box(45, 723.3, 215, 96)), next(0)]), []);
});

test("reading 3 takes its neighbours from one layer: a band over a small flow target spoils nothing, a small band target is still judged in its band", () => {
  const small = (layer: number | null) => target("small", box(100, 760, 16, 16), { layer });
  const bandButton = (layer: number | null) =>
    target("band-next", box(110, 753.8, 56.7, 34.3), { layer });
  // Different layers: the band's box is no neighbour, the lone small target earns the exception.
  assert.deepEqual(fineUndersizedTargets([small(null), bandButton(0)], 24), []);
  // Same layer, same boxes: the neighbour spoils the exception.
  assert.deepEqual(fineUndersizedTargets([small(null), bandButton(null)], 24), [
    "small: 16×16 @100,760 — 24px circle intersects band-next (56.7×34.3 @110,753.8)",
  ]);
  assert.deepEqual(fineUndersizedTargets([small(0), bandButton(0)], 24), [
    "small: 16×16 @100,760 — 24px circle intersects band-next (56.7×34.3 @110,753.8)",
  ]);
  // Two small targets of one band, 20px apart, redden whatever passes under the band.
  const red = fineUndersizedTargets(
    [
      target("a", box(0, 760, 16, 16), { layer: 0 }),
      target("b", box(20, 760, 16, 16), { layer: 0 }),
      target("flow", box(0, 750, 300, 44), { layer: null }),
    ],
    24,
  );
  assert.equal(red.length, 2, red.join("\n"));
});

test("reading 5: a heading word 41 past its column, a link 23 past its line and a button 6 past its box redden; one px is rounding", () => {
  const wider = (label: string, scrollWidth: number, clientWidth: number) => ({
    container: 0,
    label,
    scrollWidth,
    clientWidth,
  });
  // Measured at 320, en, with the 1.4.12 override, before the three were repaired.
  assert.deepEqual(
    contentWiderThanBox([
      wider("dt “Place of work (immediate”", 99, 58),
      wider('dd[data-testid="public-job-condition-employer_contact"]', 156, 133),
      wider('div[data-testid="decide-hint"]', 239, 233),
    ]),
    [
      "dt “Place of work (immediate”: content 99 in a box of 58 (+41)",
      'dd[data-testid="public-job-condition-employer_contact"]: content 156 in a box of 133 (+23)',
      'div[data-testid="decide-hint"]: content 239 in a box of 233 (+6)',
    ],
  );
  assert.deepEqual(contentWiderThanBox([wider("dt", 59, 58), wider("dd", 133, 133)]), []);
  assert.deepEqual(contentWiderThanBox([wider("dt", 60, 58)]), [
    "dt: content 60 in a box of 58 (+2)",
  ]);
});

test("reading 5 reads the whole page at every stop, and no table of named containers is left", () => {
  assert.match(LANE_SPEC, /page\.evaluate\(collectBoxContents, \["body"\]\)/);
  assert.equal(
    LANE_SPEC.split("collectBoxContents").length - 1,
    3,
    "one import, the stops' call, the planted word's",
  );
  assert.equal(
    LANE_SPEC.split('page.evaluate(collectBoxContents, ["body"])').length - 1,
    2,
    "both calls read the whole page",
  );
  assert.match(LANE_SPEC, /const wider = contentWiderThanBox\(contents\.wider\);/);
  for (const retired of [
    "WIDER_THAN_BOX_CONTAINERS",
    "WiderThanBoxContainer",
    "widerThanBoxContainersOn",
    "staleWiderThanBoxContainers",
    "widerThanBoxTableProblems",
  ]) {
    assert.equal(LANE_SPEC.includes(retired), false, `spec still names ${retired}`);
    assert.equal(HELPER.includes(retired), false, `helper still names ${retired}`);
  }
});

test("the box-content stop table is well-formed and only shrinks: 0 rows, no owner, no face", () => {
  assert.deepEqual(reflowStopTableProblems(BOX_CONTENT_STOP_EXEMPTIONS, faces), []);
  // Shrink-only: every face is repaired, and a new row is a new debt under a new issue.
  assert.deepEqual(BOX_CONTENT_STOP_EXEMPTIONS, []);
});

test("a box-content row covers exactly its stop, and goes stale when that stop reads empty", () => {
  // Rows made here, so the shipped table can shrink to nothing under this test.
  const row: ReflowStopExemption = {
    face: "staff-jobs-new",
    locale: "en",
    width: 320,
    spacing: "wide",
    issue: "#0000",
    reason: "a chip runs past its row",
  };
  const table: readonly ReflowStopExemption[] = [
    row,
    { ...row, face: "staff-job-brief" },
    { ...row, locale: "ja" },
    { ...row, width: 640 },
    { ...row, spacing: "plain" },
  ];
  const stop = { face: row.face, locale: row.locale, width: row.width, spacing: row.spacing };
  assert.equal(reflowStopExemption(table, stop), row);
  // Each contrast row answers for its own stop, never for the first row's.
  for (const other of table.slice(1)) {
    const otherStop = {
      face: other.face,
      locale: other.locale,
      width: other.width,
      spacing: other.spacing,
    };
    assert.equal(reflowStopExemption(table, otherStop), other);
  }
  const alone = [row];
  assert.equal(reflowStopExemption(alone, { ...stop, width: 640 }), undefined);
  assert.equal(reflowStopExemption(alone, { ...stop, locale: "ja" }), undefined);
  assert.equal(reflowStopExemption(alone, { ...stop, spacing: "plain" }), undefined);
  // A face with no row is covered at no stop.
  assert.equal(reflowStopExemption(alone, { ...stop, face: "staff-settings-account" }), undefined);
  const onFace = table.filter((entry) => entry.face === row.face);
  assert.deepEqual(staleReflowStopExemptions(row.face, onFace, table), []);
  assert.deepEqual(
    staleReflowStopExemptions(
      row.face,
      onFace.filter((entry) => entry !== row),
      table,
    ),
    [
      `${row.issue} ${row.locale} ${row.width}px wide: ${row.face}: no failures at this viewport (stale)`,
    ],
  );
});

test("the spec lets a box-content row excuse reading 5 alone, and judges that table's stale rows on every face", () => {
  // The row's lookup guards one expectation: the reading it owns.
  assert.match(
    LANE_SPEC,
    /if \(reflowStopExemption\(BOX_CONTENT_STOP_EXEMPTIONS, stop\) === undefined\) \{\s*expect\.soft\(wider, `\$\{at\}: content wider than its box`\)\.toEqual\(\[\]\);\s*\}/,
  );
  // Named three times: the import, that one lookup, the stale judge.
  assert.equal(LANE_SPEC.split("BOX_CONTENT_STOP_EXEMPTIONS").length - 1, 3);
  assert.match(
    LANE_SPEC,
    /staleReflowStopExemptions\(target\.id, widerStops, BOX_CONTENT_STOP_EXEMPTIONS\)/,
  );
  assert.match(LANE_SPEC, /if \(wider\.length > 0\) widerStops\.push\(stop\);/);
  // Readings 1 and 2 answer to their own table; readings 3 and 4 to no stop table at all.
  assert.match(
    LANE_SPEC,
    /const exemption = reflowStopExemption\(REFLOW_STOP_EXEMPTIONS, stop\);\s*if \(exemption === undefined\) \{/,
  );
  assert.equal(LANE_SPEC.split("reflowStopExemption(").length - 1, 2);
});

test("the band widths: ascending, strictly between 768 and 1440, none of the four", () => {
  assert.deepEqual(
    [...REFLOW_BAND_WIDTHS].sort((a, b) => a - b),
    [...REFLOW_BAND_WIDTHS],
  );
  const four = REFLOW_VIEWPORTS.map((viewport) => viewport.width);
  assert.deepEqual(four, [320, 640, 768, 1440]);
  for (const width of REFLOW_BAND_WIDTHS) {
    assert.ok(width > 768 && width < 1440, `${width} is outside the band`);
    assert.equal((four as number[]).includes(width), false, `${width} is one of the four`);
  }
  assert.deepEqual(REFLOW_BAND_RANGE, { from: 768, to: 1440 });
  assert.ok(REFLOW_BAND_STOP_HEIGHT > 0);
});

test("the lane reads the band widths on every face, in en with the override, through the loop of the four widths", () => {
  // No filter by face: one opening per locale, one collector call, one resize call.
  assert.match(
    LANE_SPEC,
    /locale === "en" && spacing === "wide"\s*\? REFLOW_BAND_WIDTHS\.map\(\(width\) => \(\{ width, height: REFLOW_BAND_STOP_HEIGHT \}\)\)\s*: \[\];/,
  );
  assert.match(
    LANE_SPEC,
    /const sizes = chinese\s*\? \[REFLOW_VIEWPORTS\[0\]\]\s*: \[\.\.\.REFLOW_VIEWPORTS, \.\.\.bandStops\];\s*for \(const size of sizes\) \{/,
  );
  assert.equal(LANE_SPEC.split("openStableTarget(").length - 1, 1);
  // The second and third resizes are the planted word's, after the loop: before the plant, and per width read.
  assert.equal(LANE_SPEC.split("page.setViewportSize(").length - 1, 3);
  assert.equal(
    LANE_SPEC.split("REFLOW_BAND_WIDTHS").length - 1,
    4,
    "import, comment, one read, the check's message",
  );
  const retired = ["REFLOW_BAND", "STOPS"].join("_");
  assert.equal(LANE_SPEC.includes(retired), false, "the lane still names the retired table");
  assert.equal(HELPER.includes(retired), false, "the helper still names the retired table");
});

test("a stop table takes a band stop the lane reads, and refuses one it does not", () => {
  const row: ReflowStopExemption = {
    face: "candidate-privacy",
    locale: "en",
    width: 981,
    spacing: "wide",
    issue: "#1",
    reason: "a chip runs past its column",
  };
  assert.deepEqual(reflowStopTableProblems([row], faces), []);
  assert.deepEqual(
    reflowStopTableProblems(
      [
        { ...row, locale: "ja" },
        { ...row, spacing: "plain" },
        { ...row, width: 982 },
        { ...row, locale: "ja", width: 320, spacing: "plain" },
      ],
      faces,
    ),
    [
      "row 1: ja 981px wide is not a stop of the lane",
      "row 2: en 981px plain is not a stop of the lane",
      "row 3: en 982px wide is not a stop of the lane",
    ],
  );
  // Every stop the lane reads, and no other: 4 widths × 2 locales × 2 spacings + 7 band widths.
  const read = [...REFLOW_VIEWPORTS.map((viewport) => viewport.width), ...REFLOW_BAND_WIDTHS]
    .flatMap((width) =>
      (["ja", "en"] as const).flatMap((locale) =>
        (["plain", "wide"] as const).map((spacing) => ({ face: row.face, locale, width, spacing })),
      ),
    )
    .filter(isLaneStop);
  assert.equal(read.length, 23);
  for (const locale of ["zh-Hans", "zh-Hant"] as const) {
    const stop = { face: "staff-jobs-open", locale, width: 320, spacing: "wide" } as const;
    assert.ok(isLaneStop(stop));
    assert.ok(!isLaneStop({ ...stop, width: 640 }));
    assert.ok(!isLaneStop({ ...stop, face: "staff-jobs-new" }));
  }
  // A band row answers for its own stop alone, and goes stale when that stop reads empty.
  const stop = { face: row.face, locale: row.locale, width: row.width, spacing: row.spacing };
  assert.equal(reflowStopExemption([row], stop), row);
  assert.equal(reflowStopExemption([row], { ...stop, width: 1000 }), undefined);
  assert.equal(reflowStopExemption([row], { ...stop, width: 1440 }), undefined);
  assert.deepEqual(staleReflowStopExemptions(row.face, [stop], [row]), []);
  assert.deepEqual(staleReflowStopExemptions(row.face, [{ ...stop, width: 1000 }], [row]), [
    `#1 en 981px wide: ${row.face}: no failures at this viewport (stale)`,
  ]);
});

test("the band-width table against the stylesheet: equal is empty, a missing and a leftover width each get a line, an empty reading is red", () => {
  const reading = (widths: number[], sheets = 3, conditions = 19) => ({
    sheets,
    conditions,
    widths,
  });
  assert.deepEqual(bandWidthTableProblems(reading([...REFLOW_BAND_WIDTHS])), []);
  // The ends of the range are stops of the four widths, never band widths.
  assert.deepEqual(bandWidthTableProblems(reading([768, ...REFLOW_BAND_WIDTHS, 1440])), []);
  assert.deepEqual(
    bandWidthTableProblems(reading([...REFLOW_BAND_WIDTHS, 961].sort((a, b) => a - b))),
    ["the stylesheet switches at 961px and the lane does not read it"],
  );
  assert.deepEqual(
    bandWidthTableProblems(reading(REFLOW_BAND_WIDTHS.filter((width) => width !== 1280))),
    ["no @media condition switches at 1280px any more"],
  );
  assert.deepEqual(bandWidthTableProblems(reading([950, 960]), [950, 1100]), [
    "the stylesheet switches at 960px and the lane does not read it",
    "no @media condition switches at 1100px any more",
  ]);
  const unread = [/^read no switching width between 768 and 1440 /];
  for (const empty of [
    reading([]),
    reading([768, 1440]),
    reading([...REFLOW_BAND_WIDTHS], 0),
    reading([...REFLOW_BAND_WIDTHS], 3, 0),
  ]) {
    const problems = bandWidthTableProblems(empty);
    assert.equal(problems.length, 1, problems.join("\n"));
    assert.match(problems[0] as string, unread[0] as RegExp);
  }
  // An empty table never agrees with an empty reading.
  assert.equal(bandWidthTableProblems(reading([]), []).length, 1);
});

test("the lane checks the band-width table on the first face of the inventory, after its ja stops, on the open page", () => {
  assert.match(
    LANE_SPEC,
    /if \(locale === "ja" && target\.id === VRT_STABLE_SCAN_TARGETS\[0\]\?\.id\) \{\s*const reading = await page\.evaluate\(collectMediaSwitchWidths, \{\s*\.\.\.REFLOW_BAND_RANGE,\s*height: REFLOW_BAND_STOP_HEIGHT,\s*\}\);/,
  );
  // The comparison's lines are the verdict: any line is red.
  assert.match(
    LANE_SPEC,
    /\.soft\(\s*bandWidthTableProblems\(reading\),\s*"[^"]+",\s*\)\s*\.toEqual\(\[\]\);/,
  );
  // Every measurement is judged: the verdict loop walks them all and skips none.
  assert.match(
    LANE_SPEC,
    /for \(const \{\s*locale,\s*width,\s*spacing,\s*geometry,\s*contents,\s*switchTable,\s*oneLineButtons,\s*selects,\s*\} of measurements\) \{/,
  );
  assert.equal(/\bcontinue\b/.test(LANE_SPEC), false, "the lane skips no measurement");
  assert.equal(LANE_SPEC.split("measurements.filter(").length - 1, 0);
  assert.equal(LANE_SPEC.split("collectMediaSwitchWidths").length - 1, 2, "one import, one call");
});

test("the planted word is one unbroken run of letters, digits and underscores", () => {
  // No white space, hyphen, slash or CJK to break at.
  assert.match(PLANTED_WORD, /^[A-Za-z0-9_]+$/);
});

test("the planted-word table is these rows: the four of the document's default, one per element that wears the class itself, the ten tags and the pool's kind tag, then the three material names that also name their vessel, and a removable tag's name beside its ×", () => {
  // One line per face: the ids planted there, `*` after a prefix, `+` after a row read at 1280 too, `~` after a row that names its vessel.
  const byFace = new Map<string, string[]>();
  for (const row of PLANTED_WORD_ROWS) {
    const id = `${row.testId}${row.prefix === true ? "*" : ""}${row.wide === true ? "+" : ""}${row.beside === undefined ? "" : "~"}`;
    byFace.set(row.face, [...(byFace.get(row.face) ?? []), id]);
  }
  assert.deepEqual(
    [...byFace].map(([face, ids]) => `${face}: ${ids.join(" ")}`),
    [
      "candidate-engagement: engagement-company job-facts-title job-facts-summary breadcrumb-current engagement-job-title material-room-state-name-*~",
      "staff-decisions-panel: panel-title",
      "search-conversation: message-* sys-* conversation-topic",
      "candidate-home: decision-heading decision-job-title decision-match-job-link decision-slot-choose-*",
      "search-decisions-fact: decision-heading",
      "candidate-profile: work-group-0-name work-entry-0-position skills-edit-0",
      "anonymous-public-job: public-job-organization public-job-title markdown-body",
      "anonymous-public-jobs-index: public-jobs-item-link",
      "search-browse: browse-title-* job-row-company",
      "search-interests: interest-title-* job-row-company",
      "search-job: posting-org other-posting-*",
      "candidate-privacy: refusals-derived-name refusals-name-* shared-candidacy-link-* privacy-material-preview-toggle-*+~ privacy-material-name-*+~",
      "candidate-reports: reports-event-job+ reports-highlight-job",
      "search-conversation-agreement: conversation-earlier-topics",
      "candidate-oauth-consent: oauth-consent-host+ oauth-consent-account-name+",
      "staff-company: company-link-row",
      "staff-evaluate: request-job-*",
      "staff-evaluate-detail: request-job-title evaluation-aspect-label evaluation-aspect-option person-chip-name+",
      "staff-decisions-advance: evaluation-aspect-label evaluation-aspect-option",
      "staff-job-settings-doc-eval: doc-aspects-label-0 doc-aspects-option",
      "staff-job-settings-interview-eval: interview-aspects-label-0 interview-aspects-option",
      "staff-job-room: job-tabs-title decision-addressee-note",
      "staff-job-pipeline: room-stage-row-*",
      "find-candidacy-room: back-to-room candidacy-job-title+",
      "find-candidate-room: candidate-name back-to-candidates room-origin-* room-propose-title-*+ evaluation-rollup-job-* evaluation-rollup-aspect+ evaluation-rollup-answer+ person-chip-name candidate-skills",
      "find-job-room-panel: panel-title evaluation-rollup-aspect+ evaluation-rollup-answer+ candidate-skills",
      "find-pool-detail: member-door-* member-skills-* pool-kind",
      "staff-inbox: candidate-*+ inbox-topic-*+ person-chip-name+",
      "staff-inbox-thread: thread-candidate thread-topic sys-* person-chip-name+",
      "staff-report: report-job-chip-* report-event-job+ report-event-text+ report-highlight-heading+ report-highlight-row+ report-ask-job",
      "staff-jobs-open: job-title-*+ person-chip-name",
      "staff-org-home: home-board-job-*+ decision-candidate-name person-chip-name+",
      "staff-decisions-reply: decision-job-title",
      "staff-org-oauth-consent: org-oauth-consent-host+ org-oauth-consent-account-name+",
      "equipped-settings-security: passkey-name-*",
      "staff-decisions: decision-schedule-confirm-*",
      "staff-job-brief: people-owners-name-* posting-job-locations-name-*~",
    ],
  );
  assert.deepEqual(PLANTED_WORD_WIDE_VIEWPORT, { width: 1280, height: 800 });
  assert.deepEqual(plantedWordTableProblems(PLANTED_WORD_ROWS, faces), []);
  assert.deepEqual(
    PLANTED_WORD_ROWS.flatMap((row) => (row.beside === undefined ? [] : [row.beside])),
    [
      '[data-testid="privacy-materials-rows"]',
      '[data-testid="privacy-materials-rows"]',
      '[data-testid="material-room"]',
      '[data-testid="posting-job-locations-chips"]',
    ],
  );
});

test("the planted-word table's shape judge names an unknown face, an empty test id, an empty vessel selector and a repeated row", () => {
  const problems = plantedWordTableProblems(
    [
      { face: "no-such-face", testId: "a" },
      { face: "candidate-engagement", testId: " " },
      { face: "candidate-engagement", testId: "b" },
      { face: "candidate-engagement", testId: "b" },
      { face: "candidate-engagement", testId: "c", beside: " " },
    ],
    faces,
  );
  assert.deepEqual(problems, [
    "row 1: unknown face no-such-face",
    "row 2: empty test id",
    "row 4: duplicate row candidate-engagement b",
    "row 5: empty vessel selector",
  ]);
});

test("a planted row holds only when the word is drawn on more than one line: a missing element and a single line are both red", () => {
  const rows = [
    { face: "f", testId: "missing" },
    { face: "f", testId: "one-line" },
    { face: "f", testId: "wrapped" },
    { face: "f", testId: "unreported" },
  ];
  assert.deepEqual(plantedWordProblems(rows, [0, 1, 4]), [
    "missing: no rendered element with text on f",
    "one-line: the word stays on one line on f — it is cut or runs out of its box",
    "unreported: no rendered element with text on f",
  ]);
  assert.deepEqual(plantedWordProblems(rows.slice(2, 3), [2]), []);
});

test("the lane plants the word on the page it already has open, after the stops, and judges the rows, reading 5 and the page", () => {
  // After the locale loop and before the verdicts: no second opening, no skip.
  assert.match(
    LANE_SPEC,
    /const planted = PLANTED_WORD_ROWS\.filter\(\(row\) => row\.face === target\.id\);\s*if \(planted\.length > 0\) \{\s*await page\.setViewportSize\(PLANTED_WORD_VIEWPORT\);/,
  );
  assert.ok(
    LANE_SPEC.indexOf("PLANTED_WORD_ROWS.filter(") >
      LANE_SPEC.indexOf("collectMediaSwitchWidths, {"),
    "the word is planted after the stops are read",
  );
  assert.match(
    LANE_SPEC,
    /page\.evaluate\(plantUnbrokenWord, \{\s*rows: planted\.map\(\(row\) => \(\{ testId: row\.testId, prefix: row\.prefix \}\)\),\s*word: PLANTED_WORD,\s*\}\);/,
  );
  assert.match(
    LANE_SPEC,
    /\.soft\(\s*plantedWordProblems\(planted, lines\),[^)]+\)\s*\.toEqual\(\[\]\);/,
  );
  // A face with a `wide` row is read at both widths, a face without one at 320 alone.
  assert.match(
    LANE_SPEC,
    /const widths = planted\.some\(\(row\) => row\.wide === true\)\s*\? \[PLANTED_WORD_VIEWPORT, PLANTED_WORD_WIDE_VIEWPORT\]\s*: \[PLANTED_WORD_VIEWPORT\];\s*for \(const size of widths\) \{\s*await page\.setViewportSize\(size\);/,
  );
  assert.match(
    LANE_SPEC,
    /\.soft\(contentWiderThanBox\(contents\.wider\), `\$\{at\}: content wider than its box`\)\s*\.toEqual\(\[\]\);/,
  );
  assert.match(
    LANE_SPEC,
    /pageOverflowPx\(await page\.evaluate\(collectPageMetrics\)\),[\s\S]{0,120}\.toBeLessThanOrEqual\(1\);/,
  );
});

const BESIDE_ROW = { face: "f", testId: "name", beside: "[data-testid=vessel]" };
const FAR_NEIGHBOUR = { label: "form", box: box(400, 500, 10, 10) };
const surroundings = (extra: Partial<PlantedSurroundings> = {}): PlantedSurroundings => ({
  found: true,
  name: box(20, 100, 150, 60),
  vessel: box(10, 40, 300, 400),
  neighbours: [{ label: "form", box: box(182, 110, 120, 40) }],
  holders: [
    {
      label: "span",
      clipsX: false,
      clipsY: false,
      scrollWidth: 150,
      clientWidth: 150,
      scrollHeight: 60,
      clientHeight: 60,
    },
  ],
  ...extra,
});

test("a row that names its vessel holds while its element is inside the vessel, and is red when it is outside, has no vessel, or no element holds the word", () => {
  assert.deepEqual(plantedBesideProblems([BESIDE_ROW], [surroundings()]), []);
  // One px past an edge is rounding; two is outside.
  assert.deepEqual(
    plantedBesideProblems(
      [BESIDE_ROW],
      [surroundings({ name: box(20, 100, 291, 60), neighbours: [FAR_NEIGHBOUR] })],
    ),
    [],
  );
  for (const name of [box(20, 100, 292, 60), box(8, 100, 150, 60), box(20, 382, 150, 60)]) {
    assert.deepEqual(
      plantedBesideProblems([BESIDE_ROW], [surroundings({ name, neighbours: [FAR_NEIGHBOUR] })]),
      ["name: outside its vessel [data-testid=vessel] on f"],
    );
  }
  assert.deepEqual(plantedBesideProblems([BESIDE_ROW], [surroundings({ vessel: null })]), [
    "name: no vessel [data-testid=vessel] around it on f",
  ]);
  assert.deepEqual(plantedBesideProblems([BESIDE_ROW], [surroundings({ found: false })]), [
    "name: no rendered element holds the planted word on f",
  ]);
  assert.deepEqual(plantedBesideProblems([BESIDE_ROW], []), [
    "name: no rendered element holds the planted word on f",
  ]);
});

test("a row that names its vessel is red when its element crosses a neighbour, and when nothing is drawn beside it", () => {
  // Touching edges and a neighbour on the next line do not cross.
  assert.deepEqual(
    plantedBesideProblems(
      [BESIDE_ROW],
      [
        surroundings({
          neighbours: [
            { label: "chip", box: box(170, 100, 60, 24) },
            { label: "share", box: box(20, 160, 280, 44) },
          ],
        }),
      ],
    ),
    [],
  );
  assert.deepEqual(
    plantedBesideProblems(
      [BESIDE_ROW],
      [
        surroundings({
          neighbours: [
            { label: "chip", box: box(120, 110, 60, 24) },
            { label: "share", box: box(240, 110, 60, 44) },
          ],
        }),
      ],
    ),
    ["name: over its neighbour chip on f"],
  );
  assert.deepEqual(plantedBesideProblems([BESIDE_ROW], [surroundings({ neighbours: [] })]), [
    "name: nothing is drawn beside it on f",
  ]);
});

test("a row that names its vessel is red when a box around the word cuts it: one line with an ellipsis, a clamp at two lines — and a box that clips nothing never is", () => {
  const holder = surroundings().holders[0];
  assert.ok(holder !== undefined);
  // `truncate`: the word runs 458px inside a 128px box that hides it.
  assert.deepEqual(
    plantedBesideProblems(
      [BESIDE_ROW],
      [
        surroundings({
          holders: [{ ...holder, clipsX: true, clipsY: true, scrollWidth: 458, clientWidth: 128 }],
        }),
      ],
    ),
    ["name: span cuts the word on f (content 458×60 in a box of 128×60)"],
  );
  // `line-clamp-2`: five lines of content in a box two lines tall.
  assert.deepEqual(
    plantedBesideProblems(
      [BESIDE_ROW],
      [
        surroundings({
          holders: [
            holder,
            {
              ...holder,
              label: "button",
              clipsX: true,
              clipsY: true,
              scrollHeight: 128,
              clientHeight: 51,
            },
          ],
        }),
      ],
    ),
    ["name: button cuts the word on f (content 150×128 in a box of 150×51)"],
  );
  // A box that clips but holds its content, to the px of rounding.
  assert.deepEqual(
    plantedBesideProblems(
      [BESIDE_ROW],
      [
        surroundings({
          holders: [{ ...holder, clipsX: true, clipsY: true, scrollWidth: 151, scrollHeight: 61 }],
        }),
      ],
    ),
    [],
  );
  // No clip, no cut: a line taller than its box is the face's font, and wider content is reading 5's.
  assert.deepEqual(
    plantedBesideProblems(
      [BESIDE_ROW],
      [surroundings({ holders: [{ ...holder, scrollWidth: 458, scrollHeight: 66 }] })],
    ),
    [],
  );
});

test("the lane reads a vessel-naming row at each width that row is read at, on the page already open", () => {
  assert.match(
    LANE_SPEC,
    /row\.beside !== undefined && \(size === PLANTED_WORD_VIEWPORT \|\| row\.wide === true\)/,
  );
  assert.match(
    LANE_SPEC,
    /\.soft\(\s*plantedBesideProblems\(beside, surroundings\),[^)]+\)\s*\.toEqual\(\[\]\);/,
  );
  assert.equal(
    LANE_SPEC.split("collectPlantedSurroundings").length - 1,
    2,
    "one import, one call inside the planted word's loop of widths",
  );
  assert.ok(
    LANE_SPEC.indexOf("page.evaluate(collectPlantedSurroundings") >
      LANE_SPEC.indexOf("for (const size of widths) {"),
  );
});

test("the switch-table rows are the four faces that draw a notification table and the invitations table: switches on the two with belongings, a stacking width by the columns drawn, one-line columns beside the address", () => {
  assert.deepEqual(
    SWITCH_TABLE_ROWS.map(
      (row) =>
        `${row.face} ${row.testId} ${row.switches ? "switches" : "notes"} ${row.stacksUnder ?? "never"}${row.oneLineColumns === undefined ? "" : ` one-line ${row.oneLineColumns.join(",")}`}`,
    ),
    [
      // Mail, push and SMS: three channel columns.
      "equipped-settings-notifications notifications-table switches 384",
      // Mail and push.
      "admin-settings-notifications notifications-table switches 320",
      // Mail and SMS.
      "candidate-settings-notifications notifications-table notes 320",
      // Mail alone.
      "staff-settings-notifications notifications-table notes never",
      // Address, role, invited on, expires, menu: the role and the two dates hold a line.
      "admin-org-members-invites org-invites-table notes 672 one-line 1,2,3",
    ],
  );
  assert.deepEqual(switchTableRowsProblems(SWITCH_TABLE_ROWS, faces), []);
});

test("the switch-table shape judge names an unknown face, an empty test id, a second row for a face and a width that is none", () => {
  assert.deepEqual(
    switchTableRowsProblems(
      [
        { face: "no-such-face", testId: "a", switches: true },
        { face: "equipped-settings-notifications", testId: " ", switches: true },
        { face: "equipped-settings-notifications", testId: "b", switches: false, stacksUnder: 0 },
        { face: "admin-org-members", testId: "c", switches: false, oneLineColumns: [] },
        { face: "admin-org-profile", testId: "d", switches: false, oneLineColumns: [1, 1] },
        { face: "admin-org-auth", testId: "e", switches: false, oneLineColumns: [-1] },
      ],
      faces,
    ),
    [
      "row 1: unknown face no-such-face",
      "row 2: empty test id",
      "row 3: a second row for equipped-settings-notifications",
      "row 3: a stacking width of 0",
      "row 4: one-line columns []",
      "row 5: one-line columns [1,1]",
      "row 6: one-line columns [-1]",
    ],
  );
});

test("a table of switches is red when it is missing, wider than its box, without a switch it should draw, or a switch is off its line", () => {
  const row = { face: "f", testId: "t", switches: true };
  const one = (lines: number) => ({ label: "mail", lines });
  const reading = (contentWidth: number, switches: { label: string; lines: number }[]) => ({
    found: true,
    contentWidth,
    boxWidth: 288,
    headingRow: true,
    switches,
    cells: [],
  });
  assert.deepEqual(switchTableProblems(row, reading(288, [one(1), one(1)])), []);
  // One whole px is a rounded glyph overhang, the lane's tolerance everywhere.
  assert.deepEqual(switchTableProblems(row, reading(289, [one(1)])), []);
  assert.deepEqual(switchTableProblems(row, reading(326, [one(1)])), [
    "t: the table is 326 in a box of 288 (+38)",
  ]);
  assert.deepEqual(switchTableProblems(row, reading(288, [one(1), one(2)])), [
    "t: the switch “mail” draws its word on 2 lines",
  ]);
  // A switch with no drawn word is not one line either.
  assert.deepEqual(switchTableProblems(row, reading(288, [one(0)])), [
    "t: the switch “mail” draws its word on 0 lines",
  ]);
  assert.deepEqual(switchTableProblems(row, reading(288, [])), ["t: no switch in the table on f"]);
  assert.deepEqual(switchTableProblems({ ...row, switches: false }, reading(288, [])), []);
  assert.deepEqual(
    switchTableProblems(row, {
      found: false,
      contentWidth: 0,
      boxWidth: 0,
      headingRow: false,
      switches: [],
      cells: [],
    }),
    ["t: no rendered table on f"],
  );
});

test("a table of switches stacks exactly where its box is under its row's width: the heading row is the reading", () => {
  const row = { face: "f", testId: "t", switches: false, stacksUnder: 320 };
  const reading = (boxWidth: number, headingRow: boolean) => ({
    found: true,
    contentWidth: boxWidth,
    boxWidth,
    headingRow,
    switches: [],
    cells: [],
  });
  assert.deepEqual(switchTableProblems(row, reading(319, false)), []);
  assert.deepEqual(switchTableProblems(row, reading(320, true)), []);
  assert.deepEqual(switchTableProblems(row, reading(319, true)), [
    "t: a box of 319 is under 320 and the table still draws its heading row",
  ]);
  assert.deepEqual(switchTableProblems(row, reading(320, false)), [
    "t: a box of 320 holds the columns and no heading row is drawn",
  ]);
  // A row with no stacking width draws its heading row at every width.
  const never = { face: "f", testId: "t", switches: false };
  assert.deepEqual(switchTableProblems(never, reading(120, true)), []);
  assert.deepEqual(switchTableProblems(never, reading(120, false)), [
    "t: a box of 120 holds the columns and no heading row is drawn",
  ]);
});

test("a table holds its named columns to one line in the column form, heading and cells, and is not read in the stack", () => {
  const row = { face: "f", testId: "t", switches: false, stacksUnder: 672, oneLineColumns: [1] };
  const cell = (column: number, heading: boolean, lines: number) => ({
    column,
    heading,
    text: heading ? "Role" : "Member",
    lines,
  });
  const reading = (boxWidth: number, headingRow: boolean, cells: ReturnType<typeof cell>[]) => ({
    found: true,
    contentWidth: boxWidth,
    boxWidth,
    headingRow,
    switches: [],
    cells,
  });
  // The address column may fold; the named one may not.
  assert.deepEqual(
    switchTableProblems(
      row,
      reading(700, true, [
        cell(0, true, 1),
        cell(1, true, 1),
        cell(0, false, 3),
        cell(1, false, 1),
      ]),
    ),
    [],
  );
  assert.deepEqual(
    switchTableProblems(row, reading(700, true, [cell(1, true, 2), cell(1, false, 2)])),
    ["t: column 1 draws “Role” on 2 lines", "t: column 1 draws “Member” on 2 lines"],
  );
  // A cell that draws nothing is not one line, and a column with nothing to read is red.
  assert.deepEqual(
    switchTableProblems(row, reading(700, true, [cell(1, true, 1), cell(1, false, 0)])),
    ["t: column 1 draws “Member” on 0 lines"],
  );
  assert.deepEqual(switchTableProblems(row, reading(700, true, [cell(1, true, 1)])), [
    "t: column 1 has no heading or no cell to read",
  ]);
  // The stack folds its fact line between its words on purpose.
  assert.deepEqual(switchTableProblems(row, reading(535, false, [cell(1, false, 2)])), []);
});

test("the lane reads a named face's table of switches at every stop, on the page already open, and judges every reading", () => {
  // Read beside reading 5, inside the loop over the stops: no opening, no resize of its own.
  assert.match(
    LANE_SPEC,
    /const contents = await page\.evaluate\(collectBoxContents, \["body"\]\);\s*const switchTable =\s*switchRow === undefined\s*\? undefined\s*: await page\.evaluate\(collectSwitchTable, switchRow\.testId\);/,
  );
  assert.match(
    LANE_SPEC,
    /const switchRow = SWITCH_TABLE_ROWS\.find\(\(row\) => row\.face === target\.id\);/,
  );
  assert.match(
    LANE_SPEC,
    /if \(switchRow !== undefined && switchTable !== undefined\) \{\s*expect\s*\.soft\(\s*switchTableProblems\(switchRow, switchTable\),[^)]+\)\s*\.toEqual\(\[\]\);/,
  );
  assert.equal(LANE_SPEC.split("collectSwitchTable").length - 1, 2, "one import, one call");
  assert.equal(LANE_SPEC.split("openStableTarget(").length - 1, 1, "one opening a locale");
});

test("the lane reads every select a face draws at every stop, on the page already open, and judges every reading with nothing held", () => {
  // Read last at the stop, inside the loop over the stops: no opening, no press, no resize of its own.
  assert.match(
    LANE_SPEC,
    /await page\.evaluate\(collectOneLineButtons, buttonRows\);\s*\/\/[^\n]*\n\s*const selects = await page\.evaluate\(collectSelectTexts, \["body"\]\);\s*measurements\.push\(/,
  );
  // The default held list, which is empty: no second argument.
  assert.match(
    LANE_SPEC,
    /expect\s*\.soft\(\s*selectTextProblems\(selects\),[^)]+\)\s*\.toEqual\(\[\]\);/,
  );
  assert.equal(LANE_SPEC.split("collectSelectTexts").length - 1, 2, "one import, one call");
});

test("the one-line-button rows are the five short buttons on the five faces that draw them unpressed: two of them in a row that wraps", () => {
  assert.deepEqual(
    ONE_LINE_BUTTON_ROWS.map(
      (row) =>
        `${row.face} ${row.testId}${row.prefix === true ? "*" : ""} ${row.row ?? "one line"}`,
    ),
    [
      "staff-job-brief posting-save one line",
      "staff-job-brief posting-description-rewrite-run wraps",
      "staff-jobs-new import-url-add one line",
      "staff-evaluate-detail evaluation-rewrite* wraps",
      "staff-evaluate-panel evaluation-rewrite* wraps",
      "admin-org-members-invites org-invite-menu-* one line",
    ],
  );
  assert.deepEqual(oneLineButtonRowsProblems(ONE_LINE_BUTTON_ROWS, faces), []);
});

test("the one-line-button shape judge names an unknown face, an empty test id and a button named twice on a face", () => {
  assert.deepEqual(
    oneLineButtonRowsProblems(
      [
        { face: "no-such-face", testId: "a" },
        { face: "staff-job-brief", testId: " " },
        { face: "staff-job-brief", testId: "b" },
        { face: "staff-job-brief", testId: "b", row: "wraps" },
        { face: "staff-jobs-new", testId: "b" },
      ],
      faces,
    ),
    [
      "row 1: unknown face no-such-face",
      "row 2: empty test id",
      "row 4: a second row for b on staff-job-brief",
    ],
  );
});

test("a short button is red when it is missing, does not wear nowrap or draws its word on any count of lines but one", () => {
  const row = { face: "f", testId: "t" };
  const reading = (over: Partial<OneLineButtonReading>): OneLineButtonReading => ({
    testId: "t",
    whiteSpace: "nowrap",
    lines: 1,
    rowWrap: "nowrap",
    rowLeft: 20,
    rowRight: 300,
    left: 100,
    right: 180,
    place: "beside",
    ...over,
  });
  // Without `row`, the parent's wrap and the button's place are not read.
  assert.deepEqual(oneLineButtonProblems(row, [reading({})]), []);
  assert.deepEqual(oneLineButtonProblems(row, []), ["t: no rendered button on f"]);
  // A word that happens to fit is still red: the shape is the reading, not the font's width.
  assert.deepEqual(oneLineButtonProblems(row, [reading({ whiteSpace: "normal" })]), [
    "t: white-space is normal, not nowrap",
  ]);
  // The line count is its own clause: a child that folds the word inside a nowrap button.
  assert.deepEqual(oneLineButtonProblems(row, [reading({ lines: 2 })]), [
    "t: the word is drawn on 2 lines",
  ]);
  assert.deepEqual(oneLineButtonProblems(row, [reading({ lines: 0 })]), [
    "t: the word is drawn on 0 lines",
  ]);
  // Every rendered button of a prefix row is judged, each under its own test id.
  assert.deepEqual(
    oneLineButtonProblems(row, [reading({}), reading({ testId: "t-2", whiteSpace: "normal" })]),
    ["t-2: white-space is normal, not nowrap"],
  );
});

test("a row that wraps holds its button at the row's end beside its neighbour and at the row's start under it, within one px", () => {
  const row = { face: "f", testId: "t", row: "wraps" } as const;
  const reading = (over: Partial<OneLineButtonReading>): OneLineButtonReading => ({
    testId: "t",
    whiteSpace: "nowrap",
    lines: 1,
    rowWrap: "wrap",
    rowLeft: 20,
    rowRight: 300,
    left: 220,
    right: 300,
    place: "beside",
    ...over,
  });
  assert.deepEqual(oneLineButtonProblems(row, [reading({})]), []);
  assert.deepEqual(oneLineButtonProblems(row, [reading({ right: 299.2 })]), []);
  assert.deepEqual(oneLineButtonProblems(row, [reading({ left: 180, right: 260 })]), [
    "t: beside its neighbour, the button ends at 260 in a row that ends at 300",
  ]);
  assert.deepEqual(
    oneLineButtonProblems(row, [reading({ place: "under", left: 20, right: 100 })]),
    [],
  );
  assert.deepEqual(
    oneLineButtonProblems(row, [reading({ place: "under", left: 20.8, right: 100.8 })]),
    [],
  );
  // Moved under its neighbour and still pushed to the row's end.
  assert.deepEqual(oneLineButtonProblems(row, [reading({ place: "under" })]), [
    "t: under its neighbour, the button starts at 220 in a row that starts at 20",
  ]);
  // The button keeps its one line and the row no longer wraps: red on the row alone.
  assert.deepEqual(oneLineButtonProblems(row, [reading({ rowWrap: "nowrap" })]), [
    "t: the row's flex-wrap is nowrap, not wrap",
  ]);
  assert.deepEqual(oneLineButtonProblems(row, [reading({ place: "alone" })]), [
    "t: nothing is drawn before the button in its row",
  ]);
});

test("the lane reads a named face's short buttons at every stop, on the page already open, and judges every row's reading", () => {
  // Read beside the switch table, inside the loop over the stops: no opening, no resize, no press of its own.
  assert.match(
    LANE_SPEC,
    /await page\.evaluate\(collectSwitchTable, switchRow\.testId\);\s*const oneLineButtons =\s*buttonRows\.length === 0\s*\? undefined\s*: await page\.evaluate\(collectOneLineButtons, buttonRows\);/,
  );
  assert.match(
    LANE_SPEC,
    /const buttonRows = ONE_LINE_BUTTON_ROWS\.filter\(\(row\) => row\.face === target\.id\);/,
  );
  // A row with no reading is judged over an empty list, which is red.
  assert.match(
    LANE_SPEC,
    /for \(const \[index, row\] of buttonRows\.entries\(\)\) \{\s*expect\s*\.soft\(\s*oneLineButtonProblems\(row, oneLineButtons\?\.\[index\] \?\? \[\]\),[^)]+\)\s*\.toEqual\(\[\]\);/,
  );
  assert.equal(LANE_SPEC.split("collectOneLineButtons").length - 1, 2, "one import, one call");
  for (const press of [".click(", ".fill(", ".press(", ".hover(", ".goto("])
    assert.equal(LANE_SPEC.includes(press), false, `the lane never calls ${press}`);
});

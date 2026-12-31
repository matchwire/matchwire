import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  COARSE_CROSSING_HOLDS,
  COARSE_TARGET_EXEMPTIONS,
  COARSE_TARGET_MIN_PX,
  type CoarseCrossingHold,
  type CoarseTargetExemption,
  CONTENT_WIDTH_SELECTOR,
  crossingHoldsOnFace,
  crossingHoldTableProblems,
  EDGE_BAND_TOLERANCE_PX,
  exemptionTableProblems,
  fineBoxMismatches,
  type MeasuredTarget,
  NARROW_COARSE_STOP,
  narrowerThanOwnContent,
  overlappingTargets,
  PRESSABLE_TARGET_SELECTOR,
  REPAIRED_TARGET_SELECTORS,
  reExemptedTargets,
  sameLayer,
  SPACED_COARSE_STOP,
  staleCrossingHolds,
  staleExemptionsOnFace,
  undersizedTargets,
  WIDE_COARSE_STOP,
} from "./target-size.ts";
import { stableScanTargets } from "./vrt-inventory-ids.ts";

const INVENTORY_PATH = resolve(dirname(fileURLToPath(import.meta.url)), "vrt-inventory.ts");
// Use the axe guard's TypeScript reader to get the IDs without loading
// the inventory's seeder and its database dependencies.
const faces = new Set(stableScanTargets(readFileSync(INVENTORY_PATH, "utf8")).map((t) => t.id));

const box = (x: number, y: number, width: number, height: number) => ({ x, y, width, height });
const target = (
  label: string,
  hit: ReturnType<typeof box>,
  extra: Partial<MeasuredTarget> = {},
): MeasuredTarget => ({
  label,
  own: hit,
  hit,
  face: null,
  exemption: null,
  repaired: false,
  ...extra,
});

test("the exemption table is well-formed and names no kind this layer repaired", () => {
  assert.deepEqual(exemptionTableProblems(COARSE_TARGET_EXEMPTIONS, faces), []);
  assert.equal(COARSE_TARGET_MIN_PX, 44);
});

test("the table judge reddens an empty selector, an invalid issue reference, an unknown face, a duplicate and a repaired kind", () => {
  const rows: CoarseTargetExemption[] = [
    { selector: "", issue: "#1", face: "staff-company", reason: "x" },
    { selector: ".a", issue: "TODO", face: "staff-company", reason: "x" },
    { selector: ".b", issue: "#2", face: "nowhere", reason: "x" },
    { selector: ".b", issue: "#2", face: "staff-company", reason: "" },
    { selector: REPAIRED_TARGET_SELECTORS[0], issue: "#3", face: "staff-company", reason: "x" },
  ];
  const problems = exemptionTableProblems(rows, faces);
  assert.equal(problems.length, 6, problems.join("\n"));
  assert.match(problems[0] as string, /empty selector/);
  assert.match(problems[1] as string, /#<n>/);
  assert.match(problems[2] as string, /unknown face/);
  assert.match(problems[3] as string, /empty reason/);
  assert.match(problems[4] as string, /duplicate selector/);
  assert.match(problems[5] as string, /re-exempts a repaired kind/);
});

test("the exemption table is empty, and a row for a repaired kind is refused on it", () => {
  assert.deepEqual([...COARSE_TARGET_EXEMPTIONS], []);
  // The table's shrink-only discipline holds whatever it carries: a row for a
  // kind this layer repaired is refused by the judge, alone and after another
  // row alike.
  const repairedRow = {
    selector: ".coarse-hit-target",
    issue: "#1",
    face: "staff-company",
    reason: "x",
  };
  assert.deepEqual(exemptionTableProblems([...COARSE_TARGET_EXEMPTIONS, repairedRow], faces), [
    "row 1: re-exempts a repaired kind .coarse-hit-target",
  ]);
  const standingRow = { selector: ".a", issue: "#2", face: "staff-company", reason: "x" };
  assert.deepEqual(exemptionTableProblems([standingRow, repairedRow], faces), [
    "row 2: re-exempts a repaired kind .coarse-hit-target",
  ]);
});

test("the Button face's one-axis class is a repaired kind too: a row naming it is refused", () => {
  const heightRow = {
    selector: CONTENT_WIDTH_SELECTOR,
    issue: "#1",
    face: "staff-company",
    reason: "x",
  };
  assert.equal(CONTENT_WIDTH_SELECTOR, ".coarse-hit-height");
  assert.deepEqual(exemptionTableProblems([heightRow], faces), [
    "row 1: re-exempts a repaired kind .coarse-hit-height",
  ]);
});

test("a content-width element is red only when it is narrower than its own content by more than half a px", () => {
  const readings = [
    { label: "button “Polish”", width: 48.4, minContent: 95.5 },
    { label: "button “Save”", width: 61.4, minContent: 61.4 },
    { label: "button “Add”", width: 54.6, minContent: 55 },
    { label: "button “Rewrite”", width: 76.4, minContent: 77 },
    { label: "a “Open”", width: 223, minContent: 60 },
  ];
  assert.deepEqual(narrowerThanOwnContent(readings), [
    "button “Polish”: 48.4 wide, its content asks for 95.5 (-47.1)",
    "button “Rewrite”: 76.4 wide, its content asks for 77 (-0.6)",
  ]);
  assert.deepEqual(narrowerThanOwnContent([]), []);
});

test("the second coarse stop is English at 320", () => {
  assert.deepEqual(NARROW_COARSE_STOP, { locale: "en", viewport: { width: 320, height: 800 } });
});

test("the third coarse stop is English at 1024 and the fourth is English at 768", () => {
  assert.deepEqual(WIDE_COARSE_STOP, { locale: "en", viewport: { width: 1024, height: 768 } });
  assert.deepEqual(SPACED_COARSE_STOP, { locale: "en", viewport: { width: 768, height: 800 } });
  // One opening serves all three English stops.
  assert.equal(WIDE_COARSE_STOP.locale, NARROW_COARSE_STOP.locale);
  assert.equal(SPACED_COARSE_STOP.locale, NARROW_COARSE_STOP.locale);
});

test("the repaired kinds are the six outer boxes plus the two classes themselves, and the pressable list names each role once", () => {
  assert.deepEqual(
    [...REPAIRED_TARGET_SELECTORS],
    [
      '[data-testid$="ref-chip"]',
      '[role="tab"][data-orientation]',
      "nav[aria-label] a[data-state]",
      'label:has(input[type="checkbox"])',
      'label:has(input[type="radio"])',
      '[data-testid="dialog-close"]',
      ".coarse-hit-target",
      ".coarse-hit-height",
    ],
  );
  const parts = PRESSABLE_TARGET_SELECTOR.split(", ");
  assert.equal(new Set(parts).size, parts.length);
  for (const needed of ["a[href]", "button", 'input[type="checkbox"]', 'input[type="radio"]'])
    assert.ok(parts.includes(needed), needed);
  // Text fields are targets too (D-211): each in this list exactly once.
  for (const field of ["input", "select", "textarea", '[role="combobox"]'])
    assert.equal(parts.filter((part) => part === field).length, 1, field);
});

test("a respelled exemption row is caught where it matters: the exempt element is still a repaired kind", () => {
  const rows: CoarseTargetExemption[] = [
    { selector: "button[role=tab]", issue: "#1", face: "staff-company", reason: "respelled" },
    { selector: ".ok", issue: "#2", face: "staff-company", reason: "x" },
  ];
  const targets = [
    target('button[role="tab"] “Write”', box(0, 0, 50, 39), { exemption: 0, repaired: true }),
    target("a.ok", box(0, 50, 50, 20), { exemption: 1, repaired: false }),
    target('button[data-testid="job-ref-chip"]', box(0, 100, 99, 44), { repaired: true }),
  ];
  assert.deepEqual(reExemptedTargets(targets, rows), [
    'button[role="tab"] “Write”: repaired target still matches exemption #1 button[role=tab]',
  ]);
});

test("undersized reads the hit box, skips exempt rows, and names the box", () => {
  const targets = [
    target("a “ok”", box(0, 0, 44, 44)),
    target("b “short”", box(0, 50, 100, 28.9)),
    target("c “narrow”", box(0, 100, 16, 44)),
    target("d “exempt”", box(0, 150, 10, 10), { exemption: 0 }),
  ];
  assert.deepEqual(undersizedTargets(targets, 44), [
    "b “short”: 100×28.9 @0,50",
    "c “narrow”: 16×44 @0,100",
  ]);
});

test("overlap reports crossing pairs with a non-exempt side and tolerates a shared edge", () => {
  const a = target("a", box(0, 0, 44, 44));
  const edge = target("edge", box(44, 0, 44, 44));
  const inside = target("inside", box(10, 10, 44, 44));
  const exemptA = target("ea", box(200, 0, 44, 44), { exemption: 0 });
  const exemptB = target("eb", box(210, 0, 44, 44), { exemption: 1 });
  assert.deepEqual(overlappingTargets([a, edge]), []);
  assert.deepEqual(overlappingTargets([a, inside]), ["a (44×44 @0,0) × inside (44×44 @10,10)"]);
  assert.deepEqual(overlappingTargets([exemptA, exemptB]), []);
  assert.equal(overlappingTargets([exemptA, target("grown", box(205, 0, 44, 44))]).length, 1);
});

test("fine mismatches compare the outer box with the face only where a face is recorded", () => {
  const same = target("same", box(0, 0, 120, 28.9), { face: box(0, 0, 120, 28.9) });
  const grown = target("grown", box(0, 0, 120, 44), { face: box(0, 7.5, 120, 28.9) });
  const faceless = target("faceless", box(0, 0, 10, 10));
  assert.deepEqual(fineBoxMismatches([same, faceless]), []);
  assert.deepEqual(fineBoxMismatches([grown]), [
    "grown: target 120×44 @0,0 vs face 120×28.9 @0,7.5",
  ]);
});

test("a row declared on a face is stale there when no target matched it", () => {
  const rows: CoarseTargetExemption[] = [
    { selector: ".x", issue: "#1", face: "staff-company", reason: "x" },
    { selector: ".y", issue: "#2", face: "staff-company", reason: "y" },
    { selector: ".z", issue: "#3", face: "staff-inbox", reason: "z" },
  ];
  const targets = [target("x", box(0, 0, 10, 10), { exemption: 0 })];
  assert.deepEqual(staleExemptionsOnFace("staff-company", targets, rows), [
    "#2 .y: staff-company: no matching element (stale)",
  ]);
  assert.deepEqual(staleExemptionsOnFace("staff-inbox", [], rows), [
    "#3 .z: staff-inbox: no matching element (stale)",
  ]);
});

test("the crossing hold table is empty, and its face filter still reads a table that carries rows", () => {
  assert.deepEqual([...COARSE_CROSSING_HOLDS], []);
  assert.deepEqual(crossingHoldTableProblems(COARSE_CROSSING_HOLDS, faces), []);
  assert.deepEqual(crossingHoldsOnFace("onboarding-conditions", COARSE_CROSSING_HOLDS), []);
  const rows: CoarseCrossingHold[] = [
    { selector: ".a", issue: "#1", face: "onboarding-conditions", reason: "x" },
    { selector: ".b", issue: "#2", face: "staff-company", reason: "y" },
  ];
  assert.deepEqual(
    crossingHoldsOnFace("onboarding-conditions", rows).map((row) => row.selector),
    [".a"],
  );
  assert.deepEqual(crossingHoldsOnFace("candidate-conditions", rows), []);
});

test("an edge band and the flow are two layers: the pair CI reported under the onboarding band is not a crossing", () => {
  assert.equal(EDGE_BAND_TOLERANCE_PX, 1);
  // The pair the Linux lane reported at 390: the side-job field in the flow, the band's button over it.
  const sideJob = (extra: Partial<MeasuredTarget> = {}) =>
    target("conditions-side-job", box(45, 802.4, 224, 44), extra);
  const next = (extra: Partial<MeasuredTarget> = {}) =>
    target("onboarding-conditions-next", box(195, 788, 156, 44), extra);
  assert.deepEqual(overlappingTargets([sideJob({ layer: null }), next({ layer: 0 })]), []);
  // A target that carries no layer reads as the flow.
  assert.deepEqual(overlappingTargets([sideJob(), next({ layer: 0 })]), []);
  assert.equal(sameLayer({}, { layer: null }), true);
  assert.equal(sameLayer({ layer: 0 }, { layer: 0 }), true);
  assert.equal(sameLayer({ layer: 0 }, { layer: 1 }), false);
  assert.equal(sameLayer({ layer: 0 }, {}), false);
  // A target that overhangs its band is compared with the band's targets, the flow's and another band's.
  assert.equal(sameLayer({ layer: "every" }, { layer: 0 }), true);
  assert.equal(sameLayer({ layer: null }, { layer: "every" }), true);
  assert.equal(sameLayer({ layer: "every" }, { layer: "every" }), true);
  assert.deepEqual(overlappingTargets([sideJob({ layer: null }), next({ layer: "every" })]), [
    "conditions-side-job (224×44 @45,802.4) × onboarding-conditions-next (156×44 @195,788)",
  ]);
  assert.deepEqual(overlappingTargets([sideJob({ layer: 1 }), next({ layer: "every" })]), [
    "conditions-side-job (224×44 @45,802.4) × onboarding-conditions-next (156×44 @195,788)",
  ]);
  // The same boxes with both in the flow cross, and so do both in one band.
  assert.deepEqual(overlappingTargets([sideJob({ layer: null }), next({ layer: null })]), [
    "conditions-side-job (224×44 @45,802.4) × onboarding-conditions-next (156×44 @195,788)",
  ]);
  assert.deepEqual(overlappingTargets([sideJob({ layer: 0 }), next({ layer: 0 })]), [
    "conditions-side-job (224×44 @45,802.4) × onboarding-conditions-next (156×44 @195,788)",
  ]);
  // Two different bands are two layers too (a top band over a bottom band's box).
  assert.deepEqual(overlappingTargets([sideJob({ layer: 0 }), next({ layer: 1 })]), []);
});

test("the size reading never looks at the layer: a band's button under 44 is reported like any other", () => {
  assert.deepEqual(
    undersizedTargets(
      [
        target("onboarding-profile-next", box(224.3, 753.8, 56.7, 34.3), { layer: 0 }),
        target("flow", box(0, 0, 44, 30), { layer: null }),
      ],
      44,
    ),
    ["onboarding-profile-next: 56.7×34.3 @224.3,753.8", "flow: 44×30 @0,0"],
  );
});

test("the two browser-side collectors spell the edge-band rule identically", () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const rule = (file: string) => {
    const source = readFileSync(resolve(here, file), "utf8");
    const from = source.indexOf("const bands = new Map");
    const to = source.indexOf("return null;", from);
    assert.ok(from > 0 && to > from, file);
    assert.equal(source.indexOf("const bands = new Map", from + 1), -1, file);
    return source.slice(from, to).replace(/\s+/g, " ");
  };
  assert.equal(rule("target-size.ts"), rule("reflow-geometry.ts"));
});

test("the hold table judge reddens an empty selector, an invalid issue reference, an unknown face, an empty reason and a row twice", () => {
  const rows: CoarseCrossingHold[] = [
    { selector: "", issue: "#1", face: "staff-company", reason: "x" },
    { selector: ".a", issue: "TODO", face: "staff-company", reason: "x" },
    { selector: ".b", issue: "#2", face: "nowhere", reason: "x" },
    { selector: ".c", issue: "#2", face: "staff-company", reason: "" },
    { selector: ".c", issue: "#2", face: "staff-company", reason: "x" },
    { selector: ".c", issue: "#2", face: "staff-inbox", reason: "x" },
  ];
  const problems = crossingHoldTableProblems(rows, faces);
  assert.equal(problems.length, 5, problems.join("\n"));
  assert.match(problems[0] as string, /row 1: empty selector/);
  assert.match(problems[1] as string, /row 2: issue must be #<n>/);
  assert.match(problems[2] as string, /row 3: unknown face/);
  assert.match(problems[3] as string, /row 4: empty reason/);
  assert.match(problems[4] as string, /row 5: duplicate row staff-company \.c/);
});

test("a hold silences a crossing with exactly one held side, and nothing else", () => {
  const band = target("band", box(195, 788, 156, 44), { crossingHold: 0 });
  const under = target("under", box(45, 802.4, 224, 44));
  const other = target("other", box(60, 810, 44, 44));
  const band2 = target("band2", box(300, 788, 100, 44), { crossingHold: 1 });
  assert.deepEqual(overlappingTargets([band, under]), []);
  // The same pair with no hold asked for is the red the lane reported.
  assert.deepEqual(overlappingTargets([target("band", box(195, 788, 156, 44)), under]), [
    "band (156×44 @195,788) × under (224×44 @45,802.4)",
  ]);
  // The other face's pair: the narrower band button over the same field.
  const skip = (extra: Partial<MeasuredTarget> = {}) =>
    target("skip", box(223, 788, 128, 44), extra);
  assert.deepEqual(overlappingTargets([under, skip({ crossingHold: 0 })]), []);
  assert.deepEqual(overlappingTargets([under, skip()]), [
    "under (224×44 @45,802.4) × skip (128×44 @223,788)",
  ]);
  // Two unheld targets on a held face still cross, and so do two held ones.
  assert.deepEqual(overlappingTargets([under, other]), [
    "under (224×44 @45,802.4) × other (44×44 @60,810)",
  ]);
  assert.deepEqual(overlappingTargets([band, band2]), [
    "band (156×44 @195,788) × band2 (100×44 @300,788)",
  ]);
  // A hold never reaches the size reading.
  assert.deepEqual(
    undersizedTargets([target("small", box(0, 0, 20, 20), { crossingHold: 0 })], 44),
    ["small: 20×20 @0,0"],
  );
});

test("a hold is stale on its face when no target matched its selector, crossing or not", () => {
  const faceHolds: CoarseCrossingHold[] = [
    { selector: ".x", issue: "#1", face: "staff-company", reason: "x" },
    { selector: ".y", issue: "#2", face: "staff-company", reason: "y" },
  ];
  const targets = [
    target("x", box(0, 0, 44, 44), { crossingHold: 0 }),
    target("z", box(0, 50, 44, 44)),
  ];
  assert.deepEqual(staleCrossingHolds(targets, faceHolds), [
    "#2 .y: staff-company: no matching element (stale)",
  ]);
  assert.deepEqual(staleCrossingHolds(targets, []), []);
});

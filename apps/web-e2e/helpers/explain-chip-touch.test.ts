import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  chipCrossings,
  EXPLAIN_CHIP_TOUCH_CALL_NAME,
  EXPLAIN_CHIP_TOUCH_ROWS,
  type ExplainChipReading,
  type ExplainChipScene,
  explainChipProblems,
  type SkillPillScene,
  skillPillProblems,
} from "./explain-chip-touch.ts";
import type { MeasuredTarget } from "./target-size.ts";
import { typedValueFoldCallProblems } from "./typed-value-fold.ts";

/**
 * The table of explained chips read under touch (D-327), and the journeys
 * that read it. The readings run in the e2e lane, inside the journeys; what
 * is held here is that every row is well formed, that every row is still
 * read, once, by the journey it names, and that the judge names each shape a
 * chip can lose its form in.
 */

const TESTS = resolve(dirname(fileURLToPath(import.meta.url)), "../tests");

function specFiles(): { name: string; text: string }[] {
  return readdirSync(TESTS, { recursive: true, encoding: "utf8" })
    .filter((path) => path.endsWith(".ts"))
    .sort()
    .map((path) => ({
      name: relative(TESTS, resolve(TESTS, path)),
      text: readFileSync(resolve(TESTS, path), "utf8"),
    }));
}

test("every explained-chip row has its own name, chips to read and at least one of them", () => {
  const ids = EXPLAIN_CHIP_TOUCH_ROWS.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const row of EXPLAIN_CHIP_TOUCH_ROWS) {
    assert.notEqual(row.chips.trim(), "", `${row.id} names no chips`);
    assert.ok(row.least >= 1, `${row.id} reads no chip`);
  }
});

test("every explained-chip row is read exactly once, by the journey it names, and the walk reads real specs", () => {
  const files = specFiles();
  for (const spec of new Set(EXPLAIN_CHIP_TOUCH_ROWS.map((row) => row.spec))) {
    assert.ok(
      files.some((file) => file.name === spec),
      `${spec} is not under tests/`,
    );
  }
  assert.deepEqual(
    typedValueFoldCallProblems(EXPLAIN_CHIP_TOUCH_ROWS, files, EXPLAIN_CHIP_TOUCH_CALL_NAME),
    [],
  );
});

/** A chip in the shipped shape: a face of 60×24 inside a button whose floor is `floor`, at `x`. */
function chip(input: { x: number; floor: number }): ExplainChipReading {
  const width = Math.max(60, input.floor);
  const height = Math.max(24, input.floor);
  return {
    button: true,
    children: 1,
    box: { x: input.x, y: 100, width, height },
    face: { x: input.x + (width - 60) / 2, y: 100 + (height - 24) / 2, width: 60, height: 24 },
  };
}

const scene = (coarse: boolean, chips: ExplainChipReading[]): ExplainChipScene => ({
  coarse,
  chips,
  collected: coarse ? chips.length : null,
  crossings: [],
});
const MOUSE = scene(false, [chip({ x: 0, floor: 0 }), chip({ x: 80, floor: 0 })]);
const TOUCH = scene(true, [chip({ x: 0, floor: 44 }), chip({ x: 80, floor: 44 })]);
const HELD = { least: 2, mouse: MOUSE, touch: TOUCH, narrow: TOUCH };

/** `from` with its first chip changed. */
function withFirst(from: ExplainChipScene, change: Partial<ExplainChipReading>): ExplainChipScene {
  const [first, ...rest] = from.chips;
  if (first === undefined) throw new Error("no first chip");
  return { ...from, chips: [{ ...first, ...change }, ...rest] };
}

test("chips in the shipped shape hold", () => {
  assert.deepEqual(explainChipProblems(HELD), []);
});

test("a button that lost the floor is named: under touch it is under 44", () => {
  assert.deepEqual(
    explainChipProblems({ ...HELD, touch: withFirst(TOUCH, MOUSE.chips[0] ?? {}) }),
    ["touch, chip 0: 60×24, under 44"],
  );
});

test("a button that keeps the floor in one axis only is named: 44 is owed both ways", () => {
  const narrow = { x: 0, y: 100, width: 40, height: 44 };
  const face = { x: 0, y: 110, width: 40, height: 24 };
  assert.deepEqual(
    explainChipProblems({ ...HELD, touch: withFirst(TOUCH, { box: narrow, face }) }),
    ["touch, chip 0: 40×44, under 44"],
  );
});

test("a button wider than its face under the mouse is named", () => {
  assert.deepEqual(
    explainChipProblems({
      ...HELD,
      mouse: withFirst(MOUSE, { box: { x: 0, y: 100, width: 68, height: 24 } }),
    }),
    ["mouse, chip 0: a box of 68×24 around a face of 60×24 — the floor reaches a fine pointer"],
  );
});

test("chips the census's collector did not hand back are named: no crossing was read", () => {
  assert.deepEqual(explainChipProblems({ ...HELD, touch: { ...TOUCH, collected: 1 } }), [
    "touch: the census's collector met 1 of 2 chips, so no crossing was read",
  ]);
});

test("a button squeezed under its face is named: the face leaves its box", () => {
  assert.deepEqual(
    explainChipProblems({
      ...HELD,
      narrow: withFirst(TOUCH, {
        box: { x: 0, y: 100, width: 50, height: 44 },
        face: { x: -5, y: 110, width: 60, height: 24 },
      }),
    }),
    ["narrow, chip 0: the face of 60×24 leaves its box of 50×44"],
  );
});

test("a button that lays its face at the top is named: the face is off the box's centre", () => {
  assert.deepEqual(
    explainChipProblems({
      ...HELD,
      touch: withFirst(TOUCH, { face: { x: 0, y: 100, width: 60, height: 24 } }),
    }),
    ["touch, chip 0: the face stands -10 from the box's centre"],
  );
});

test("a floor that holds under the mouse is named: no chip is under 44, and the box is larger than its face", () => {
  assert.deepEqual(explainChipProblems({ ...HELD, mouse: scene(false, TOUCH.chips.slice()) }), [
    "mouse: no chip is under 44 high, so the touch readings tell nothing apart",
    "mouse, chip 0: a box of 60×44 around a face of 60×24 — the floor reaches a fine pointer",
    "mouse, chip 1: a box of 60×44 around a face of 60×24 — the floor reaches a fine pointer",
  ]);
});

test("a crossing the collector found is named under the scene it was read in", () => {
  assert.deepEqual(
    explainChipProblems({ ...HELD, narrow: { ...TOUCH, crossings: ["button a × button b"] } }),
    ["narrow: crosses — button a × button b"],
  );
});

test("a scene read under the wrong pointer, with too few chips, or with a chip that is no button is named before anything else", () => {
  assert.deepEqual(explainChipProblems({ ...HELD, mouse: scene(true, MOUSE.chips.slice()) }), [
    "the scene was first read under a coarse pointer, not the mouse",
  ]);
  assert.deepEqual(explainChipProblems({ ...HELD, narrow: scene(false, TOUCH.chips.slice()) }), [
    "the switch to touch did not make the pointer coarse",
  ]);
  assert.deepEqual(explainChipProblems({ ...HELD, least: 3 }), [
    "mouse: 2 chips drawn, fewer than 3",
    "touch: 2 chips drawn, fewer than 3",
    "narrow: 2 chips drawn, fewer than 3",
  ]);
  for (const change of [{ button: false }, { children: 2 }, { face: null }]) {
    assert.deepEqual(explainChipProblems({ ...HELD, touch: withFirst(TOUCH, change) }), [
      "touch, chip 0: not a button around one face",
    ]);
  }
});

/** A target the census's collector would hand back; `chip` marks one the row names. */
function target(
  label: string,
  x: number,
  chip: boolean,
  layer: number | null = null,
): MeasuredTarget {
  const box = { x, y: 0, width: 44, height: 44 };
  return {
    label,
    own: box,
    hit: box,
    face: null,
    exemption: null,
    repaired: false,
    crossingHold: chip ? 0 : null,
    layer,
  };
}

test("a crossing counts only with a named chip on a side, and only inside one layer", () => {
  assert.deepEqual(
    chipCrossings([
      target("chip", 0, true),
      target("verify", 40, false),
      target("far", 200, false),
    ]),
    ["chip (44×44) × verify (44×44)"],
  );
  assert.deepEqual(chipCrossings([target("edit", 0, false), target("remove", 40, false)]), []);
  assert.deepEqual(chipCrossings([target("chip", 0, true), target("band", 40, false, 0)]), []);
  assert.deepEqual(chipCrossings([target("chip", 0, true), target("chip 2", 40, true)]), [
    "chip (44×44) × chip 2 (44×44)",
  ]);
});

/**
 * A skill's pill at 320 under touch in the shipped shape (D-351): the badge
 * and the × stand below the name with the widths they have under the mouse.
 */
const PILL_MOUSE: SkillPillScene = {
  rows: [{ wrap: "wrap", out: -400, stacked: false }],
  whole: [
    {
      label: "skills-remove-1",
      button: true,
      box: { x: 300, y: 0, width: 46, height: 16 },
      lines: 1,
    },
    {
      label: "skills-trust-0",
      button: false,
      box: { x: 90, y: 0, width: 56, height: 27 },
      lines: 1,
    },
    {
      label: "skills-trust-1",
      button: true,
      box: { x: 220, y: 0, width: 67, height: 27 },
      lines: 1,
    },
  ],
  overflow: 0,
};
const PILL_NARROW: SkillPillScene = {
  rows: [{ wrap: "wrap", out: 0, stacked: true }],
  whole: [
    {
      label: "skills-remove-1",
      button: true,
      box: { x: 90, y: 44, width: 46, height: 44 },
      lines: 1,
    },
    {
      label: "skills-trust-0",
      button: false,
      box: { x: 90, y: 100, width: 56, height: 27 },
      lines: 1,
    },
    {
      label: "skills-trust-1",
      button: true,
      box: { x: 10, y: 44, width: 67, height: 44 },
      lines: 1,
    },
  ],
  overflow: 0,
};

/** `PILL_NARROW` with the part at `index` changed. */
function withPart(index: number, change: Partial<SkillPillScene["whole"][number]>): SkillPillScene {
  return {
    ...PILL_NARROW,
    whole: PILL_NARROW.whole.map((part, at) => (at === index ? { ...part, ...change } : part)),
  };
}

test("a pill in the shipped shape holds, and a badge with nothing to explain owes no 44", () => {
  assert.deepEqual(skillPillProblems({ mouse: PILL_MOUSE, narrow: PILL_NARROW }), []);
});

test("a pill that does not wrap, leaves its list, or widens the page is named", () => {
  assert.deepEqual(
    skillPillProblems({
      mouse: PILL_MOUSE,
      narrow: {
        ...PILL_NARROW,
        rows: [{ wrap: "nowrap", out: 11.42, stacked: true }],
        overflow: 6,
      },
    }),
    [
      "narrow, pill 0: flex-wrap is nowrap, not wrap",
      "narrow, pill 0: leaves its list by 11.4",
      "narrow: the page is 6 wider than its visible width",
    ],
  );
});

test("a scene where no pill is too long for its line is named: the readings tell nothing apart", () => {
  assert.deepEqual(
    skillPillProblems({
      mouse: PILL_MOUSE,
      narrow: { ...PILL_NARROW, rows: [{ wrap: "wrap", out: -30, stacked: false }] },
    }),
    ["narrow: no pill's group stands below its name, so the readings tell nothing apart"],
  );
});

test("a part squeezed under its mouse width is named, a pressed one under 44 too", () => {
  assert.deepEqual(
    skillPillProblems({
      mouse: PILL_MOUSE,
      narrow: withPart(2, { box: { x: 10, y: 44, width: 40, height: 44 } }),
    }),
    [
      "narrow, skills-trust-1: 40×44, narrower than its 67 under the mouse",
      "narrow, skills-trust-1: 40×44, under 44",
    ],
  );
  assert.deepEqual(
    skillPillProblems({
      mouse: PILL_MOUSE,
      narrow: withPart(1, { box: { x: 90, y: 100, width: 40, height: 48 } }),
    }),
    ["narrow, skills-trust-0: 40×48, narrower than its 56 under the mouse"],
  );
});

test("a part whose words fold is named, at its own width or not", () => {
  assert.deepEqual(skillPillProblems({ mouse: PILL_MOUSE, narrow: withPart(0, { lines: 2 }) }), [
    "narrow, skills-remove-1: its words stand on 2 lines",
  ]);
});

test("a pressed part that lost the floor is named", () => {
  assert.deepEqual(
    skillPillProblems({
      mouse: PILL_MOUSE,
      narrow: withPart(0, { box: { x: 90, y: 44, width: 46, height: 16 } }),
    }),
    ["narrow, skills-remove-1: 46×16, under 44"],
  );
});

test("a scene with no pill, or with parts that came and went between the two readings, is named before anything else", () => {
  assert.deepEqual(skillPillProblems({ mouse: PILL_MOUSE, narrow: { ...PILL_NARROW, rows: [] } }), [
    "narrow: no pill is drawn",
  ]);
  assert.deepEqual(
    skillPillProblems({
      mouse: PILL_MOUSE,
      narrow: { ...PILL_NARROW, whole: PILL_NARROW.whole.slice(1) },
    }),
    ["narrow: 2 parts to keep whole, 3 under the mouse"],
  );
});

test("a × nobody read, or two readings of different parts, is named before the parts are judged", () => {
  // Two pills, one pressed part.
  assert.deepEqual(
    skillPillProblems({
      mouse: { ...PILL_MOUSE, whole: PILL_MOUSE.whole.slice(1) },
      narrow: {
        ...PILL_NARROW,
        rows: [...PILL_NARROW.rows, ...PILL_NARROW.rows],
        whole: PILL_NARROW.whole.slice(1),
      },
    }),
    ["narrow: 1 pressed parts read for 2 pills"],
  );
  // The same count, another part.
  assert.deepEqual(
    skillPillProblems({ mouse: PILL_MOUSE, narrow: withPart(0, { label: "skills-remove-0" }) }),
    ["narrow: part 0 is skills-remove-0, skills-remove-1 under the mouse"],
  );
});

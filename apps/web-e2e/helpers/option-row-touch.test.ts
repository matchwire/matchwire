import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  OPTION_ROW_TOUCH_CALL_NAME,
  OPTION_ROW_TOUCH_ROWS,
  type OptionRowReading,
  type OptionRowScene,
  optionRowProblems,
  PLANTED_OPTION_LINES,
} from "./option-row-touch.ts";
import { typedValueFoldCallProblems } from "./typed-value-fold.ts";

/**
 * The table of option rows read under touch (D-344), and the journeys that
 * read it. The readings run in the e2e lane, inside the journeys; what is held
 * here is that every row is well formed, that every row is still read, once, by
 * the journey it names, and that the judge names each of the five shapes a
 * row can lose its form in.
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

test("every option row has its own name, a place to read, a place to plant, and at least two options", () => {
  const ids = OPTION_ROW_TOUCH_ROWS.map((row) => row.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const row of OPTION_ROW_TOUCH_ROWS) {
    assert.notEqual(row.rows.trim(), "", `${row.id} names no rows`);
    assert.notEqual(row.text.trim(), "", `${row.id} names no text to plant into`);
    assert.ok(row.least >= 2, `${row.id} reads fewer than two options`);
  }
});

test("a typed value's row plants a word with no place to break; a catalogue sentence's row plants one with spaces", () => {
  const [imported, decline] = OPTION_ROW_TOUCH_ROWS;
  assert.doesNotMatch(imported.plant, /\s/u);
  assert.match(decline.plant, /\s/u);
});

test("every option row is read exactly once, by the journey it names, and the walk reads real specs", () => {
  const files = specFiles();
  for (const spec of new Set(OPTION_ROW_TOUCH_ROWS.map((row) => row.spec))) {
    assert.ok(
      files.some((file) => file.name === spec),
      `${spec} is not under tests/`,
    );
  }
  assert.deepEqual(
    typedValueFoldCallProblems(OPTION_ROW_TOUCH_ROWS, files, OPTION_ROW_TOUCH_CALL_NAME),
    [],
  );
});

/** A row in the shipped shape: 4 of padding each side, one group, the mark on the first of `lines` lines of 20. */
function row(input: { top: number; lines: number; floor: number }): OptionRowReading {
  const content = input.lines * 20;
  const height = Math.max(content + 8, input.floor);
  const groupTop = input.top + (height - content) / 2;
  return {
    top: input.top,
    height,
    edges: 8,
    children: 1,
    content: { top: groupTop, height: content },
    markCentre: groupTop + 10,
    firstLine: { top: groupTop, bottom: groupTop + 20 },
    lines: input.lines,
  };
}

const scene = (coarse: boolean, rows: OptionRowReading[]): OptionRowScene => ({ coarse, rows });
const MOUSE = scene(false, [
  row({ top: 0, lines: 1, floor: 0 }),
  row({ top: 32, lines: 1, floor: 0 }),
]);
const TOUCH = scene(true, [
  row({ top: 0, lines: 1, floor: 44 }),
  row({ top: 48, lines: 1, floor: 44 }),
]);
const PLANTED = scene(true, [
  row({ top: 0, lines: 4, floor: 44 }),
  row({ top: 92, lines: 1, floor: 44 }),
]);
const HELD = { least: 2, mouse: MOUSE, touch: TOUCH, planted: PLANTED };

/** `scene` with its first row changed. */
function withFirst(from: OptionRowScene, change: Partial<OptionRowReading>): OptionRowScene {
  const [first, ...rest] = from.rows;
  if (first === undefined) throw new Error("no first row");
  return { ...from, rows: [{ ...first, ...change }, ...rest] };
}

test("rows in the shipped shape hold", () => {
  assert.deepEqual(optionRowProblems(HELD), []);
});

test("a label that lost the floor is named: under touch the row is under 44", () => {
  assert.deepEqual(optionRowProblems({ ...HELD, touch: withFirst(TOUCH, MOUSE.rows[0] ?? {}) }), [
    "touch, row 0: 28 high, under 44",
  ]);
});

test("a label that wears the floor over the bare mark and text is named: not the one group", () => {
  assert.deepEqual(
    optionRowProblems({
      ...HELD,
      touch: withFirst(TOUCH, { children: 2, content: { top: 4, height: 20 } }),
    }),
    ["touch, row 0: 2 children, not the one group"],
  );
});

test("a label that lays its group at the top is named: the group is off the row's centre", () => {
  assert.deepEqual(
    optionRowProblems({ ...HELD, touch: withFirst(TOUCH, { content: { top: 4, height: 20 } }) }),
    ["touch, row 0: the group stands -8 from the row's centre"],
  );
});

test("a group that centres its mark is named: the mark leaves the first line of a folded text", () => {
  assert.deepEqual(
    optionRowProblems({ ...HELD, planted: withFirst(PLANTED, { markCentre: 44 }) }),
    ["planted: the mark's centre 44 is outside the first line (4–24)"],
  );
});

test("a floor that holds under the mouse is named twice: no row is under 44, and the row is higher than its content", () => {
  const floored = scene(false, TOUCH.rows.slice());
  assert.deepEqual(optionRowProblems({ ...HELD, mouse: floored }), [
    "mouse: no row is under 44 high, so the touch readings tell nothing apart",
    "mouse, row 0: 44 high over 28 of content and edges — the floor reaches a fine pointer",
    "mouse, row 1: 44 high over 28 of content and edges — the floor reaches a fine pointer",
  ]);
});

test("a planted text that did not fold far enough is named, so the mark's place is never read off one line", () => {
  assert.deepEqual(
    optionRowProblems({
      ...HELD,
      planted: scene(true, [
        row({ top: 0, lines: PLANTED_OPTION_LINES - 1, floor: 44 }),
        ...TOUCH.rows.slice(1),
      ]),
    }),
    ["planted: the text is drawn on 2 lines, fewer than 3"],
  );
});

test("a scene read under the wrong pointer, or with too few rows, is named before anything else", () => {
  assert.deepEqual(optionRowProblems({ ...HELD, mouse: scene(true, MOUSE.rows.slice()) }), [
    "the scene was first read under a coarse pointer, not the mouse",
  ]);
  assert.deepEqual(optionRowProblems({ ...HELD, touch: scene(false, TOUCH.rows.slice()) }), [
    "the switch to touch did not make the pointer coarse",
  ]);
  assert.deepEqual(optionRowProblems({ ...HELD, least: 3 }), [
    "mouse: 2 rows drawn, fewer than 3",
    "touch: 2 rows drawn, fewer than 3",
    "planted: 2 rows drawn, fewer than 3",
  ]);
});

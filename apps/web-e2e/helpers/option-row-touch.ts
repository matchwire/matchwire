/**
 * Option rows an operation opens, read under a touch pointer (D-344): the
 * choice between the current value and an imported one in the import review,
 * and the reasons on the decline face. Neither is on a face until a person
 * has imported something that conflicts or pressed “Decline”, so the pressable
 * target census, which walks faces as they open, cannot reach them. The e2e
 * journeys already have both scenes open on a desktop page, and Chromium can
 * switch an open page to touch in place (`helpers/touch-in-place.ts`), so the
 * journey calls `expectOptionRowsReachTouchFloor` where the
 * scene is open: no page is opened and nothing is pressed.
 *
 * Five readings per call, none of which depends on a typeface:
 *
 * 1. under the mouse, at least one named row is under 44 high — otherwise
 *    the readings below tell nothing apart;
 * 2. under the mouse, a row is as high as its content and its own edges: the
 *    floor does not leak to a fine pointer;
 * 3. under touch, every row is at least 44 high;
 * 4. under touch, a row holds one child and that child stands at the row's
 *    vertical centre;
 * 5. under touch at 320, with a long text planted in the first row, the text
 *    is drawn on three lines or more and the mark's centre stays inside the
 *    first line.
 *
 * Touch, the viewport and the planted text are put back before the readings
 * are judged.
 *
 * What it does not watch: a browser other than Chromium, a phone context
 * (`hasTouch`) as such, the rows' heights in px, a locale other than the
 * journey's, the text-spacing override, and a scene no row names — the same
 * components drawn from the company import, the drafted-values-only choice
 * and the decline faces of the decision card, the list panel and the
 * conversation.
 */
import { expect, type Page, test } from "@playwright/test";
import { PLANTED_WORD, PLANTED_WORD_VIEWPORT } from "./reflow-geometry.ts";
import { COARSE_TARGET_MIN_PX } from "./target-size.ts";
import { pointerIsCoarse, underTouchInPlace } from "./touch-in-place.ts";

/** One group of option rows on a scene a journey opens. */
export interface OptionRowTouchRow {
  /** The name a journey reads the row by. */
  readonly id: string;
  /** The journey that has the scene open, a file of `tests/`. */
  readonly spec: string;
  /** The option rows: every rendered element this selector matches is one. */
  readonly rows: string;
  /** The fewest rows the scene draws; fewer is a scene that is not open. */
  readonly least: number;
  /** Inside the first row, the element whose first text is swapped for `plant`. */
  readonly text: string;
  /** What is planted: long enough to fold to three lines or more at 320. */
  readonly plant: string;
}

/**
 * The option rows a journey reads where it calls
 * `expectOptionRowsReachTouchFloor`. The import review's value is a string a
 * person typed, so its row plants a word with no place to break; a decline
 * reason is a catalogue sentence, so its row plants one with spaces. Every row
 * is read exactly once, by the journey its `spec` names.
 */
export const OPTION_ROW_TOUCH_ROWS = [
  {
    id: "import-conflict-options",
    spec: "import.spec.ts",
    rows: '[data-testid="import-conflict-field-position"] label',
    least: 2,
    text: '[data-testid="import-current-value"]',
    plant: [PLANTED_WORD, PLANTED_WORD, PLANTED_WORD].join("_"),
  },
  {
    id: "decline-reason-options",
    spec: "pipeline.spec.ts",
    rows: '[data-testid="decision-decline-kinds"] label',
    least: 3,
    text: "input + span",
    plant: Array.from({ length: 8 }, () => "Does not meet this job's requirements").join(" "),
  },
] as const satisfies readonly OptionRowTouchRow[];

export type OptionRowTouchId = (typeof OPTION_ROW_TOUCH_ROWS)[number]["id"];

/** One option row as `collectOptionRows` reads it. Lengths are CSS px. */
export interface OptionRowReading {
  /** The row's border box. */
  readonly top: number;
  readonly height: number;
  /** The row's own padding and border, top and bottom together. */
  readonly edges: number;
  /** The row's element children. */
  readonly children: number;
  /** The children's boxes taken together; `null` when the row has none. */
  readonly content: { readonly top: number; readonly height: number } | null;
  /** The vertical centre of the row's radio or checkbox; `null` when it holds none. */
  readonly markCentre: number | null;
  /** The first line of the row's text; `null` when it draws none. */
  readonly firstLine: { readonly top: number; readonly bottom: number } | null;
  /** The lines the row's text is drawn on. */
  readonly lines: number;
}

/** The rows of one scene under one pointer. */
export interface OptionRowScene {
  /** Whether `(pointer: coarse)` matched when the rows were read. */
  readonly coarse: boolean;
  readonly rows: readonly OptionRowReading[];
}

/**
 * Read every rendered row `selector` matches. Runs INSIDE the browser through
 * `page.evaluate`, so it closes over nothing.
 */
export function collectOptionRows(selector: string): OptionRowScene {
  const rows: OptionRowReading[] = [];
  for (const row of document.querySelectorAll(selector)) {
    if (row.getClientRects().length === 0) continue;
    const box = row.getBoundingClientRect();
    const style = getComputedStyle(row);
    const px = (value: string): number => Number.parseFloat(value) || 0;
    let contentTop = Number.POSITIVE_INFINITY;
    let contentBottom = Number.NEGATIVE_INFINITY;
    for (const child of row.children) {
      const childBox = child.getBoundingClientRect();
      contentTop = Math.min(contentTop, childBox.top);
      contentBottom = Math.max(contentBottom, childBox.bottom);
    }
    const mark = row.querySelector('input[type="radio"], input[type="checkbox"]');
    const markBox = mark?.getBoundingClientRect();

    // The text's boxes, top to bottom; a box whose centre is below the line so far starts the next line.
    const rects: DOMRect[] = [];
    const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      if ((node.textContent ?? "").trim() === "") continue;
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0) rects.push(rect);
    }
    rects.sort((a, b) => a.top - b.top);
    let lines = 0;
    let lineBottom = Number.NEGATIVE_INFINITY;
    let firstLine: { top: number; bottom: number } | null = null;
    for (const rect of rects) {
      if ((rect.top + rect.bottom) / 2 > lineBottom) {
        lines += 1;
        lineBottom = rect.bottom;
        if (lines === 1) firstLine = { top: rect.top, bottom: rect.bottom };
      } else {
        lineBottom = Math.max(lineBottom, rect.bottom);
        if (lines === 1 && firstLine !== null) firstLine.bottom = lineBottom;
      }
    }

    rows.push({
      top: box.top,
      height: box.height,
      edges:
        px(style.paddingTop) +
        px(style.paddingBottom) +
        px(style.borderTopWidth) +
        px(style.borderBottomWidth),
      children: row.children.length,
      content:
        row.children.length === 0 ? null : { top: contentTop, height: contentBottom - contentTop },
      markCentre: markBox === undefined ? null : (markBox.top + markBox.bottom) / 2,
      firstLine,
      lines,
    });
  }
  return { coarse: matchMedia("(pointer: coarse)").matches, rows };
}

/**
 * Read, and optionally rewrite, the first non-blank text under `text` inside
 * the first rendered row `rows` matches. Runs INSIDE the browser through
 * `page.evaluate`. Returns the text as it was, `null` where there is none.
 */
export function swapOptionRowText(input: {
  readonly rows: string;
  readonly text: string;
  readonly to: string | null;
}): string | null {
  for (const row of document.querySelectorAll(input.rows)) {
    if (row.getClientRects().length === 0) continue;
    const holder = row.querySelector(input.text);
    if (holder === null) return null;
    const walker = document.createTreeWalker(holder, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const was = node.textContent ?? "";
      if (was.trim() === "") continue;
      if (input.to !== null) node.textContent = input.to;
      return was;
    }
    return null;
  }
  return null;
}

/** Layout rounds a box's edges; a difference within this is none. */
const EDGE_ROUNDING_PX = 0.5;

/** The fewest lines the planted text must fold to for the mark's place to be told apart from the centre. */
export const PLANTED_OPTION_LINES = 3;

/**
 * The readings that did not hold, one line each. `mouse` and `touch` are the
 * scene as the journey has it; `planted` is the scene under touch at 320 with
 * the long text in its first row.
 */
export function optionRowProblems(input: {
  readonly least: number;
  readonly mouse: OptionRowScene;
  readonly touch: OptionRowScene;
  readonly planted: OptionRowScene;
}): string[] {
  const { least, mouse, touch, planted } = input;
  const problems: string[] = [];
  if (mouse.coarse) problems.push("the scene was first read under a coarse pointer, not the mouse");
  if (!touch.coarse || !planted.coarse)
    problems.push("the switch to touch did not make the pointer coarse");
  for (const [name, scene] of Object.entries({ mouse, touch, planted })) {
    if (scene.rows.length < least)
      problems.push(`${name}: ${scene.rows.length} rows drawn, fewer than ${least}`);
  }
  if (problems.length > 0) return problems;

  if (!mouse.rows.some((row) => row.height < COARSE_TARGET_MIN_PX))
    problems.push(
      `mouse: no row is under ${COARSE_TARGET_MIN_PX} high, so the touch readings tell nothing apart`,
    );
  mouse.rows.forEach((row, index) => {
    const own = (row.content?.height ?? 0) + row.edges;
    if (Math.abs(row.height - own) > EDGE_ROUNDING_PX)
      problems.push(
        `mouse, row ${index}: ${row.height} high over ${own} of content and edges — the floor reaches a fine pointer`,
      );
  });
  touch.rows.forEach((row, index) => {
    if (row.height < COARSE_TARGET_MIN_PX)
      problems.push(`touch, row ${index}: ${row.height} high, under ${COARSE_TARGET_MIN_PX}`);
    if (row.children !== 1 || row.content === null) {
      problems.push(`touch, row ${index}: ${row.children} children, not the one group`);
      return;
    }
    const off = row.content.top + row.content.height / 2 - (row.top + row.height / 2);
    if (Math.abs(off) > EDGE_ROUNDING_PX)
      problems.push(`touch, row ${index}: the group stands ${off} from the row's centre`);
  });
  const [first] = planted.rows;
  if (first === undefined || first.firstLine === null || first.markCentre === null) {
    problems.push("planted: the first row draws no mark or no text");
  } else {
    if (first.lines < PLANTED_OPTION_LINES)
      problems.push(
        `planted: the text is drawn on ${first.lines} lines, fewer than ${PLANTED_OPTION_LINES}`,
      );
    if (first.markCentre < first.firstLine.top || first.markCentre > first.firstLine.bottom)
      problems.push(
        `planted: the mark's centre ${first.markCentre} is outside the first line (${first.firstLine.top}–${first.firstLine.bottom})`,
      );
  }
  return problems;
}

/** The name the journeys call, pinned for `typedValueFoldCallProblems`. */
export const OPTION_ROW_TOUCH_CALL_NAME = "expectOptionRowsReachTouchFloor";

/**
 * Read the named option rows on the scene the journey has open: under the
 * mouse as it is, then switched to touch in place, then at the lane's
 * narrowest stop with the row's long text planted. Touch, the viewport and
 * the text are put back before the readings are judged, so the journey goes
 * on from where it was.
 */
export async function expectOptionRowsReachTouchFloor(
  page: Page,
  ids: readonly OptionRowTouchId[],
): Promise<void> {
  await test.step(`option rows reach the touch floor: ${ids.join(", ")}`, async () => {
    for (const id of ids) {
      const row: OptionRowTouchRow | undefined = OPTION_ROW_TOUCH_ROWS.find(
        (candidate) => candidate.id === id,
      );
      if (row === undefined) throw new Error(`no option-row row named ${id}`);
      const home = page.viewportSize();
      if (home === null) throw new Error("the journey has no viewport to come back to");
      await expect(page.locator(row.rows).first()).toBeVisible();
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      const mouse = await page.evaluate(collectOptionRows, row.rows);
      const { touch, planted } = await underTouchInPlace(page, async () => {
        let was: string | null = null;
        try {
          const touch = await page.evaluate(collectOptionRows, row.rows);
          await page.setViewportSize(PLANTED_WORD_VIEWPORT);
          await expect(page.locator(row.rows).first()).toBeVisible();
          was = await page.evaluate(swapOptionRowText, {
            rows: row.rows,
            text: row.text,
            to: row.plant,
          });
          return { touch, planted: await page.evaluate(collectOptionRows, row.rows) };
        } finally {
          try {
            if (was !== null)
              await page.evaluate(swapOptionRowText, { rows: row.rows, text: row.text, to: was });
          } finally {
            await page.setViewportSize(home);
          }
        }
      });

      expect(await pointerIsCoarse(page), `${id}: the pointer is the mouse again`).toBe(false);
      expect(
        optionRowProblems({ least: row.least, mouse, touch, planted }),
        `${id}: readings that did not hold`,
      ).toEqual([]);
    }
  });
}

/**
 * Chips that open an explanation, read under a touch pointer (D-327): the
 * provenance chip on a candidate's profile and the verified badge that
 * carries its method and date. They are drawn as a face opens, but only for a
 * person whose entries were imported or verified, and no seeded person is one
 * — so the pressable target census never meets the button. Two e2e journeys
 * already draw them on a desktop page, and Chromium can switch an open page
 * to touch in place (`helpers/touch-in-place.ts`), so the journey calls
 * `expectExplainChipsReachTouchFloor` where the chip is drawn: no page is
 * opened and nothing is pressed.
 *
 * Six readings per call, none of which depends on a typeface:
 *
 * 1. under the mouse, every named chip is a button around one face, and at
 *    least one is under 44 high — otherwise the readings below tell nothing
 *    apart;
 * 2. under the mouse, the button's box is its face's box: the floor does not
 *    leak to a fine pointer;
 * 3. under touch, every button is at least 44 wide and 44 high;
 * 4. under touch, the face lies inside the button's box, at its vertical
 *    centre;
 * 5. under touch, the census's own collector hands back every named chip as
 *    a pressable target, and no other target of the page crosses one (its
 *    tolerance and layers);
 * 6. under touch at 320, readings 3 to 5 again.
 *
 * A row that names a skill's pill (D-351) adds five more at 320 under touch,
 * none of which depends on a typeface either: the pill is a wrapping row; at
 * least one pill is too long for its line, so its group stands below its
 * name; the chip, the pill's × and a badge with nothing to explain are each
 * no narrower than under the mouse, on one line, and 44×44 where they are
 * pressed; every pill ends inside its list; the page is no wider than its
 * visible width. The pill's × joins the crossing reading.
 *
 * Touch and the viewport are put back before the readings are judged.
 *
 * What it does not watch: a browser other than Chromium, a phone context
 * (`hasTouch`) as such, a locale other than the journey's, the text-spacing
 * override, the widths between the journey's own and 320, and a chip no row
 * names — the badge beside a skill in the staff room and the badge on the
 * current salary.
 */
import { expect, type Page, test } from "@playwright/test";
import { PLANTED_WORD_VIEWPORT } from "./reflow-geometry.ts";
import {
  boxesIntersect,
  COARSE_TARGET_MIN_PX,
  collectPressableTargets,
  EDGE_BAND_TOLERANCE_PX,
  type MeasuredTarget,
  PRESSABLE_TARGET_SELECTOR,
  REPAIRED_TARGET_SELECTORS,
  sameLayer,
  type TargetBox,
} from "./target-size.ts";
import { pointerIsCoarse, underTouchInPlace } from "./touch-in-place.ts";

/** One group of explained chips on a scene a journey has open. */
export interface ExplainChipTouchRow {
  /** The name a journey reads the row by. */
  readonly id: string;
  /** The journey that has the scene open, a file of `tests/`. */
  readonly spec: string;
  /** The chips' buttons: every rendered element this selector matches is one. */
  readonly chips: string;
  /** The fewest chips the scene draws; fewer is a scene that is not open. */
  readonly least: number;
  /** Set where the chips stand inside a skill's pill: what is read of the pills. */
  readonly pill?: SkillPillRow;
}

/** The pills a row reads at 320 under touch (D-351). */
export interface SkillPillRow {
  /** The pills: every rendered element this selector matches is one, read against its parent list. */
  readonly rows: string;
  /**
   * What stands beside the chips and keeps its own width on one line: the
   * pills' × and a badge with nothing to explain. The row's chips are read
   * with them.
   */
  readonly whole: string;
}

/**
 * The explained chips a journey reads where it calls
 * `expectExplainChipsReachTouchFloor`: both faces of the part (a `Chip` and a
 * `VerificationBadge`), in the four places a row sets one — beside an
 * entry's verbs, inside a sentence, beside the verification verbs, inside a
 * skill's pill. Every row is read exactly once, by the journey its `spec`
 * names.
 */
export const EXPLAIN_CHIP_TOUCH_ROWS = [
  {
    id: "profile-provenance-chip",
    spec: "profile.spec.ts",
    chips: '[data-testid="provenance-badge"]',
    least: 1,
  },
  {
    id: "room-verified-badges",
    spec: "verification.spec.ts",
    chips: '[data-testid="detail-trust-work-0"], [data-testid="claim-trust-/work/0"]',
    least: 2,
  },
  {
    id: "profile-verified-badge",
    spec: "verification.spec.ts",
    chips: '[data-testid="work-trust-0"]',
    least: 1,
  },
  {
    id: "profile-skill-pill-badge",
    spec: "verification.spec.ts",
    chips: '[data-testid="skills-trust-1"]',
    least: 1,
    pill: {
      rows: '[data-testid^="skills-entry-"]',
      whole: '[data-testid^="skills-remove-"], [data-testid="skills-trust-0"]',
    },
  },
] as const satisfies readonly ExplainChipTouchRow[];

export type ExplainChipTouchId = (typeof EXPLAIN_CHIP_TOUCH_ROWS)[number]["id"];

/** One chip as `collectExplainChips` reads it. Lengths are CSS px. */
export interface ExplainChipReading {
  /** Whether the element is a `<button>`. */
  readonly button: boolean;
  /** The element's own box. */
  readonly box: TargetBox;
  /** Its element children. */
  readonly children: number;
  /** The box of its first element child, the face; `null` when it has none. */
  readonly face: TargetBox | null;
}

/** The chips of one scene under one pointer. */
export interface ExplainChipScene {
  /** Whether `(pointer: coarse)` matched when the chips were read. */
  readonly coarse: boolean;
  readonly chips: readonly ExplainChipReading[];
  /**
   * How many of the chips the census's collector handed back as pressable
   * targets; `null` where the scene was read without it (the mouse).
   */
  readonly collected: number | null;
  /** Every pair of hit boxes with a named chip on a side that cross, one line each. */
  readonly crossings: readonly string[];
}

/** One pill as `collectSkillPills` reads it. */
export interface SkillPillReading {
  /** The pill's computed `flex-wrap`. */
  readonly wrap: string;
  /** How far the pill's right edge stands past its list's, in CSS px; negative inside. */
  readonly out: number;
  /** Whether the pill's last child stands below its first: the group moved under the name. */
  readonly stacked: boolean;
}

/** One part that keeps its own width on one line. */
export interface WholePartReading {
  /** Its `data-testid`, or its words. */
  readonly label: string;
  /** Whether it is a `<button>`: only a pressed part owes 44×44. */
  readonly button: boolean;
  readonly box: TargetBox;
  /** How many lines its words stand on. */
  readonly lines: number;
}

/** The pills of one scene under one pointer. */
export interface SkillPillScene {
  readonly rows: readonly SkillPillReading[];
  readonly whole: readonly WholePartReading[];
  /** `documentElement.scrollWidth - offsetWidth`: how much wider the page is than its visible width. */
  readonly overflow: number;
}

/**
 * Read the pills and the parts that keep whole. Runs INSIDE the browser
 * through `page.evaluate`, so it closes over nothing.
 */
export function collectSkillPills(selectors: { rows: string; whole: string }): SkillPillScene {
  const box = (element: Element): TargetBox => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  const lines = (element: Element): number => {
    const tops = new Set<number>();
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
      const range = document.createRange();
      range.selectNodeContents(node);
      for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
    }
    return tops.size;
  };
  const rows: SkillPillReading[] = [];
  for (const pill of document.querySelectorAll(selectors.rows)) {
    if (pill.getClientRects().length === 0) continue;
    const list = pill.parentElement;
    const first = pill.firstElementChild;
    const last = pill.lastElementChild;
    if (list === null || first === null || last === null) continue;
    const own = pill.getBoundingClientRect();
    rows.push({
      wrap: getComputedStyle(pill).flexWrap,
      out: own.right - list.getBoundingClientRect().right,
      stacked:
        first !== last &&
        last.getBoundingClientRect().top >= first.getBoundingClientRect().bottom - 0.5,
    });
  }
  const whole: WholePartReading[] = [];
  for (const part of document.querySelectorAll(selectors.whole)) {
    if (part.getClientRects().length === 0) continue;
    whole.push({
      label: part.getAttribute("data-testid") ?? (part.textContent ?? "").trim(),
      button: part.tagName === "BUTTON",
      box: box(part),
      lines: lines(part),
    });
  }
  return {
    rows,
    whole,
    overflow: document.documentElement.scrollWidth - document.documentElement.offsetWidth,
  };
}

/**
 * Read every rendered element `selector` matches. Runs INSIDE the browser
 * through `page.evaluate`, so it closes over nothing.
 */
export function collectExplainChips(selector: string): {
  coarse: boolean;
  chips: ExplainChipReading[];
} {
  const box = (element: Element): TargetBox => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  const chips: ExplainChipReading[] = [];
  for (const chip of document.querySelectorAll(selector)) {
    if (chip.getClientRects().length === 0) continue;
    const face = chip.firstElementChild;
    chips.push({
      button: chip.tagName === "BUTTON",
      box: box(chip),
      children: chip.children.length,
      face: face === null ? null : box(face),
    });
  }
  return { coarse: matchMedia("(pointer: coarse)").matches, chips };
}

/**
 * The crossings a named chip is a side of. `targets` come from the census's
 * collector, handed the chips' selector as its crossing holds, so a chip is a
 * target whose `crossingHold` is set. Two chips that cross count too.
 */
export function chipCrossings(targets: readonly MeasuredTarget[]): string[] {
  /** A named chip among the collector's targets: the chips' selector was handed in as its crossing holds. */
  const named = (target: MeasuredTarget): boolean =>
    target.crossingHold !== undefined && target.crossingHold !== null;
  const describe = (target: MeasuredTarget): string =>
    `${target.label} (${Math.round(target.hit.width * 10) / 10}×${Math.round(target.hit.height * 10) / 10})`;
  const lines: string[] = [];
  for (let i = 0; i < targets.length; i += 1) {
    for (let j = i + 1; j < targets.length; j += 1) {
      const a = targets[i] as MeasuredTarget;
      const b = targets[j] as MeasuredTarget;
      if (!named(a) && !named(b)) continue;
      if (!sameLayer(a, b)) continue;
      if (boxesIntersect(a.hit, b.hit)) lines.push(`${describe(a)} × ${describe(b)}`);
    }
  }
  return lines;
}

/** Layout rounds a box's edges; a difference within this is none. */
const EDGE_ROUNDING_PX = 0.5;

const size = (box: TargetBox): string =>
  `${Math.round(box.width * 10) / 10}×${Math.round(box.height * 10) / 10}`;

/**
 * The readings that did not hold, one line each. `mouse` and `touch` are the
 * scene at the journey's own width; `narrow` is the scene under touch at 320.
 */
export function explainChipProblems(input: {
  readonly least: number;
  readonly mouse: ExplainChipScene;
  readonly touch: ExplainChipScene;
  readonly narrow: ExplainChipScene;
}): string[] {
  const { least, mouse, touch, narrow } = input;
  const scenes = Object.entries({ mouse, touch, narrow });
  const problems: string[] = [];
  if (mouse.coarse) problems.push("the scene was first read under a coarse pointer, not the mouse");
  if (!touch.coarse || !narrow.coarse)
    problems.push("the switch to touch did not make the pointer coarse");
  for (const [name, scene] of scenes) {
    if (scene.chips.length < least)
      problems.push(`${name}: ${scene.chips.length} chips drawn, fewer than ${least}`);
    scene.chips.forEach((chip, index) => {
      if (!chip.button || chip.children !== 1 || chip.face === null)
        problems.push(`${name}, chip ${index}: not a button around one face`);
    });
  }
  if (problems.length > 0) return problems;

  if (!mouse.chips.some((chip) => chip.box.height < COARSE_TARGET_MIN_PX))
    problems.push(
      `mouse: no chip is under ${COARSE_TARGET_MIN_PX} high, so the touch readings tell nothing apart`,
    );
  mouse.chips.forEach((chip, index) => {
    const face = chip.face as TargetBox;
    if (
      Math.abs(chip.box.width - face.width) > EDGE_ROUNDING_PX ||
      Math.abs(chip.box.height - face.height) > EDGE_ROUNDING_PX
    )
      problems.push(
        `mouse, chip ${index}: a box of ${size(chip.box)} around a face of ${size(face)} — the floor reaches a fine pointer`,
      );
  });
  for (const [name, scene] of [
    ["touch", touch],
    ["narrow", narrow],
  ] as const) {
    scene.chips.forEach((chip, index) => {
      const face = chip.face as TargetBox;
      if (chip.box.width < COARSE_TARGET_MIN_PX || chip.box.height < COARSE_TARGET_MIN_PX)
        problems.push(`${name}, chip ${index}: ${size(chip.box)}, under ${COARSE_TARGET_MIN_PX}`);
      if (
        face.x < chip.box.x - EDGE_ROUNDING_PX ||
        face.y < chip.box.y - EDGE_ROUNDING_PX ||
        face.x + face.width > chip.box.x + chip.box.width + EDGE_ROUNDING_PX ||
        face.y + face.height > chip.box.y + chip.box.height + EDGE_ROUNDING_PX
      )
        problems.push(
          `${name}, chip ${index}: the face of ${size(face)} leaves its box of ${size(chip.box)}`,
        );
      const off = face.y + face.height / 2 - (chip.box.y + chip.box.height / 2);
      if (Math.abs(off) > EDGE_ROUNDING_PX)
        problems.push(`${name}, chip ${index}: the face stands ${off} from the box's centre`);
    });
    if (scene.collected === null || scene.collected < scene.chips.length)
      problems.push(
        `${name}: the census's collector met ${scene.collected ?? "none"} of ${scene.chips.length} chips, so no crossing was read`,
      );
    for (const crossing of scene.crossings) problems.push(`${name}: crosses — ${crossing}`);
  }
  return problems;
}

/**
 * The pill readings that did not hold, one line each. `mouse` is the scene at
 * the journey's own width, where every part has its own width; `narrow` is the
 * scene under touch at 320.
 */
export function skillPillProblems(input: {
  readonly mouse: SkillPillScene;
  readonly narrow: SkillPillScene;
}): string[] {
  const { mouse, narrow } = input;
  const round = (length: number): number => Math.round(length * 10) / 10;
  const problems: string[] = [];
  if (narrow.rows.length === 0) return ["narrow: no pill is drawn"];
  if (narrow.whole.length === 0 || narrow.whole.length !== mouse.whole.length)
    return [
      `narrow: ${narrow.whole.length} parts to keep whole, ${mouse.whole.length} under the mouse`,
    ];
  // Every pill ends in its ×: fewer pressed parts than pills is a × nobody read.
  const pressed = narrow.whole.filter((part) => part.button).length;
  if (pressed < narrow.rows.length)
    return [`narrow: ${pressed} pressed parts read for ${narrow.rows.length} pills`];
  const moved = narrow.whole.findIndex((part, index) => part.label !== mouse.whole[index]?.label);
  if (moved !== -1)
    return [
      `narrow: part ${moved} is ${narrow.whole[moved]?.label}, ${mouse.whole[moved]?.label} under the mouse`,
    ];
  narrow.rows.forEach((row, index) => {
    if (row.wrap !== "wrap")
      problems.push(`narrow, pill ${index}: flex-wrap is ${row.wrap}, not wrap`);
    if (row.out > EDGE_ROUNDING_PX)
      problems.push(`narrow, pill ${index}: leaves its list by ${round(row.out)}`);
  });
  if (!narrow.rows.some((row) => row.stacked))
    problems.push(
      "narrow: no pill's group stands below its name, so the readings tell nothing apart",
    );
  if (narrow.overflow > 0)
    problems.push(`narrow: the page is ${narrow.overflow} wider than its visible width`);
  narrow.whole.forEach((part, index) => {
    const wide = mouse.whole[index] as WholePartReading;
    if (part.box.width < wide.box.width - EDGE_ROUNDING_PX)
      problems.push(
        `narrow, ${part.label}: ${size(part.box)}, narrower than its ${round(wide.box.width)} under the mouse`,
      );
    if (part.lines !== 1)
      problems.push(`narrow, ${part.label}: its words stand on ${part.lines} lines`);
    if (
      part.button &&
      (part.box.width < COARSE_TARGET_MIN_PX || part.box.height < COARSE_TARGET_MIN_PX)
    )
      problems.push(`narrow, ${part.label}: ${size(part.box)}, under ${COARSE_TARGET_MIN_PX}`);
  });
  return problems;
}

/** The name the journeys call, pinned for `typedValueFoldCallProblems`. */
export const EXPLAIN_CHIP_TOUCH_CALL_NAME = "expectExplainChipsReachTouchFloor";

/** One scene as a journey reads it: the chips, and the pills where the row names them. */
type ReadScene = ExplainChipScene & { readonly pill: SkillPillScene | null };

/** Read one scene; `crossings` is read under touch only, where two targets must not cross. */
async function readScene(
  page: Page,
  row: ExplainChipTouchRow,
  crossings: boolean,
): Promise<ReadScene> {
  const { chips } = row;
  await expect(page.locator(chips).first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  const scene = await page.evaluate(collectExplainChips, chips);
  const pill =
    row.pill === undefined
      ? null
      : await page.evaluate(collectSkillPills, {
          rows: row.pill.rows,
          whole: `${row.pill.whole}, ${chips}`,
        });
  if (!crossings) return { ...scene, collected: null, crossings: [], pill };
  const targets = await page.evaluate(collectPressableTargets, {
    pressable: PRESSABLE_TARGET_SELECTOR,
    exemptions: [],
    repaired: REPAIRED_TARGET_SELECTORS.join(", "),
    // A pill's × is held with the chips: it is a side of a crossing too.
    crossingHolds: row.pill === undefined ? [chips] : [chips, row.pill.whole],
    bandTolerance: EDGE_BAND_TOLERANCE_PX,
  });
  return {
    ...scene,
    // The chips are the first hold; what stands whole beside them is the second.
    collected: targets.filter((target) => target.crossingHold === 0).length,
    crossings: chipCrossings(targets),
    pill,
  };
}

/**
 * Read the named chips on the scene the journey has open: under the mouse as
 * it is, then switched to touch in place, then at the lane's narrowest stop.
 * Touch and the viewport are put back before the readings are judged, so the
 * journey goes on from where it was.
 */
export async function expectExplainChipsReachTouchFloor(
  page: Page,
  ids: readonly ExplainChipTouchId[],
): Promise<void> {
  await test.step(`explained chips reach the touch floor: ${ids.join(", ")}`, async () => {
    for (const id of ids) {
      const row: ExplainChipTouchRow | undefined = EXPLAIN_CHIP_TOUCH_ROWS.find(
        (candidate) => candidate.id === id,
      );
      if (row === undefined) throw new Error(`no explained-chip row named ${id}`);
      const home = page.viewportSize();
      if (home === null) throw new Error("the journey has no viewport to come back to");

      const mouse = await readScene(page, row, false);
      const { touch, narrow } = await underTouchInPlace(page, async () => {
        try {
          const touch = await readScene(page, row, true);
          await page.setViewportSize(PLANTED_WORD_VIEWPORT);
          return { touch, narrow: await readScene(page, row, true) };
        } finally {
          await page.setViewportSize(home);
        }
      });

      expect(await pointerIsCoarse(page), `${id}: the pointer is the mouse again`).toBe(false);
      expect(
        [
          ...explainChipProblems({ least: row.least, mouse, touch, narrow }),
          ...(mouse.pill === null || narrow.pill === null
            ? []
            : skillPillProblems({ mouse: mouse.pill, narrow: narrow.pill })),
        ],
        `${id}: readings that did not hold`,
      ).toEqual([]);
    }
  });
}

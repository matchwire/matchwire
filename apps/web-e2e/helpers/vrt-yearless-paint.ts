/**
 * Reads the year-less month/day text a shot is about to paint outside its
 * masks, and reports the ones the ledger does not know.
 *
 * The product has two formats that drop the year while it matches the
 * viewer's (`formatSlotLabel`, `formatZonedShortDate`). A FIXED seed instant
 * through either prints one string all year and a longer one from 1 January,
 * so a picture showing it repaints once a year. The clock registry cannot see
 * that arrive: a row names an element somebody already knew about, and the
 * common event is a known format reaching a NEW element. So this reading goes
 * the other way round — from what the picture paints back to the lists — and
 * a `M/D` it finds outside every mask has to be on
 * `YEARLESS_PAINT_LEDGER` (helpers/vrt-clock-registry.ts) or the shot fails
 * before it is taken.
 *
 * WHAT COUNTS AS PAINTED. The matched characters' own boxes (a `Range` over
 * the match, not the text node and not its element), cut by every frame that
 * clips them and by the picture's edge. That is what keeps three things out
 * that a box-against-mask comparison misreads: text a width-pinned element
 * cuts off past its mask, visually hidden text (`sr-only` clips to nothing),
 * and text a scroll frame has scrolled away.
 *
 * WHAT IT DOES NOT SEE, and which way each errs.
 *
 * Toward red (reported though not painted, or not year-less): text under an
 * opaque surface — masking it is the answer, and the shooter hides a mask
 * under a surface; text at `opacity: 0` or in a transparent colour; a
 * `clip-path` other than a single `inset()` of half the box or more; a frame
 * on a transformed static ancestor of an absolutely positioned box, which
 * `position` alone does not show to be its containing block; the body of a
 * closed `<details>`; and a date whose year stands in one text node and its
 * `M/D` in the next.
 *
 * Toward green (painted and not reported) — none of these is on a face the
 * lane shoots today, and each is a way a new one could slip by: a `M/D` whose
 * digits are split across text nodes (`1/<b>17</b>`); text with no boxes of
 * its own — an `<option>`, a `<textarea>` or an input's value or placeholder,
 * generated content (`::before`), a canvas or an image; a frame under a
 * `transform`, whose box is scaled while its client size is not; paint let out
 * past a frame by `overflow-clip-margin`; a top-layer element (`<dialog>`,
 * `[popover]`), which its ancestors' frames do not cut; and a date written in
 * another shape (“1月17日”). The two formats print one string in the `M/D`
 * shape in the locale the lane shoots, into ordinary text.
 *
 * UNDER A MASK the same string is out of the comparison, and its BOX is not:
 * a mask is a rectangle over the element's box, so text that gains its year
 * and widens the element, wraps its line or pushes its neighbours past the
 * mask's edge moves what the picture shows on 1 January. That cannot be read
 * off the page as it is — whether a box holds turns on the layout, the width
 * and the font — so the shooter measures it (`plantYear`). It writes the
 * year-carrying shape (`YEARLESS_PLANTED_DATE`) over every year-less
 * month/day no ledger row reaches — the ones under a mask, and the ones that
 * paint nothing — and reads four things: the box of every element outside
 * the masks and the page's size, before and after; where the written
 * characters are painted; and what the other nodes under the masks paint
 * outside them, before and after. Then it puts the text back, all in one
 * synchronous turn in the page, so nothing is painted in between. A shot
 * whose page has no such text pays nothing: the reading above says so from
 * the walk it already makes.
 *
 * What the planting does not see, and which way each errs.
 *
 * Toward red: it replaces every year-less month/day, the ones a format
 * always prints without a year included. Every box outside the masks counts
 * whether or not the picture shows it — an element inside visually hidden
 * text, a tail its frame cuts away, a box outside the picture — because what
 * such a box pushes may be text with no element of its own, which nothing
 * reads. Under a mask an element's own box counts as painted with or without
 * a background. A page whose size changes is red whatever the picture is.
 *
 * Toward green: it takes what the reading takes — one text node at a time —
 * so a date split across elements, in an input's or a textarea's value or in
 * generated content is not planted, and where something is painted is read
 * with the reading's own blind spots above. The words that share the date's
 * own text node are read only by what that node paints outside the masks:
 * where a frame or the picture's edge cuts it at the same place before and
 * after, they shift unread. It plants the longest date and not a longer
 * weekday or time, and it measures at the widths the lane shoots.
 */
import type { ElementHandle, Locator, Page } from "@playwright/test";
import {
  type ClockRect,
  YEARLESS_MONTH_DAY,
  YEARLESS_PAINT_LEDGER,
  YEARLESS_PLANTED_DATE,
  type YearlessPaintRow,
} from "./vrt-clock-registry.ts";
import type { Picture } from "./vrt-mask-paint.ts";

/** One `M/D` the picture paints outside its masks that no ledger row answers for. */
export interface YearlessPaint {
  /** The matched characters, e.g. `1/17`. */
  readonly match: string;
  /** The text node it stands in, whitespace collapsed and cut to a line. */
  readonly text: string;
  /** The element's `data-testid`, or the nearest one above it with its tag. */
  readonly element: string;
  /** The painted part of the match, in viewport coordinates. */
  readonly rect: ClockRect;
  /** The ledger row that reaches the element but does not allow this date, if any. */
  readonly refusedBy: string | null;
}

/** What the reading found on the page it walked. */
export interface YearlessReading {
  /** Painted outside every mask, and not on the ledger. */
  readonly unlisted: readonly YearlessPaint[];
  /** Some text node holds a year-less `M/D` no ledger row reaches — painted or not, masked or not. */
  readonly plantable: boolean;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

/** What the page did with a year written over its year-less dates. */
export interface PlantedYear {
  /** Every text node written over, as it read before. */
  readonly planted: readonly { readonly text: string; readonly element: string }[];
  /** How many boxes outside the masks are not where they were. */
  readonly movedCount: number;
  /** The first of them: the masked elements, then the innermost others. */
  readonly moved: readonly {
    readonly element: string;
    readonly masked: boolean;
    readonly before: ClockRect;
    readonly after: ClockRect;
  }[];
  readonly page: { readonly before: Size; readonly after: Size };
  /**
   * A written date painted outside every mask, and whatever else is under a
   * mask and is painted outside them otherwise than before: a text node
   * (`text`) or an element's own box.
   */
  readonly bare: readonly {
    readonly text: string | null;
    readonly element: string;
    readonly rect: ClockRect;
  }[];
  /** The boxes and the page's size read the same again once the text was put back. */
  readonly restored: boolean;
}

interface Request {
  readonly pattern: string;
  readonly masks: readonly ClockRect[];
  readonly ledger: readonly {
    readonly selector: string;
    readonly monthDays: readonly string[] | null;
  }[];
  /** `null`: the whole document is the picture. */
  readonly bounds: ClockRect | "viewport" | null;
  /** Set: write `text` over the dates and measure, with these elements as the masks. */
  readonly plant: { readonly text: string; readonly masked: Element[] } | null;
}

interface Answer extends YearlessReading {
  readonly planted: PlantedYear | null;
}

/** Runs in the page. Self-contained: everything it uses is declared inside. */
function readYearlessPaint({ pattern, masks, ledger, bounds, plant }: Request): Answer {
  interface Box {
    left: number;
    top: number;
    right: number;
    bottom: number;
  }
  const root = document.documentElement;
  const edge: Box | null =
    bounds === null
      ? null
      : bounds === "viewport"
        ? { left: 0, top: 0, right: root.clientWidth, bottom: root.clientHeight }
        : {
            left: bounds.x,
            top: bounds.y,
            right: bounds.x + bounds.width,
            bottom: bounds.y + bounds.height,
          };

  /**
   * The frames that cut what `element` paints: its text, or with `own` false
   * its own box, which its own overflow does not cut. `null`: it paints nothing.
   */
  const cutsOf = (element: Element, own = true): Box[] | null => {
    const cuts: Box[] = [];
    // An absolutely positioned box is cut by its containing block's frames,
    // not by the static ancestors it passes on the way there.
    let passing = false;
    for (let at: Element | null = element; at !== null; at = at.parentElement) {
      const style = getComputedStyle(at);
      const positioned = style.position !== "static";
      if (at === element || !passing || positioned) {
        if (at !== element) passing = false;
        const box = at.getBoundingClientRect();
        if (/^inset\(\s*(?:50|[5-9]\d|100)%\s*\)$/.test(style.clipPath)) return null;
        const clip = /^rect\(([^)]+)\)$/.exec(style.clip);
        if (clip !== null && (style.position === "absolute" || style.position === "fixed")) {
          const [top, right, bottom, left] = (clip[1] ?? "")
            .split(/[\s,]+/)
            .map((part) => (part === "auto" ? Number.NaN : Number.parseFloat(part)));
          cuts.push({
            left: Number.isNaN(left) ? box.left : box.left + (left as number),
            top: Number.isNaN(top) ? box.top : box.top + (top as number),
            right: Number.isNaN(right) ? box.right : box.left + (right as number),
            bottom: Number.isNaN(bottom) ? box.bottom : box.top + (bottom as number),
          });
        }
        // `html` and `body` are not frames: their overflow is the viewport's
        // (a modal sets it on `body`), and a full-page capture is not cut by
        // it. An inline or `display: contents` box has nothing to cut with.
        // One axis can stay `visible` beside `clip` on the other, and paints.
        const cutsX = style.overflowX !== "visible";
        const cutsY = style.overflowY !== "visible";
        if (
          (own || at !== element) &&
          (cutsX || cutsY) &&
          style.display !== "inline" &&
          style.display !== "contents" &&
          at !== document.body &&
          at !== root
        ) {
          const left = box.left + at.clientLeft;
          const top = box.top + at.clientTop;
          // The client size is a whole number of pixels and the box is not
          // (`height: 1lh` is 25.5px): rounded up, it would put the frame's
          // edge half a pixel past the box that does the cutting.
          const right = Math.min(
            left + at.clientWidth,
            box.right - Number.parseFloat(style.borderRightWidth),
          );
          const bottom = Math.min(
            top + at.clientHeight,
            box.bottom - Number.parseFloat(style.borderBottomWidth),
          );
          cuts.push({
            left: cutsX ? left : Number.NEGATIVE_INFINITY,
            top: cutsY ? top : Number.NEGATIVE_INFINITY,
            right: cutsX ? right : Number.POSITIVE_INFINITY,
            bottom: cutsY ? bottom : Number.POSITIVE_INFINITY,
          });
        }
      }
      if (style.position === "fixed") break;
      if (style.position === "absolute") passing = true;
    }
    return cuts;
  };

  const labelOf = (element: Element): string => {
    const own = element.getAttribute("data-testid");
    if (own !== null) return own;
    const tag = element.tagName.toLowerCase();
    const near = element.closest("[data-testid]");
    return near === null ? tag : `${tag} in ${near.getAttribute("data-testid")}`;
  };

  const lineOf = (data: string): string => data.replace(/\s+/g, " ").trim().slice(0, 80);

  /** What is left of `rects` inside every frame and the picture. */
  const cutTo = (rects: Iterable<DOMRect>, cuts: readonly Box[]): Box[] => {
    const painted: Box[] = [];
    for (const rect of rects) {
      const box: Box = { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom };
      for (const cut of edge === null ? cuts : [...cuts, edge]) {
        box.left = Math.max(box.left, cut.left);
        box.top = Math.max(box.top, cut.top);
        box.right = Math.min(box.right, cut.right);
        box.bottom = Math.min(box.bottom, cut.bottom);
      }
      if (box.right > box.left && box.bottom > box.top) painted.push(box);
    }
    return painted;
  };
  const range = document.createRange();
  /** The painted part of the characters `start`–`end` of `node`. */
  const paintedOf = (node: Text, start: number, end: number, cuts: readonly Box[]): Box[] => {
    range.setStart(node, start);
    range.setEnd(node, end);
    return cutTo(range.getClientRects(), cuts);
  };
  /** The painted boxes that no one mask holds whole. */
  const bareOf = (painted: readonly Box[], over: readonly ClockRect[]): Box[] =>
    painted.filter(
      (box) =>
        !over.some(
          (mask) =>
            box.left >= mask.x &&
            box.top >= mask.y &&
            box.right <= mask.x + mask.width &&
            box.bottom <= mask.y + mask.height,
        ),
    );
  const rectOf = (box: Box): ClockRect => ({
    x: box.left,
    y: box.top,
    width: box.right - box.left,
    height: box.bottom - box.top,
  });

  interface Held {
    readonly node: Text;
    readonly element: Element;
    readonly data: string;
    readonly rows: Request["ledger"];
  }
  const held: Held[] = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const data = (node as Text).data;
    if (!new RegExp(pattern).test(data)) continue;
    const element = node.parentElement;
    // Not text: a rule or a statement that happens to hold `n/m`.
    if (element === null || element.closest("script, style, noscript, template") !== null) {
      continue;
    }
    const rows = ledger.filter((row) => element.closest(row.selector) !== null);
    held.push({ node: node as Text, element, data, rows });
  }
  // Text no ledger row reaches is what gains a year unanswered for.
  const targets = held.filter((one) => one.rows.length === 0);

  if (plant === null) {
    const unlisted: YearlessPaint[] = [];
    for (const { node, element, data, rows } of held) {
      if (getComputedStyle(element).visibility !== "visible") continue;
      const cuts = cutsOf(element);
      if (cuts === null) continue;
      for (const match of data.matchAll(new RegExp(pattern, "g"))) {
        const [bare] = bareOf(
          paintedOf(node, match.index, match.index + match[0].length, cuts),
          masks,
        );
        if (bare === undefined) continue;
        if (rows.some((row) => row.monthDays === null || row.monthDays.includes(match[0])))
          continue;
        unlisted.push({
          match: match[0],
          text: lineOf(data),
          element: labelOf(element),
          rect: rectOf(bare),
          refusedBy: rows[0]?.selector ?? null,
        });
      }
    }
    return { unlisted, plantable: targets.length > 0, planted: null };
  }

  const masked = [...new Set(plant.masked)];
  // A masked element's own box is read; what is inside it is under the mask.
  const watched = [...document.body.querySelectorAll("*")].filter(
    (element) => !masked.some((mask) => mask !== element && mask.contains(element)),
  );
  const boxes = (): ClockRect[] =>
    watched.map((element) => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return { x, y, width, height };
    });
  const sizeOf = (): Size => ({ width: root.scrollWidth, height: root.scrollHeight });
  const sameBox = (a: ClockRect, b: ClockRect): boolean =>
    a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
  const sameSize = (a: Size, b: Size): boolean => a.width === b.width && a.height === b.height;

  /** What the picture shows of a text node, or of an element's own box. */
  const paintOf = (node: Text | Element): Box[] => {
    const element = node instanceof Element ? node : node.parentElement;
    if (element === null || getComputedStyle(element).visibility !== "visible") return [];
    const cuts = cutsOf(element, !(node instanceof Element));
    if (cuts === null) return [];
    if (node instanceof Element) return cutTo(node.getClientRects(), cuts);
    range.selectNodeContents(node);
    return cutTo(range.getClientRects(), cuts);
  };
  // The written date has to stay under a mask, and so does everything else
  // under one: the words after the date, the element beside it. The first is
  // read from the written characters; the second by what each node under a
  // mask paints outside every mask, before against after — a text node by
  // its whole painted extent, an element by its own box, with or without a
  // background.
  const under: (Text | Element)[] = [];
  const listed = new Set<Node>();
  for (const mask of masked) {
    const inside = document.createTreeWalker(mask, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
    for (let node = inside.nextNode(); node !== null; node = inside.nextNode()) {
      if (listed.has(node)) continue;
      listed.add(node);
      under.push(node as Text | Element);
    }
  }
  const masksNow = (): ClockRect[] =>
    masked.flatMap((mask) => {
      const visibility = getComputedStyle(mask).visibility;
      if (visibility === "hidden" || visibility === "collapse") return [];
      const { x, y, width, height } = mask.getBoundingClientRect();
      return width > 0 && height > 0 ? [{ x, y, width, height }] : [];
    });
  const strayOf = (over: readonly ClockRect[]): Box[][] =>
    under.map((node) => bareOf(paintOf(node), over));

  const before = boxes();
  const pageBefore = sizeOf();
  const strayBefore = strayOf(masksNow());
  let after = before;
  let pageAfter = pageBefore;
  let strayAfter = strayBefore;
  const bare: PlantedYear["bare"][number][] = [];
  const shown = new Set<Node>();
  // Nothing in here yields: the page is not painted between the planting and
  // the putting back, and a throw from a reading still puts the text back.
  try {
    const starts = new Map<Held, number[]>();
    for (const target of targets) {
      let text = "";
      let from = 0;
      const at: number[] = [];
      for (const match of target.data.matchAll(new RegExp(pattern, "g"))) {
        text += target.data.slice(from, match.index);
        at.push(text.length);
        text += plant.text;
        from = match.index + match[0].length;
      }
      target.node.data = text + target.data.slice(from);
      starts.set(target, at);
    }
    after = boxes();
    pageAfter = sizeOf();
    const over = masksNow();
    strayAfter = strayOf(over);
    for (const target of targets) {
      if (getComputedStyle(target.element).visibility !== "visible") continue;
      const cuts = cutsOf(target.element);
      if (cuts === null) continue;
      for (const start of starts.get(target) ?? []) {
        const [out] = bareOf(paintedOf(target.node, start, start + plant.text.length, cuts), over);
        if (out === undefined) continue;
        shown.add(target.node);
        bare.push({
          text: lineOf(target.data),
          element: labelOf(target.element),
          rect: rectOf(out),
        });
      }
    }
  } finally {
    for (const target of targets) target.node.data = target.data;
  }
  const again = boxes();
  const restored =
    sameSize(sizeOf(), pageBefore) &&
    again.every((box, index) => sameBox(box, before[index] as ClockRect));

  // Every box counts, shown or not: what a moved box pushes may be text with
  // no element of its own, which nothing here reads.
  const movedAt = new Set<Element>();
  watched.forEach((element, index) => {
    if (!sameBox(before[index] as ClockRect, after[index] as ClockRect)) movedAt.add(element);
  });
  // A container moves because something in it did: name the masked elements
  // and the innermost boxes, in the page's order.
  const moved: PlantedYear["moved"][number][] = [];
  for (const wantMasked of [true, false]) {
    watched.forEach((element, index) => {
      if (!movedAt.has(element) || moved.length >= 8) return;
      const isMasked = masked.includes(element);
      if (isMasked !== wantMasked) return;
      if (!isMasked && [...element.children].some((child) => movedAt.has(child))) return;
      moved.push({
        element: labelOf(element),
        masked: isMasked,
        before: before[index] as ClockRect,
        after: after[index] as ClockRect,
      });
    });
  }
  under.forEach((node, index) => {
    const was = strayBefore[index] as Box[];
    const is = strayAfter[index] as Box[];
    if (shown.has(node) || JSON.stringify(was) === JSON.stringify(is)) return;
    const element = node instanceof Element ? node : node.parentElement;
    bare.push({
      text: node instanceof Element ? null : lineOf(node.data),
      element: element === null ? "" : labelOf(element),
      rect: rectOf((is[0] ?? was[0]) as Box),
    });
  });
  return {
    unlisted: [],
    plantable: targets.length > 0,
    planted: {
      planted: targets.map((target) => ({
        text: lineOf(target.data),
        element: labelOf(target.element),
      })),
      movedCount: movedAt.size,
      moved,
      page: { before: pageBefore, after: pageAfter },
      bare,
      restored,
    },
  };
}

function requestOf(
  masks: readonly ClockRect[],
  scope: ClockRect | null,
  picture: Picture,
  ledger: readonly YearlessPaintRow[],
): Omit<Request, "plant"> {
  return {
    pattern: YEARLESS_MONTH_DAY.source,
    masks,
    ledger: ledger.map((row) => ({
      selector: row.selector,
      monthDays: row.kind === "clock-year-date" ? row.monthDays : null,
    })),
    bounds: scope ?? (picture.kind === "viewport" ? "viewport" : null),
  };
}

/**
 * Every year-less `M/D` this shot paints outside `masks` that the ledger does
 * not answer for, and whether the page holds one to plant a year over.
 *
 * `scope` is an element capture's own box; a page capture passes `null` and
 * `picture` says whether the viewport or the whole document is shot.
 */
export async function findYearlessPaint(
  page: Page,
  masks: readonly ClockRect[],
  scope: ClockRect | null,
  picture: Picture,
  ledger: readonly YearlessPaintRow[] = YEARLESS_PAINT_LEDGER,
): Promise<YearlessReading> {
  const { unlisted, plantable } = await page.evaluate(readYearlessPaint, {
    ...requestOf(masks, scope, picture, ledger),
    plant: null,
  });
  return { unlisted, plantable };
}

/**
 * Writes the year-carrying date over every year-less `M/D` no ledger row
 * reaches, measures, and puts the text back. `masks` is the entry's own list:
 * an element the shooter hid under a surface still holds its box.
 */
export async function plantYear(
  page: Page,
  masks: readonly Locator[],
  scope: ClockRect | null,
  picture: Picture,
  ledger: readonly YearlessPaintRow[] = YEARLESS_PAINT_LEDGER,
): Promise<PlantedYear> {
  const masked: ElementHandle<Element>[] = [];
  try {
    for (const locator of masks) {
      for (const handle of await locator.elementHandles()) {
        masked.push(handle as ElementHandle<Element>);
      }
    }
    const { planted } = await page.evaluate(readYearlessPaint, {
      ...requestOf([], scope, picture, ledger),
      plant: { text: YEARLESS_PLANTED_DATE, masked },
    });
    if (planted === null) throw new Error("the planting returned no measurement");
    return planted;
  } finally {
    await Promise.all(masked.map((handle) => handle.dispose().catch(() => {})));
  }
}

/** Nothing outside the masks moved, nothing planted shows, and the page is as it was. */
export function plantedYearHolds(planted: PlantedYear): boolean {
  return (
    planted.movedCount === 0 &&
    planted.page.before.width === planted.page.after.width &&
    planted.page.before.height === planted.page.after.height &&
    planted.bare.length === 0 &&
    planted.restored
  );
}

const boxLine = (rect: ClockRect): string =>
  `x=${rect.x} y=${rect.y} w=${rect.width} h=${rect.height}`;

export function reportPlantedYear(name: string, planted: PlantedYear): string {
  const SHOWN = 8;
  const more = (count: number): string[] =>
    count > SHOWN ? [`  … and ${count - SHOWN} more`] : [];
  const { before, after } = planted.page;
  return [
    `${name}: with the year on its ${planted.planted.length} year-less month/day text(s) (“${YEARLESS_PLANTED_DATE}” written over each), this shot does not hold still.`,
    ...planted.planted.slice(0, SHOWN).map((one) => `  - “${one.text}” @ ${one.element}`),
    ...more(planted.planted.length),
    ...(planted.movedCount === 0
      ? []
      : [
          `${planted.movedCount} box(es) outside the masks moved:`,
          ...planted.moved.map(
            (one) =>
              `  - ${one.element}${one.masked ? " (masked)" : ""}\n` +
              `      ${boxLine(one.before)} → ${boxLine(one.after)}`,
          ),
          ...(planted.movedCount > planted.moved.length
            ? [`  … and ${planted.movedCount - planted.moved.length} more`]
            : []),
        ]),
    ...(before.width === after.width && before.height === after.height
      ? []
      : [`the page went from ${before.width}x${before.height} to ${after.width}x${after.height}.`]),
    ...(planted.bare.length === 0
      ? []
      : [
          `${planted.bare.length} thing(s) come to be painted outside every mask:`,
          ...planted.bare
            .slice(0, SHOWN)
            .map(
              (one) =>
                `  - ${one.text === null ? "the box of" : `“${one.text}” @`} ${one.element}\n` +
                `      box: ${boxLine(one.rect)}`,
            ),
          ...more(planted.bare.length),
        ]),
    ...(planted.restored
      ? []
      : ["the boxes did not read the same again once the text was put back."]),
    "",
    "A format that drops the year while it matches the viewer's prints these",
    "longer from 1 January on. The mask takes their pixels out of the picture",
    "and not their box, so every baseline of this shot repaints that day.",
    "  1. Hold the element's box in helpers/vrt-clock-css.ts (inline-block, a",
    "     width, overflow hidden, nowrap) so the longer text is cut under its mask.",
    "  2. Where the box cannot be held, widen the mask to the row the text",
    "     moves — never onto copy under test.",
    "Do not answer this by moving the seed instant until the string goes away:",
    "the format still reaches the element, and the next seed brings it back.",
  ].join("\n");
}

export function reportYearlessPaint(name: string, found: readonly YearlessPaint[]): string {
  const lines = found.map(
    (one) =>
      `  - “${one.match}” in “${one.text}” @ ${one.element}\n` +
      `      box: x=${one.rect.x} y=${one.rect.y} w=${one.rect.width} h=${one.rect.height}` +
      (one.refusedBy === null
        ? ""
        : `\n      the ledger row ${one.refusedBy} reaches it and does not list this date`),
  );
  return [
    `${name}: ${found.length} year-less month/day string(s) are painted in this shot outside every mask, and helpers/vrt-clock-registry.ts does not know them.`,
    ...lines,
    "",
    "A format that drops the year while it matches the viewer's prints a longer",
    "string from 1 January on, so a fixed instant here repaints the shot once a",
    "year. Read where the string comes from, then do the one that is true:",
    "  1. A FIXED seed instant through a year-omitting format (formatSlotLabel,",
    "     formatZonedShortDate): add a CLOCK_DERIVED_SURFACES row, mask it on",
    "     this entry and reserve its box in helpers/vrt-clock-css.ts.",
    "  2. An instant the seed pins to the clock's year (vrtClockYearInstant):",
    "     add a `clock-year-date` row to YEARLESS_PAINT_LEDGER with the dates it prints.",
    "  3. Not a date at all (3 of 5 written 3/5): add a `count` row to",
    "     YEARLESS_PAINT_LEDGER.",
    "Do not answer this by moving the seed instant until the string goes away:",
    "the format still reaches the element, and the next seed brings it back.",
  ].join("\n");
}

/**
 * Follow the stable visual inventory across locales, widths, layout breakpoints and text
 * spacing. Use `offsetWidth` because the stable scrollbar gutter can make `clientWidth`
 * wider than the visible page. Subtract ancestor clipping before comparing visible target
 * bounds, and compare targets only within one layer. Fixed overlays currently mount under
 * the body and escape clipping. Check content inside each box separately because a column
 * can overflow while the page still fits. Plant long words where the seed has none.
 * Exemptions may only shrink.
 */

import {
  boxesIntersect,
  type CoarseTargetExemption,
  describeBox,
  type MeasuredTarget,
  round,
  sameLayer,
  type TargetBox,
} from "./target-size.ts";

/** The four widths the lane measures, in the order it resizes to them. */
export const REFLOW_VIEWPORTS = [
  { width: 320, height: 800 },
  { width: 640, height: 800 },
  { width: 768, height: 1024 },
  { width: 1440, height: 900 },
] as const;

/**
 * The widths between 768 and 1440 where the stylesheet switches a layout — a
 * column arrives beside the body, a strip of tabs becomes a side list. The
 * body is at its narrowest just after its column arrives, often narrower than
 * on a 640px screen, and which of these widths that is differs by face (901
 * for a room's side column, 981 for a right rail, 1000 and 1001 for a settings
 * or a home column), so every face is read at every one. The lane reads them
 * once per face, in en under the text-spacing override — the longest words
 * the lane draws — on the page it already has open, after the four widths: a
 * width adds a stop per face and no opening. A band stop is judged by all
 * five readings, and a stop still red on CI's Linux takes a row in a stop
 * table like any other stop. The table answers to the stylesheet:
 * `collectMediaSwitchWidths` reads the switching widths off the page and
 * `bandWidthTableProblems` reddens the lane when the two sets differ.
 */
export const REFLOW_BAND_WIDTHS = [901, 941, 981, 1000, 1001, 1024, 1280] as const;

/** The viewport height a band stop is read at; no reading depends on it. */
export const REFLOW_BAND_STOP_HEIGHT = 900;

/**
 * The WCAG 1.4.12 text-spacing override, the same rule set the resilience
 * spec plants on /profile: line height 1.5, letter spacing 0.12em, word
 * spacing 0.16em, paragraph spacing 2em.
 */
export const TEXT_SPACING_CSS = `
  * {
    line-height: 1.5 !important;
    letter-spacing: 0.12em !important;
    word-spacing: 0.16em !important;
  }
  p { margin-bottom: 2em !important; }
`;

/** The root element's three widths, as the browser reports them. */
export interface PageMetrics {
  /** `documentElement.scrollWidth`: the document's laid-out width. */
  readonly scrollWidth: number;
  /** `documentElement.offsetWidth`: the scrollport — the viewport minus the reserved scrollbar gutter. */
  readonly offsetWidth: number;
  /** `documentElement.clientWidth`: includes the gutter; recorded for the attachment, never judged. */
  readonly clientWidth: number;
}

/** Read the root element's widths. Runs INSIDE the browser through `page.evaluate`. */
export function collectPageMetrics(): PageMetrics {
  const root = document.documentElement;
  return {
    scrollWidth: root.scrollWidth,
    offsetWidth: root.offsetWidth,
    clientWidth: root.clientWidth,
  };
}

/**
 * Reading 1: how far the document overflows its scrollport, in CSS px.
 * `clientWidth` is deliberately not an input — passing it changes nothing.
 */
export function pageOverflowPx(
  metrics: Pick<PageMetrics, "scrollWidth" | "offsetWidth"> &
    Partial<Pick<PageMetrics, "clientWidth">>,
): number {
  return metrics.scrollWidth - metrics.offsetWidth;
}

/** One element the browser-side collector found past the right edge before clipping. */
export interface EdgeElement {
  readonly label: string;
  /** The element's own border box. */
  readonly box: TargetBox;
  /** The box after every `overflow ≠ visible` ancestor clipped it, or `null` when nothing is left. */
  readonly visible: TargetBox | null;
  /** Whether the element or an ancestor is `position: fixed` — laid out against the viewport, so judged against `clientWidth`. */
  readonly fixed: boolean;
}

/**
 * Reading 2: the visible elements whose clipped box ends more than
 * `tolerance` px past the right edge — the scrollport for flow content, the
 * viewport for fixed overlays (a fixed `inset-0` scrim is as wide as the
 * viewport, gutter included, and scrolls nothing).
 */
export function elementsPastRightEdge(
  elements: readonly EdgeElement[],
  metrics: Pick<PageMetrics, "offsetWidth" | "clientWidth">,
  tolerance = 1,
): string[] {
  return elements
    .filter((element) => {
      if (element.visible === null || element.box.height <= 0 || element.box.width <= 0)
        return false;
      const limit = element.fixed ? metrics.clientWidth : metrics.offsetWidth;
      return element.visible.x + element.visible.width > limit + tolerance;
    })
    .map(
      (element) =>
        `${element.label}: right ${round((element.visible as TargetBox).x + (element.visible as TargetBox).width)}`,
    );
}

/** A pressable target with the part of its hit box a scroll ancestor leaves visible. */
export interface ReflowTarget extends MeasuredTarget {
  readonly visible: TargetBox | null;
}

/** What one measurement of one face at one width hands back. */
export interface ReflowGeometry {
  readonly page: PageMetrics;
  readonly edge: EdgeElement[];
  readonly targets: ReflowTarget[];
}

/**
 * Collect the geometry of the current viewport. Runs INSIDE the browser
 * through `page.evaluate`, so it closes over nothing: the selectors arrive as
 * its one argument and the result is plain data. The pressable-target walk
 * mirrors `collectPressableTargets` (disabled, hidden, sr-only and inline-text
 * targets are not targets; a native toggle and a switch read their label's
 * box; the layer is the nearest edge band) and adds the visible region each
 * target keeps after its scroll ancestors clip it.
 */
export function collectReflowGeometry(input: {
  pressable: string;
  exemptions: readonly string[];
  repaired: string;
  /** `EDGE_BAND_TOLERANCE_PX`, handed in because this function closes over nothing. */
  bandTolerance: number;
}): ReflowGeometry {
  const root = document.documentElement;
  // The edge-band rule, spelled the same in `collectPressableTargets`.
  const bands = new Map<Element, number>();
  const layerOf = (element: Element): number | "every" | null => {
    const within = (a: number, b: number) => Math.abs(a - b) <= input.bandTolerance;
    const own = element.getBoundingClientRect();
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      const style = getComputedStyle(node);
      if (style.position !== "fixed" && style.position !== "sticky") continue;
      // A click-through frame covers nothing: what shows through it is still pressed.
      if (style.pointerEvents === "none") continue;
      const rect = node.getBoundingClientRect();
      if (!within(rect.left, 0) || rect.right < root.offsetWidth - input.bandTolerance) continue;
      if (!within(rect.top, 0) && !within(rect.bottom, root.clientHeight)) continue;
      // A target that overhangs its band (an item hanging below a header) lies over the
      // content AND beside the band's own targets: it is compared with every layer.
      if (
        own.top < rect.top - input.bandTolerance ||
        own.bottom > rect.bottom + input.bandTolerance
      )
        return "every";
      const known = bands.get(node);
      if (known !== undefined) return known;
      bands.set(node, bands.size);
      return bands.size - 1;
    }
    return null;
  };
  const page: PageMetrics = {
    scrollWidth: root.scrollWidth,
    offsetWidth: root.offsetWidth,
    clientWidth: root.clientWidth,
  };
  const box = (element: Element): TargetBox => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  const intersect = (a: TargetBox, b: TargetBox): TargetBox | null => {
    const x = Math.max(a.x, b.x);
    const y = Math.max(a.y, b.y);
    const right = Math.min(a.x + a.width, b.x + b.width);
    const bottom = Math.min(a.y + a.height, b.y + b.height);
    if (right - x <= 0.5 || bottom - y <= 0.5) return null;
    return { x, y, width: right - x, height: bottom - y };
  };
  // The part of `own` every `overflow ≠ visible` ancestor leaves visible;
  // `html` and `body` are the scrollport itself and never clip here.
  const clipped = (element: Element, own: TargetBox): TargetBox | null => {
    let visible: TargetBox | null = own;
    for (
      let ancestor = element.parentElement;
      ancestor !== null && ancestor !== document.body && ancestor !== root && visible !== null;
      ancestor = ancestor.parentElement
    ) {
      const style = getComputedStyle(ancestor);
      if (style.overflowX !== "visible" || style.overflowY !== "visible") {
        visible = intersect(visible, box(ancestor));
      }
    }
    return visible;
  };
  const isFixed = (element: Element): boolean => {
    for (let node: Element | null = element; node !== null; node = node.parentElement) {
      if (getComputedStyle(node).position === "fixed") return true;
    }
    return false;
  };
  const describe = (element: Element): string => {
    const tag = element.tagName.toLowerCase();
    const testId = element.getAttribute("data-testid");
    const role = element.getAttribute("role");
    const text = (element.getAttribute("aria-label") ?? element.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24);
    return [
      tag,
      testId === null ? "" : `[data-testid="${testId}"]`,
      role === null ? "" : `[role="${role}"]`,
      text === "" ? "" : ` “${text}”`,
    ].join("");
  };
  const isRendered = (element: Element, style: CSSStyleDeclaration): boolean =>
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    style.opacity !== "0" &&
    element.getClientRects().length > 0;

  // Ignore text that scrolls inside a form control. Its value can exceed the field width
  // without causing page overflow.
  const edge: EdgeElement[] = [];
  for (const element of document.body.querySelectorAll("*")) {
    const tag = element.tagName.toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select" || tag === "script") continue;
    const style = getComputedStyle(element);
    if (!isRendered(element, style)) continue;
    const own = box(element);
    // An empty box (no width or no height) never reaches Chrome's scrollable
    // overflow, so reading 1 cannot see it; reading 2 drops it the same way.
    if (own.width <= 0 || own.height <= 0 || own.x + own.width <= page.offsetWidth + 1) continue;
    edge.push({
      label: describe(element),
      box: own,
      visible: clipped(element, own),
      fixed: isFixed(element),
    });
  }

  const isInlineInText = (element: Element): boolean => {
    if (getComputedStyle(element).display !== "inline") return false;
    const parent = element.parentNode;
    if (parent === null) return false;
    for (const sibling of parent.childNodes) {
      if (sibling.nodeType === Node.TEXT_NODE && (sibling.textContent ?? "").trim() !== "")
        return true;
    }
    return false;
  };
  const targets: ReflowTarget[] = [];
  for (const element of document.querySelectorAll(input.pressable)) {
    if (element.closest('[aria-hidden="true"]') !== null) continue;
    if ((element as HTMLButtonElement).disabled === true) continue;
    if (element.getAttribute("aria-disabled") === "true") continue;
    const style = getComputedStyle(element);
    if (!isRendered(element, style)) continue;
    const own = box(element);
    if (own.width <= 1 || own.height <= 1) continue;
    if (isInlineInText(element)) continue;

    let hit = own;
    let hitElement: Element = element;
    const tag = element.tagName.toLowerCase();
    const type = element.getAttribute("type");
    if (
      (tag === "input" && (type === "checkbox" || type === "radio")) ||
      element.getAttribute("role") === "switch"
    ) {
      const label = element.closest("label");
      if (label !== null) {
        hitElement = label;
        hit = box(label);
      }
    }
    let exemption: number | null = null;
    for (const [index, selector] of input.exemptions.entries()) {
      if (element.matches(selector)) {
        exemption = index;
        break;
      }
    }
    const repaired = element.matches(input.repaired) || hitElement.matches(input.repaired);
    targets.push({
      label: describe(element),
      own,
      hit,
      face: null,
      exemption,
      repaired,
      visible: clipped(hitElement, hit),
      layer: layerOf(hitElement),
    });
  }
  return { page, edge, targets };
}

function center(box: TargetBox): { x: number; y: number } {
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Whether a circle of `radius` around `at` reaches into `box` (shared edges do not count). */
export function circleMeetsBox(
  at: { x: number; y: number },
  radius: number,
  box: TargetBox,
  tolerance = 0.5,
): boolean {
  const nearestX = Math.min(Math.max(at.x, box.x), box.x + box.width);
  const nearestY = Math.min(Math.max(at.y, box.y), box.y + box.height);
  const dx = at.x - nearestX;
  const dy = at.y - nearestY;
  return Math.sqrt(dx * dx + dy * dy) + tolerance < radius;
}

/**
 * Reading 3: every visible, non-exempt target under `min` in either axis
 * that does not earn WCAG 2.5.8's spacing exception — a circle of diameter
 * `min` centred on the target meets no other visible target's hit box, and,
 * between two undersized targets, the two circles do not meet either. One
 * line each, naming the neighbour that spoils the exception. A neighbour is a
 * target of the same layer; one in another layer spoils nothing.
 */
export function fineUndersizedTargets(targets: readonly ReflowTarget[], min: number): string[] {
  const radius = min / 2;
  const visible = targets.filter((target) => target.visible !== null);
  const undersized = (target: ReflowTarget) => target.hit.width < min || target.hit.height < min;
  const lines: string[] = [];
  for (const target of visible) {
    if (target.exemption !== null || !undersized(target)) continue;
    const at = center(target.hit);
    const spoiler = visible.find((other) => {
      if (other === target || !sameLayer(other, target)) return false;
      if (circleMeetsBox(at, radius, other.hit)) return true;
      if (!undersized(other)) return false;
      const theirs = center(other.hit);
      const dx = at.x - theirs.x;
      const dy = at.y - theirs.y;
      return Math.sqrt(dx * dx + dy * dy) + 0.5 < min;
    });
    if (spoiler === undefined) continue;
    lines.push(
      `${target.label}: ${describeBox(target.hit)} — ${min}px circle intersects ${spoiler.label} (${describeBox(spoiler.hit)})`,
    );
  }
  return lines;
}

/**
 * Reading 4: every pair of VISIBLE hit boxes that cross, with at least one
 * non-exempt side — the coarse census's `overlappingTargets` with the part a
 * scroll ancestor clips away subtracted first, so a time grid's off-screen
 * slots never "cross" the buttons drawn over the grid's viewport. Only pairs
 * of one layer are compared, as in the census.
 */
export function overlappingVisibleTargets(targets: readonly ReflowTarget[]): string[] {
  const visible = targets.filter((target) => target.visible !== null);
  const lines: string[] = [];
  for (let i = 0; i < visible.length; i += 1) {
    for (let j = i + 1; j < visible.length; j += 1) {
      const a = visible[i] as ReflowTarget;
      const b = visible[j] as ReflowTarget;
      if (a.exemption !== null && b.exemption !== null) continue;
      if (!sameLayer(a, b)) continue;
      if (boxesIntersect(a.visible as TargetBox, b.visible as TargetBox)) {
        lines.push(`${a.label} (${describeBox(a.hit)}) × ${b.label} (${describeBox(b.hit)})`);
      }
    }
  }
  return lines;
}

/** The exemption table's row type is the coarse census's: selector, owning issue, face, reason. */
export type FineTargetExemption = CoarseTargetExemption;

/** One stop of the walk: a face at one locale, one width, one spacing state. */
export interface ReflowStop {
  readonly face: string;
  readonly locale: "ja" | "en" | "zh-Hans" | "zh-Hant";
  readonly width: number;
  readonly spacing: "plain" | "wide";
}

/**
 * Both spacing settings apply at the standard widths in English and Japanese.
 * English also covers band widths with extra spacing. Both Chinese locales
 * cover only `staff-jobs-open` at 320px, in either spacing setting.
 */
export function isLaneStop(stop: ReflowStop): boolean {
  if (stop.locale.startsWith("zh-")) return stop.face === "staff-jobs-open" && stop.width === 320;
  if (REFLOW_VIEWPORTS.some((viewport) => viewport.width === stop.width)) return true;
  return (
    (REFLOW_BAND_WIDTHS as readonly number[]).includes(stop.width) &&
    stop.locale === "en" &&
    stop.spacing === "wide"
  );
}

/** A stop one of the lane's stop tables keeps off the verdict today, owned by the issue that fixes the face. */
export interface ReflowStopExemption extends ReflowStop {
  /** The GitHub issue that removes this row by fixing the face. */
  readonly issue: string;
  readonly reason: string;
}

/**
 * The stops where a face still overflows, one row per stop, each
 * owned by the sibling issue that fixes it. SHRINK-ONLY: the fixing PR deletes
 * its row; a new row is a new debt and needs a new issue. A row whose stop
 * shows no red any more is stale and reddens the lane
 * (`staleReflowStopExemptions`). It excuses readings 1 and 2 only: readings
 * 3 and 4 have their own table (`FINE_TARGET_EXEMPTIONS`), reading 5 its
 * own (`BOX_CONTENT_STOP_EXEMPTIONS`).
 */
export const REFLOW_STOP_EXEMPTIONS: readonly ReflowStopExemption[] = [];

function sameStop(a: ReflowStop, b: ReflowStop): boolean {
  return (
    a.face === b.face && a.locale === b.locale && a.width === b.width && a.spacing === b.spacing
  );
}

export function reflowStopExemption(
  rows: readonly ReflowStopExemption[],
  stop: ReflowStop,
): ReflowStopExemption | undefined {
  return rows.find((row) => sameStop(row, stop));
}

/**
 * The rows declared on `face` whose stop showed no red in this walk — stale
 * rows the fixing PR forgot to delete, one line each.
 */
export function staleReflowStopExemptions(
  face: string,
  redStops: readonly ReflowStop[],
  rows: readonly ReflowStopExemption[],
): string[] {
  return rows
    .filter((row) => row.face === face && !redStops.some((stop) => sameStop(stop, row)))
    .map(
      (row) =>
        `${row.issue} ${row.locale} ${row.width}px ${row.spacing}: ${face}: no failures at this viewport (stale)`,
    );
}

const ISSUE_ID = /^#[1-9]\d*$/;

/**
 * The stop table's shape, judged offline: every row names a known face, a
 * stop the lane reads (`isLaneStop`), a GitHub issue and a reason, and no two
 * rows name one stop.
 */
export function reflowStopTableProblems(
  rows: readonly ReflowStopExemption[],
  faces: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  rows.forEach((row, index) => {
    const at = `row ${index + 1}`;
    if (!faces.has(row.face)) problems.push(`${at}: unknown face ${row.face}`);
    if (!isLaneStop(row))
      problems.push(`${at}: ${row.locale} ${row.width}px ${row.spacing} is not a stop of the lane`);
    if (!ISSUE_ID.test(row.issue)) problems.push(`${at}: issue must be #<n>, got ${row.issue}`);
    if (row.reason.trim() === "") problems.push(`${at}: empty reason`);
    if (rows.slice(0, index).some((earlier) => sameStop(earlier, row)))
      problems.push(`${at}: duplicate stop ${row.face} ${row.locale} ${row.width} ${row.spacing}`);
  });
  return problems;
}

/** One box whose content is wider than the box itself, as the browser reports it. */
export interface WiderThanBoxElement {
  /** Index of the container selector (the collector's input order) the element sits in. */
  readonly container: number;
  readonly label: string;
  /** `scrollWidth`: the box's content, overflow included, in whole CSS px. */
  readonly scrollWidth: number;
  /** `clientWidth`: the box's own inner width, in whole CSS px. */
  readonly clientWidth: number;
}

/** What one measurement of the containers handed in gives back. */
export interface BoxContents {
  /** Per selector, in input order: whether a rendered element matched it. */
  readonly found: boolean[];
  /** Every candidate box whose content is wider than the box, by any amount. */
  readonly wider: WiderThanBoxElement[];
}

/**
 * Collect reading 5's candidates. Runs INSIDE the browser through
 * `page.evaluate`, so it closes over nothing. The lane hands it `body`: the
 * whole page. A candidate is a named container or an element inside one that
 * is rendered, leaves its horizontal overflow unclipped (`overflow-x: visible`
 * — a scroll or clip box owns what runs past it), has a box of its own
 * (`inline` and `contents` have none, and report a client width of 0) and is
 * not a form control (a long value is the field's own scroll).
 * `tests/axe/box-contents.axe.spec.ts` runs it over fixture pages, one per
 * clause.
 */
export function collectBoxContents(selectors: readonly string[]): BoxContents {
  const describe = (element: Element): string => {
    const tag = element.tagName.toLowerCase();
    const testId = element.getAttribute("data-testid");
    const text = (element.getAttribute("aria-label") ?? element.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24);
    return [
      tag,
      testId === null ? "" : `[data-testid="${testId}"]`,
      text === "" ? "" : ` “${text}”`,
    ].join("");
  };
  const found: boolean[] = [];
  const wider: WiderThanBoxElement[] = [];
  const seen = new Set<Element>();
  for (const [container, selector] of selectors.entries()) {
    let rendered = false;
    for (const host of document.querySelectorAll(selector)) {
      if (host.getClientRects().length === 0) continue;
      rendered = true;
      for (const element of [host, ...host.querySelectorAll("*")]) {
        if (seen.has(element)) continue;
        seen.add(element);
        const tag = element.tagName.toLowerCase();
        if (tag === "input" || tag === "textarea" || tag === "select") continue;
        const style = getComputedStyle(element);
        if (style.display === "none" || style.display === "inline" || style.display === "contents")
          continue;
        if (style.visibility === "hidden" || style.overflowX !== "visible") continue;
        if (element.getClientRects().length === 0) continue;
        if (element.scrollWidth <= element.clientWidth) continue;
        // Chrome keeps a full-width closing bracket on a line it only half
        // fits (`text-spacing-trim: normal`): the bracket's blank half hangs
        // past the box and counts as scrollable overflow, while no ink leaves
        // it. Re-read with every bracket set full-width — the line wraps
        // instead of hanging, and what is still wider is content.
        const inline = (element as HTMLElement).style;
        const before = inline.getPropertyValue("text-spacing-trim");
        const priority = inline.getPropertyPriority("text-spacing-trim");
        inline.setProperty("text-spacing-trim", "space-all");
        const scrollWidth = element.scrollWidth;
        const clientWidth = element.clientWidth;
        if (before === "") inline.removeProperty("text-spacing-trim");
        else inline.setProperty("text-spacing-trim", before, priority);
        if (scrollWidth <= clientWidth) continue;
        wider.push({ container, label: describe(element), scrollWidth, clientWidth });
      }
    }
    found.push(rendered);
  }
  return { found, wider };
}

/**
 * Reading 5: the boxes whose content is more than 1 px wider than
 * the box. Both widths are whole px, so a sub-pixel glyph overhang rounds to
 * at most 1 and is not content leaving its box.
 */
export function contentWiderThanBox(elements: readonly WiderThanBoxElement[]): string[] {
  return elements
    .filter((element) => element.scrollWidth - element.clientWidth > 1)
    .map(
      (element) =>
        `${element.label}: content ${element.scrollWidth} in a box of ${element.clientWidth} (+${element.scrollWidth - element.clientWidth})`,
    );
}

/**
 * The stops where reading 5 is red, one row per stop, each owned by the issue
 * that brings the face's content back inside its box — empty today.
 * SHRINK-ONLY, the discipline of `REFLOW_STOP_EXEMPTIONS`: the fixing PR
 * deletes its rows, a new row is a new debt and needs a new issue, and a row
 * whose stop reads empty is stale and reddens the lane. A row takes reading 5
 * alone off its stop's verdict — and takes the whole reading off it, so a
 * second spill arriving at an exempt stop is seen only once the row is gone.
 * A row names a stop red on CI's Linux, where the lane's verdict is given;
 * another platform's fonts stop elsewhere.
 */
export const BOX_CONTENT_STOP_EXEMPTIONS: readonly ReflowStopExemption[] = [];

/**
 * A word no line can hold: 61 characters with no break opportunity, the shape
 * of a company, job or pool name a person typed with underscores.
 */
export const PLANTED_WORD = "Internationalization_Recruiting_Workspace_2026_final_xxxxxxxx";

/** The viewport the planted word is read at: the lane's narrowest stop. */
export const PLANTED_WORD_VIEWPORT = REFLOW_VIEWPORTS[0];

/** One element whose text the lane swaps for `PLANTED_WORD` on a face it has open. */
export interface PlantedWordRow {
  /** A face of the stable scan inventory. */
  readonly face: string;
  /** The `data-testid` of the element that draws a name or prose a person typed, a stored value of any length, or a label that carries a date. */
  readonly testId: string;
  /** `testId` is the start of an id that ends in a record's own id: the first such element drawn takes the word. */
  readonly prefix?: true;
  /** Read once more at `PLANTED_WORD_WIDE_VIEWPORT`: the row's kind ran out of its box at a desktop width too. */
  readonly wide?: true;
  /**
   * A CSS selector for the vessel the element sits in. The row then takes one
   * more reading at every width it is read at (`plantedBesideProblems`): the
   * element is inside the vessel, clear of the elements drawn beside it, and
   * no box around the word cuts it.
   */
  readonly beside?: string;
}

/** The second viewport of a `wide` row's face: reading 5 and the page are read again, the page still open. */
export const PLANTED_WORD_WIDE_VIEWPORT = { width: 1280, height: 800 } as const;

/**
 * Where the lane plants `PLANTED_WORD`. The seed holds no unbroken long name,
 * so a page that stopped breaking such a word inside its box would stay green
 * at every stop. The first four rows keep the document's own word-wrap default
 * (`overflow-wrap: break-word` on `html`, `app.css`) under a reading: a page
 * heading, a card's heading and paragraph, a slide-over's heading. Every row
 * after them names one element that sits where that default cannot reach — a
 * child of a row or of a wrapping row, a grid column, a box as wide as its
 * content — and wears `wrap-anywhere` itself (D-309): take the class off and
 * the row is red. One of them draws no typed value: a passkey's stored name,
 * which nobody types or changes on a screen and the row is handed at any
 * length. Its column can
 * shrink to nothing (`min-w-0 flex-1`), so the document's default folds the
 * word there too, and the row is red only once `min-w-0` is gone with the
 * class (D-313). A second one draws no typed value either: the button that
 * confirms a proposed interview slot, whose label carries the slot's date and
 * time. The button is a child of a wrapping row and as wide as its label, so
 * it wears the class itself. The seeded slot's own label is wider than the
 * row only at the turn of a year, when it carries the year, and the planted
 * word is wider on every day. A third is the button with which a candidate
 * chooses a proposed slot. It prints the same label with no other word, in a
 * wrapping row too, and wears the class for the same reason. Its English
 * label can be wider than the row when it carries a year beside a two-digit
 * month and day, a label the seeded slot never has, so the planted word
 * alone reads this button's fold. Other rows name the tags that carry a typed
 * name — the
 * person's, a job's owner's, a decision's addressee's, a skill's — where the
 * tag folds and the name inside it wears the class (D-310). The row after
 * them is a pool's kind tag, whose sentence carries a job's title when the
 * pool is tied to one: the tag itself wears the class (D-317). Other rows
 * cover material names where a candidate decides what to share (D-330): the
 * two forms of the `/privacy` row and the room's row. They were cut to one
 * line with an ellipsis, and a cut name hides from the readings above — a box
 * that clips is none of reading 5's candidates, and a clamp at two lines
 * passes the line count — so each also names its vessel (`beside`). The name
 * inside the preview's toggle wears `wrap-anywhere`; the plain name wears
 * nothing (its grid column has a width of its own and the document's default
 * folds the word there), so that row is red only once a cut comes back; the
 * room's row wraps, and its name wears `max-w-full`. The last row is a tag
 * that ends in “× Remove” (D-355): the shared `Chip` folds such a tag itself, and
 * the row plants the word in the name of the brief's seeded location, beside
 * its ×, inside the list of tags — take the fold off the part and the name
 * leaves the list. After a named face's last stop — en, text spacing widened,
 * the page still open — the lane resizes to `PLANTED_WORD_VIEWPORT`, swaps
 * each element's text for the word and reads that the word runs over more than
 * one line, that reading 5 is empty and that the page does not overflow; a
 * face with a `wide` row is then resized to `PLANTED_WORD_WIDE_VIEWPORT` and
 * the last two are read again; a `beside` row is read at each of its widths.
 * No opening is added. Not an exemption table:
 * every row is read, and a row whose element is not on the page is red.
 * What it does not watch: an element no row names. A value a person typed,
 * drawn in a new row without the class, stays green until a word that long
 * is in the seed.
 */
export const PLANTED_WORD_ROWS: readonly PlantedWordRow[] = [
  { face: "candidate-engagement", testId: "engagement-company" },
  { face: "candidate-engagement", testId: "job-facts-title" },
  { face: "candidate-engagement", testId: "job-facts-summary" },
  { face: "staff-decisions-panel", testId: "panel-title" },
  // Both sides: the breadcrumb's last item, a bubble, a fact row between bubbles.
  { face: "candidate-engagement", testId: "breadcrumb-current" },
  { face: "search-conversation", testId: "message-", prefix: true },
  { face: "search-conversation", testId: "sys-", prefix: true },
  // The candidate's side.
  { face: "candidate-engagement", testId: "engagement-job-title" },
  { face: "candidate-home", testId: "decision-heading" },
  { face: "candidate-home", testId: "decision-job-title" },
  { face: "candidate-home", testId: "decision-match-job-link" },
  { face: "candidate-home", testId: "decision-slot-choose-", prefix: true },
  { face: "search-decisions-fact", testId: "decision-heading" },
  { face: "candidate-profile", testId: "work-group-0-name" },
  { face: "candidate-profile", testId: "work-entry-0-position" },
  { face: "candidate-profile", testId: "skills-edit-0" },
  { face: "anonymous-public-job", testId: "public-job-organization" },
  { face: "anonymous-public-job", testId: "public-job-title" },
  { face: "anonymous-public-job", testId: "markdown-body" },
  { face: "anonymous-public-jobs-index", testId: "public-jobs-item-link" },
  { face: "search-browse", testId: "browse-title-", prefix: true },
  { face: "search-browse", testId: "job-row-company" },
  { face: "search-interests", testId: "interest-title-", prefix: true },
  { face: "search-interests", testId: "job-row-company" },
  { face: "search-job", testId: "posting-org" },
  { face: "search-job", testId: "other-posting-", prefix: true },
  { face: "candidate-privacy", testId: "refusals-derived-name" },
  { face: "candidate-privacy", testId: "refusals-name-", prefix: true },
  { face: "candidate-privacy", testId: "shared-candidacy-link-", prefix: true },
  { face: "candidate-reports", testId: "reports-event-job", wide: true },
  { face: "candidate-reports", testId: "reports-highlight-job" },
  { face: "search-conversation", testId: "conversation-topic" },
  { face: "search-conversation-agreement", testId: "conversation-earlier-topics" },
  { face: "candidate-oauth-consent", testId: "oauth-consent-host", wide: true },
  { face: "candidate-oauth-consent", testId: "oauth-consent-account-name", wide: true },
  // The company's side.
  { face: "staff-company", testId: "company-link-row" },
  { face: "staff-evaluate", testId: "request-job-", prefix: true },
  { face: "staff-evaluate-detail", testId: "request-job-title" },
  { face: "staff-evaluate-detail", testId: "evaluation-aspect-label" },
  { face: "staff-evaluate-detail", testId: "evaluation-aspect-option" },
  { face: "staff-decisions-advance", testId: "evaluation-aspect-label" },
  { face: "staff-decisions-advance", testId: "evaluation-aspect-option" },
  { face: "staff-job-settings-doc-eval", testId: "doc-aspects-label-0" },
  { face: "staff-job-settings-doc-eval", testId: "doc-aspects-option" },
  { face: "staff-job-settings-interview-eval", testId: "interview-aspects-label-0" },
  { face: "staff-job-settings-interview-eval", testId: "interview-aspects-option" },
  { face: "staff-job-room", testId: "job-tabs-title" },
  { face: "staff-job-pipeline", testId: "room-stage-row-", prefix: true },
  { face: "find-candidacy-room", testId: "back-to-room" },
  { face: "find-candidacy-room", testId: "candidacy-job-title", wide: true },
  { face: "find-candidate-room", testId: "candidate-name" },
  { face: "find-candidate-room", testId: "back-to-candidates" },
  { face: "find-candidate-room", testId: "room-origin-", prefix: true },
  { face: "find-candidate-room", testId: "room-propose-title-", prefix: true, wide: true },
  { face: "find-candidate-room", testId: "evaluation-rollup-job-", prefix: true },
  // A saved evaluation's aspect and its answer: a wrapping row, both fold (D-320).
  { face: "find-candidate-room", testId: "evaluation-rollup-aspect", wide: true },
  { face: "find-candidate-room", testId: "evaluation-rollup-answer", wide: true },
  { face: "find-job-room-panel", testId: "panel-title" },
  { face: "find-job-room-panel", testId: "evaluation-rollup-aspect", wide: true },
  { face: "find-job-room-panel", testId: "evaluation-rollup-answer", wide: true },
  { face: "find-pool-detail", testId: "member-door-", prefix: true },
  { face: "find-pool-detail", testId: "member-skills-", prefix: true },
  { face: "staff-inbox", testId: "candidate-", prefix: true, wide: true },
  { face: "staff-inbox", testId: "inbox-topic-", prefix: true, wide: true },
  { face: "staff-inbox-thread", testId: "thread-candidate" },
  { face: "staff-inbox-thread", testId: "thread-topic" },
  { face: "staff-inbox-thread", testId: "sys-", prefix: true },
  { face: "staff-report", testId: "report-job-chip-", prefix: true },
  { face: "staff-report", testId: "report-event-job", wide: true },
  { face: "staff-report", testId: "report-event-text", wide: true },
  { face: "staff-report", testId: "report-highlight-heading", wide: true },
  { face: "staff-report", testId: "report-highlight-row", wide: true },
  { face: "staff-report", testId: "report-ask-job" },
  { face: "staff-jobs-open", testId: "job-title-", prefix: true, wide: true },
  { face: "staff-org-home", testId: "home-board-job-", prefix: true, wide: true },
  { face: "staff-org-home", testId: "decision-candidate-name" },
  { face: "staff-decisions-reply", testId: "decision-job-title" },
  { face: "staff-org-oauth-consent", testId: "org-oauth-consent-host", wide: true },
  { face: "staff-org-oauth-consent", testId: "org-oauth-consent-account-name", wide: true },
  // A stored value nobody types on a screen: a passkey's name (D-313).
  { face: "equipped-settings-security", testId: "passkey-name-", prefix: true },
  // A button whose word carries a date and a time: it confirms a proposed interview slot.
  { face: "staff-decisions", testId: "decision-schedule-confirm-", prefix: true },
  // The tags that carry a typed name (D-310).
  { face: "staff-inbox", testId: "person-chip-name", wide: true },
  { face: "staff-inbox-thread", testId: "person-chip-name", wide: true },
  { face: "staff-org-home", testId: "person-chip-name", wide: true },
  { face: "staff-evaluate-detail", testId: "person-chip-name", wide: true },
  { face: "staff-jobs-open", testId: "person-chip-name" },
  { face: "find-candidate-room", testId: "person-chip-name" },
  { face: "staff-job-brief", testId: "people-owners-name-", prefix: true },
  { face: "staff-job-room", testId: "decision-addressee-note" },
  { face: "find-candidate-room", testId: "candidate-skills" },
  { face: "find-job-room-panel", testId: "candidate-skills" },
  // A tag whose one sentence can carry a job's title: the tag wears the class (D-317).
  { face: "find-pool-detail", testId: "pool-kind" },
  // A material's name where the candidate decides what to share: folded, never cut (D-330).
  {
    face: "candidate-privacy",
    testId: "privacy-material-preview-toggle-",
    prefix: true,
    wide: true,
    beside: '[data-testid="privacy-materials-rows"]',
  },
  {
    face: "candidate-privacy",
    testId: "privacy-material-name-",
    prefix: true,
    wide: true,
    beside: '[data-testid="privacy-materials-rows"]',
  },
  {
    face: "candidate-engagement",
    testId: "material-room-state-name-",
    prefix: true,
    beside: '[data-testid="material-room"]',
  },
  // A tag that ends in “× Remove” folds by itself (D-355): the seeded location's name, beside its ×.
  {
    face: "staff-job-brief",
    testId: "posting-job-locations-name-",
    prefix: true,
    beside: '[data-testid="posting-job-locations-chips"]',
  },
];

/** The table's shape, judged offline: a known face, a test id, a vessel selector when one is named, no row twice. */
export function plantedWordTableProblems(
  rows: readonly PlantedWordRow[],
  faces: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  rows.forEach((row, index) => {
    const at = `row ${index + 1}`;
    if (!faces.has(row.face)) problems.push(`${at}: unknown face ${row.face}`);
    if (row.testId.trim() === "") problems.push(`${at}: empty test id`);
    if (row.beside !== undefined && row.beside.trim() === "")
      problems.push(`${at}: empty vessel selector`);
    if (
      rows
        .slice(0, index)
        .some((earlier) => earlier.face === row.face && earlier.testId === row.testId)
    )
      problems.push(`${at}: duplicate row ${row.face} ${row.testId}`);
  });
  return problems;
}

/**
 * Swap the text of each named element for `word` and report, per row in input
 * order, the number of lines the word is drawn on — 0 when no rendered element
 * carries the id or it holds no text. Runs INSIDE the browser through
 * `page.evaluate`, so it closes over nothing. A `prefix` row takes the first
 * rendered element whose id starts with its `testId`. Only the element's first
 * non-blank text node is rewritten, in place: the elements around it and the
 * nodes the framework holds stay where they are. Every word is planted before
 * any is measured, so one row's word cannot be read ahead of its neighbour's.
 */
export function plantUnbrokenWord(input: {
  readonly rows: readonly { readonly testId: string; readonly prefix?: true }[];
  readonly word: string;
}): number[] {
  const planted = input.rows.map((row) => {
    const selector =
      row.prefix === true ? `[data-testid^="${row.testId}"]` : `[data-testid="${row.testId}"]`;
    for (const element of document.querySelectorAll(selector)) {
      if (element.getClientRects().length === 0) continue;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if ((node.textContent ?? "").trim() === "") continue;
        node.textContent = input.word;
        return node;
      }
    }
    return null;
  });
  return planted.map((node) => {
    if (node === null) return 0;
    const range = document.createRange();
    range.selectNodeContents(node);
    const tops = new Set<number>();
    for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
    return tops.size;
  });
}

/** The planted rows that did not hold: one line per element missing from the page or drawing the word on one line. */
export function plantedWordProblems(
  rows: readonly PlantedWordRow[],
  lines: readonly number[],
): string[] {
  return rows.flatMap((row, index) => {
    const drawn = lines[index] ?? 0;
    if (drawn === 0) return [`${row.testId}: no rendered element with text on ${row.face}`];
    if (drawn === 1)
      return [
        `${row.testId}: the word stays on one line on ${row.face} — it is cut or runs out of its box`,
      ];
    return [];
  });
}

/** A box in CSS px, as `getBoundingClientRect` reports it. */
export interface PlantedBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One box around the planted word, with what it reports of its own content. */
export interface PlantedHolder {
  readonly label: string;
  /** `overflow-x` is not `visible`: what runs past the box sideways is cut or scrolled away. */
  readonly clipsX: boolean;
  /** `overflow-y` is not `visible`. */
  readonly clipsY: boolean;
  readonly scrollWidth: number;
  readonly clientWidth: number;
  readonly scrollHeight: number;
  readonly clientHeight: number;
}

/** What the browser reports around one `beside` row's element, the word planted. */
export interface PlantedSurroundings {
  /** A rendered element with the row's id holds the planted word. */
  readonly found: boolean;
  readonly name: PlantedBox;
  /** The nearest ancestor matching the row's `beside` selector; null when none does. */
  readonly vessel: PlantedBox | null;
  /** The element's rendered siblings: what is drawn beside it in its row. */
  readonly neighbours: readonly { readonly label: string; readonly box: PlantedBox }[];
  /** Every box from the one that holds the word's line up to the named element. */
  readonly holders: readonly PlantedHolder[];
}

/**
 * Read what stands around each `beside` row's element. Runs INSIDE the
 * browser through `page.evaluate`, after `plantUnbrokenWord`, so it closes
 * over nothing. The element is the first rendered one with the row's id that
 * holds a text node equal to `word` — the one the plant rewrote. Its
 * neighbours are its rendered siblings. Its holders run from the element that
 * owns the word's line (the text node's nearest ancestor with a box of its
 * own — `inline` and `contents` have none) up to the named element.
 */
export function collectPlantedSurroundings(input: {
  readonly rows: readonly {
    readonly testId: string;
    readonly prefix?: true;
    readonly beside: string;
  }[];
  readonly word: string;
}): PlantedSurroundings[] {
  const describe = (element: Element): string => {
    const tag = element.tagName.toLowerCase();
    const testId = element.getAttribute("data-testid");
    return testId === null ? tag : `${tag}[data-testid="${testId}"]`;
  };
  const boxOf = (element: Element): PlantedBox => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  const hasBox = (element: Element): boolean => {
    const display = getComputedStyle(element).display;
    return display !== "inline" && display !== "contents";
  };
  const none: PlantedSurroundings = {
    found: false,
    name: { x: 0, y: 0, width: 0, height: 0 },
    vessel: null,
    neighbours: [],
    holders: [],
  };
  return input.rows.map((row) => {
    const selector =
      row.prefix === true ? `[data-testid^="${row.testId}"]` : `[data-testid="${row.testId}"]`;
    for (const element of document.querySelectorAll(selector)) {
      if (element.getClientRects().length === 0) continue;
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let text: Node | null = null;
      for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
        if (node.textContent === input.word) {
          text = node;
          break;
        }
      }
      if (text === null) continue;
      const chain: Element[] = [];
      for (let at = text.parentElement; at !== null; at = at.parentElement) {
        if (hasBox(at)) chain.push(at);
        if (at === element) break;
      }
      // An element with no box of its own is held by the nearest ancestor that has one.
      for (let at = element.parentElement; chain.length === 0 && at !== null; at = at.parentElement)
        if (hasBox(at)) chain.push(at);
      const vessel = element.closest(row.beside);
      const neighbours: { label: string; box: PlantedBox }[] = [];
      for (const sibling of element.parentElement?.children ?? []) {
        if (sibling === element || sibling.getClientRects().length === 0) continue;
        const box = boxOf(sibling);
        if (box.width > 0 && box.height > 0) neighbours.push({ label: describe(sibling), box });
      }
      return {
        found: true,
        name: boxOf(element),
        vessel: vessel === null ? null : boxOf(vessel),
        neighbours,
        holders: chain.map((holder) => {
          const style = getComputedStyle(holder);
          return {
            label: describe(holder),
            clipsX: style.overflowX !== "visible",
            clipsY: style.overflowY !== "visible",
            scrollWidth: holder.scrollWidth,
            clientWidth: holder.clientWidth,
            scrollHeight: holder.scrollHeight,
            clientHeight: holder.clientHeight,
          };
        }),
      };
    }
    return none;
  });
}

/**
 * The `beside` rows that did not hold, three clauses a row. (a) The element's
 * box is inside its vessel's. (b) It crosses none of its neighbours — and has
 * one: a row with nothing beside it reads nothing here. (c) No holder cuts the
 * word: a box that clips an axis holds no more than `tolerance` px of content
 * past itself on that axis. A box that clips nothing cuts nothing — content
 * past it is reading 5's, and a line taller than its box is the face's font,
 * not a cut — so the clause names no font-dependent stop. Clause (c) is what
 * sees a name cut to one line at a width the line count is not read at, and a
 * clamp that leaves two lines.
 */
export function plantedBesideProblems(
  rows: readonly PlantedWordRow[],
  surroundings: readonly PlantedSurroundings[],
  tolerance = 1,
): string[] {
  return rows.flatMap((row, index) => {
    const read = surroundings[index];
    if (read === undefined || !read.found)
      return [`${row.testId}: no rendered element holds the planted word on ${row.face}`];
    const problems: string[] = [];
    const { name, vessel } = read;
    if (vessel === null) {
      problems.push(`${row.testId}: no vessel ${row.beside ?? ""} around it on ${row.face}`);
    } else if (
      name.x < vessel.x - tolerance ||
      name.y < vessel.y - tolerance ||
      name.x + name.width > vessel.x + vessel.width + tolerance ||
      name.y + name.height > vessel.y + vessel.height + tolerance
    ) {
      problems.push(`${row.testId}: outside its vessel ${row.beside ?? ""} on ${row.face}`);
    }
    if (read.neighbours.length === 0)
      problems.push(`${row.testId}: nothing is drawn beside it on ${row.face}`);
    for (const neighbour of read.neighbours) {
      const across =
        Math.min(name.x + name.width, neighbour.box.x + neighbour.box.width) -
        Math.max(name.x, neighbour.box.x);
      const down =
        Math.min(name.y + name.height, neighbour.box.y + neighbour.box.height) -
        Math.max(name.y, neighbour.box.y);
      if (across > tolerance && down > tolerance)
        problems.push(`${row.testId}: over its neighbour ${neighbour.label} on ${row.face}`);
    }
    for (const holder of read.holders) {
      const cutAcross = holder.clipsX && holder.scrollWidth - holder.clientWidth > tolerance;
      const cutDown = holder.clipsY && holder.scrollHeight - holder.clientHeight > tolerance;
      if (cutAcross || cutDown)
        problems.push(
          `${row.testId}: ${holder.label} cuts the word on ${row.face} (content ${holder.scrollWidth}×${holder.scrollHeight} in a box of ${holder.clientWidth}×${holder.clientHeight})`,
        );
    }
    return problems;
  });
}

/** One table of switches the lane reads on a face it already has open. */
export interface SwitchTableRow {
  /** A face of the stable scan inventory. */
  readonly face: string;
  /** The `data-testid` of the `<table>`. */
  readonly testId: string;
  /** The face draws switches in the table: a table with none there is red. */
  readonly switches: boolean;
  /**
   * The table drops its heading row and stacks each record where its box is
   * narrower than this many CSS px; absent for a table that never stacks.
   * The box is read in whole px and the stylesheet decides on the fraction,
   * so a box within 1px of the width cannot be judged; the lane's stops are
   * tens of px from it.
   */
  readonly stacksUnder?: number;
  /**
   * The columns, counted from 0, whose heading and cells hold one line while
   * the table is in its column form: the short fixed words beside a column
   * that takes what is left. Not read in the stacked form.
   */
  readonly oneLineColumns?: readonly number[];
}

/**
 * The kind×channel tables of the settings' notification tabs, on the four
 * faces that draw one: the two personas with belongings draw switches, the
 * two seed faces draw notes. At every stop of a named face — the page already
 * open, nothing pressed — the lane reads that the table is no wider than the
 * box that would scroll it sideways, and that every switch says its word on
 * one line (D-314). Reading 5 does not see either: it leaves a scroll box's
 * own overflow to the box, and a word stood up one character a line is inside
 * its button. The same reading holds the stacked form to its box: a table
 * with three channel columns draws no heading row in a box under 384px, one
 * with two under 320px, and above that — and at every width for the one
 * column of the seed staff face — the heading row is drawn. Not an exemption
 * table: every row is read at every stop, and a row whose table is not on the
 * page is red. What it does not watch: a width between the lane's stops, and
 * a switch outside these tables.
 */
export const SWITCH_TABLE_ROWS: readonly SwitchTableRow[] = [
  {
    face: "equipped-settings-notifications",
    testId: "notifications-table",
    switches: true,
    stacksUnder: 384,
  },
  {
    face: "admin-settings-notifications",
    testId: "notifications-table",
    switches: true,
    stacksUnder: 320,
  },
  {
    face: "candidate-settings-notifications",
    testId: "notifications-table",
    switches: false,
    stacksUnder: 320,
  },
  { face: "staff-settings-notifications", testId: "notifications-table", switches: false },
  // No switch here: the invitations table stacks by its box, and in columns
  // only the address gives way to the role and the two dates.
  {
    face: "admin-org-members-invites",
    testId: "org-invites-table",
    switches: false,
    stacksUnder: 672,
    oneLineColumns: [1, 2, 3],
  },
];

/** The table's shape, judged offline: a known face, a test id, one row a face. */
export function switchTableRowsProblems(
  rows: readonly SwitchTableRow[],
  faces: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  rows.forEach((row, index) => {
    const at = `row ${index + 1}`;
    if (!faces.has(row.face)) problems.push(`${at}: unknown face ${row.face}`);
    if (row.testId.trim() === "") problems.push(`${at}: empty test id`);
    if (rows.slice(0, index).some((earlier) => earlier.face === row.face))
      problems.push(`${at}: a second row for ${row.face}`);
    if (row.stacksUnder !== undefined && !(row.stacksUnder > 0))
      problems.push(`${at}: a stacking width of ${row.stacksUnder}`);
    if (row.oneLineColumns !== undefined) {
      const columns = row.oneLineColumns;
      if (
        columns.length === 0 ||
        columns.some((column) => !Number.isInteger(column) || column < 0) ||
        new Set(columns).size !== columns.length
      )
        problems.push(`${at}: one-line columns ${JSON.stringify(columns)}`);
    }
  });
  return problems;
}

/** What one stop reads off a table of switches. */
export interface SwitchTableReading {
  /** A rendered element carries the test id. */
  readonly found: boolean;
  /** `scrollWidth` of the box that scrolls the table sideways: the table, overflow included, in whole CSS px. */
  readonly contentWidth: number;
  /** `clientWidth` of that box. */
  readonly boxWidth: number;
  /** The table's heading row is drawn: the column form. */
  readonly headingRow: boolean;
  /** Every rendered `role="switch"` inside the table: its name and the lines its word is drawn on. */
  readonly switches: readonly { readonly label: string; readonly lines: number }[];
  /**
   * Every rendered heading and body cell of the table: its column counted
   * from 0, its words, and the lines its content is drawn on (0 for a cell
   * that draws nothing).
   */
  readonly cells: readonly {
    readonly column: number;
    readonly heading: boolean;
    readonly text: string;
    readonly lines: number;
  }[];
}

/**
 * Read one table of switches. Runs INSIDE the browser through
 * `page.evaluate`, so it closes over nothing. The box is the table's nearest
 * ancestor that does not leave its horizontal overflow visible — the shared
 * `Table`'s own scroll box — and the table's parent where there is none.
 * `tests/axe/box-contents.axe.spec.ts` runs it over fixture pages.
 */
export function collectSwitchTable(testId: string): SwitchTableReading {
  const table = [...document.querySelectorAll(`[data-testid="${testId}"]`)].find(
    (element) => element.getClientRects().length > 0,
  );
  if (table === undefined)
    return {
      found: false,
      contentWidth: 0,
      boxWidth: 0,
      headingRow: false,
      switches: [],
      cells: [],
    };
  let box: Element = table.parentElement ?? table;
  for (let up = table.parentElement; up !== null; up = up.parentElement) {
    if (getComputedStyle(up).overflowX !== "visible") {
      box = up;
      break;
    }
  }
  const switches = [...table.querySelectorAll('[role="switch"]')]
    .filter((element) => element.getClientRects().length > 0)
    .map((element) => {
      const range = document.createRange();
      range.selectNodeContents(element);
      const tops = new Set<number>();
      for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top));
      return {
        label: (element.getAttribute("aria-label") ?? element.textContent ?? "")
          .trim()
          .slice(0, 40),
        lines: tops.size,
      };
    });
  const headingRow = [...table.querySelectorAll("thead tr")].some(
    (row) => row.getClientRects().length > 0,
  );
  // A line is counted off the words alone, by where they stand and not by
  // their tops: a chip's word and the words beside it share a line with tops
  // a few px apart, and the chip's own box would bridge two lines of its word.
  const cells = [...table.querySelectorAll("tr")].flatMap((tableRow) =>
    [...tableRow.children]
      .map((cell, column) => ({ cell, column }))
      .filter(({ cell }) => cell.getClientRects().length > 0)
      .map(({ cell, column }) => {
        const middles: number[] = [];
        const words = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        for (let node = words.nextNode(); node !== null; node = words.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of range.getClientRects()) {
            if (rect.width < 0.5 || rect.height < 0.5) continue;
            const middle = rect.top + rect.height / 2;
            if (!middles.some((seen) => Math.abs(seen - middle) < rect.height * 0.6))
              middles.push(middle);
          }
        }
        return {
          column,
          heading: cell.tagName === "TH",
          text: (cell.textContent ?? "").trim().slice(0, 40),
          lines: middles.length,
        };
      }),
  );
  return {
    found: true,
    contentWidth: box.scrollWidth,
    boxWidth: box.clientWidth,
    headingRow,
    switches,
    cells,
  };
}

/**
 * What a table of switches got wrong at one stop: it is not on the page, it is
 * more than 1 px wider than its box, it is in the column form where
 * its row says it stacks or stacked where it does not, a face that draws
 * switches has none, a switch's word is not on exactly one line, or, in the
 * column form, a column the row holds to one line has a heading or a cell on
 * more or fewer.
 */
export function switchTableProblems(row: SwitchTableRow, reading: SwitchTableReading): string[] {
  if (!reading.found) return [`${row.testId}: no rendered table on ${row.face}`];
  const problems: string[] = [];
  if (reading.contentWidth - reading.boxWidth > 1)
    problems.push(
      `${row.testId}: the table is ${reading.contentWidth} in a box of ${reading.boxWidth} (+${reading.contentWidth - reading.boxWidth})`,
    );
  const stacks = row.stacksUnder !== undefined && reading.boxWidth < row.stacksUnder;
  if (stacks && reading.headingRow)
    problems.push(
      `${row.testId}: a box of ${reading.boxWidth} is under ${row.stacksUnder} and the table still draws its heading row`,
    );
  if (!stacks && !reading.headingRow)
    problems.push(
      `${row.testId}: a box of ${reading.boxWidth} holds the columns and no heading row is drawn`,
    );
  if (row.switches && reading.switches.length === 0)
    problems.push(`${row.testId}: no switch in the table on ${row.face}`);
  for (const one of reading.switches) {
    if (one.lines !== 1)
      problems.push(
        `${row.testId}: the switch “${one.label}” draws its word on ${one.lines} lines`,
      );
  }
  if (row.oneLineColumns !== undefined && reading.headingRow) {
    for (const column of row.oneLineColumns) {
      const held = reading.cells.filter((cell) => cell.column === column);
      if (!held.some((cell) => cell.heading) || !held.some((cell) => !cell.heading))
        problems.push(`${row.testId}: column ${column} has no heading or no cell to read`);
      for (const cell of held) {
        if (cell.lines !== 1)
          problems.push(
            `${row.testId}: column ${column} draws “${cell.text}” on ${cell.lines} lines`,
          );
      }
    }
  }
  return problems;
}

/** One short button the lane reads on a face it already has open. */
export interface OneLineButtonRow {
  /** A face of the stable scan inventory. */
  readonly face: string;
  /** The button's `data-testid`, or what it starts with where `prefix` is set. */
  readonly testId: string;
  /** The test id ends in a record's id: every rendered button that starts with `testId` is read. */
  readonly prefix?: true;
  /**
   * The button's parent is a row that wraps: the button stands at the row's
   * end while it shares a line with what is drawn before it, and at the
   * row's start once it has moved under it.
   */
  readonly row?: "wraps";
}

/**
 * The buttons whose word is short and fixed, on the faces that draw them with
 * nothing pressed. At every stop of a named face — the page already open —
 * the lane reads the shape that was decided, never whether the word happens
 * to fit: the button's computed `white-space` is `nowrap` and its word is on
 * one line; and for a row that wraps, the parent's computed `flex-wrap` is
 * `wrap` and the button stands at the row's end beside its neighbour or at
 * the row's start under it. Which of the two a stop draws depends on the
 * font and is not named. Reading 5 sees neither: a word folded inside its
 * button is inside its box. Not an exemption table: every row is read at
 * every stop, and a row whose button is not on the page is red. What it does
 * not watch: a button no row names, a face that draws the same part only
 * after a press, a width between the lane's stops, and a row that puts its
 * button under the neighbour at every width — where the two share a line is
 * the font's to decide, so no stop is required to draw them side by side.
 * Text drawn off the button's line on purpose (a visually hidden label) reads
 * as a second line, and a button with no text at all as none; none of the
 * named buttons is either.
 */
export const ONE_LINE_BUTTON_ROWS: readonly OneLineButtonRow[] = [
  { face: "staff-job-brief", testId: "posting-save" },
  { face: "staff-job-brief", testId: "posting-description-rewrite-run", row: "wraps" },
  { face: "staff-jobs-new", testId: "import-url-add" },
  { face: "staff-evaluate-detail", testId: "evaluation-rewrite", prefix: true, row: "wraps" },
  { face: "staff-evaluate-panel", testId: "evaluation-rewrite", prefix: true, row: "wraps" },
  { face: "admin-org-members-invites", testId: "org-invite-menu-", prefix: true },
];

/** The table's shape, judged offline: a known face, a test id, one row a button of a face. */
export function oneLineButtonRowsProblems(
  rows: readonly OneLineButtonRow[],
  faces: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  rows.forEach((row, index) => {
    const at = `row ${index + 1}`;
    if (!faces.has(row.face)) problems.push(`${at}: unknown face ${row.face}`);
    if (row.testId.trim() === "") problems.push(`${at}: empty test id`);
    if (
      rows
        .slice(0, index)
        .some((earlier) => earlier.face === row.face && earlier.testId === row.testId)
    )
      problems.push(`${at}: a second row for ${row.testId} on ${row.face}`);
  });
  return problems;
}

/** What one stop reads off one rendered button a row names. */
export interface OneLineButtonReading {
  /** The button's whole `data-testid`. */
  readonly testId: string;
  /** The button's computed `white-space`. */
  readonly whiteSpace: string;
  /** The lines its text is drawn on: text boxes that share no height are two lines. */
  readonly lines: number;
  /** The parent's computed `flex-wrap`. */
  readonly rowWrap: string;
  /** The parent's content box, and the button's, left and right edges in CSS px. */
  readonly rowLeft: number;
  readonly rowRight: number;
  readonly left: number;
  readonly right: number;
  /**
   * Where the button stands against the element drawn before it in the row:
   * on its line, under it, or — with nothing drawn before it — alone.
   */
  readonly place: "beside" | "under" | "alone";
}

/**
 * Read every rendered button the rows name, one list a row, in the rows'
 * order. Runs INSIDE the browser through `page.evaluate`, so it closes over
 * nothing. `tests/axe/box-contents.axe.spec.ts` runs it over fixture pages.
 */
export function collectOneLineButtons(
  rows: readonly { readonly testId: string; readonly prefix?: true }[],
): OneLineButtonReading[][] {
  return rows.map((row) => {
    const selector =
      row.prefix === true ? `[data-testid^="${row.testId}"]` : `[data-testid="${row.testId}"]`;
    return [...document.querySelectorAll(selector)]
      .filter((element) => element.getClientRects().length > 0)
      .map((element) => {
        // The text nodes' own boxes, never an element's: a child that folds
        // its word is one box around both lines.
        const boxes: DOMRect[] = [];
        const texts = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        for (let node = texts.nextNode(); node !== null; node = texts.nextNode()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          for (const rect of range.getClientRects())
            if (rect.width > 0 && rect.height > 0) boxes.push(rect);
        }
        boxes.sort((a, b) => a.top - b.top);
        let lines = 0;
        let lineBottom = Number.NEGATIVE_INFINITY;
        for (const rect of boxes) {
          // A box whose middle is under the line so far starts the next line.
          if ((rect.top + rect.bottom) / 2 >= lineBottom) lines += 1;
          lineBottom = Math.max(lineBottom, rect.bottom);
        }
        const parent = element.parentElement ?? element;
        const parentStyle = getComputedStyle(parent);
        const parentRect = parent.getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        let before = element.previousElementSibling;
        while (before !== null && before.getClientRects().length === 0)
          before = before.previousElementSibling;
        const beforeRect = before?.getBoundingClientRect();
        return {
          testId: element.getAttribute("data-testid") ?? "",
          whiteSpace: getComputedStyle(element).whiteSpace,
          lines,
          rowWrap: parentStyle.flexWrap,
          rowLeft:
            parentRect.left +
            Number.parseFloat(parentStyle.borderLeftWidth) +
            Number.parseFloat(parentStyle.paddingLeft),
          rowRight:
            parentRect.right -
            Number.parseFloat(parentStyle.borderRightWidth) -
            Number.parseFloat(parentStyle.paddingRight),
          left: rect.left,
          right: rect.right,
          place:
            beforeRect === undefined ? "alone" : rect.top >= beforeRect.bottom ? "under" : "beside",
        };
      });
  });
}

/**
 * What one named button got wrong at one stop: it is not on the page, it does
 * not wear `nowrap`, its word is not on exactly one line, or — for a row that
 * wraps — the parent does not wrap, nothing is drawn before the button, or
 * the button is more than `tolerance` px off the row's end beside its
 * neighbour, or off the row's start under it.
 */
export function oneLineButtonProblems(
  row: OneLineButtonRow,
  readings: readonly OneLineButtonReading[],
  tolerance = 1,
): string[] {
  if (readings.length === 0) return [`${row.testId}: no rendered button on ${row.face}`];
  const problems: string[] = [];
  for (const one of readings) {
    if (one.whiteSpace !== "nowrap")
      problems.push(`${one.testId}: white-space is ${one.whiteSpace}, not nowrap`);
    if (one.lines !== 1) problems.push(`${one.testId}: the word is drawn on ${one.lines} lines`);
    if (row.row !== "wraps") continue;
    if (one.rowWrap !== "wrap")
      problems.push(`${one.testId}: the row's flex-wrap is ${one.rowWrap}, not wrap`);
    if (one.place === "alone")
      problems.push(`${one.testId}: nothing is drawn before the button in its row`);
    if (one.place === "beside" && Math.abs(one.rowRight - one.right) > tolerance)
      problems.push(
        `${one.testId}: beside its neighbour, the button ends at ${Math.round(one.right)} in a row that ends at ${Math.round(one.rowRight)}`,
      );
    if (one.place === "under" && Math.abs(one.left - one.rowLeft) > tolerance)
      problems.push(
        `${one.testId}: under its neighbour, the button starts at ${Math.round(one.left)} in a row that starts at ${Math.round(one.rowLeft)}`,
      );
  }
  return problems;
}

/** What the page's stylesheets say about the widths where a layout switches. */
export interface MediaSwitchReading {
  /** Stylesheets whose rules could be read. */
  readonly sheets: number;
  /** Distinct `@media` conditions found in them. */
  readonly conditions: number;
  /** Every width in the scanned range at which some condition answers differently than one px below, ascending. */
  readonly widths: number[];
}

/**
 * Read the widths at which the page's stylesheets switch. Runs INSIDE the
 * browser through `page.evaluate`, so it closes over nothing. Every `@media`
 * condition of every readable stylesheet — nested rules, imports and a
 * sheet's own `media` included — is handed, as written, to `matchMedia` in a
 * hidden `iframe` whose width steps through `from`..`to` one px at a time: the
 * browser resolves units, operators and spellings, and no condition text is
 * parsed here. A width is a switching width when any condition's answer
 * differs from the answer one px below. Each condition is asked on its own:
 * one nested under a parent that never applies still counts, which can ask
 * for a width the table does not need and never hides one. Not read: a width
 * a component switches at through `matchMedia` in script, a shadow root's
 * stylesheets, and `@container` conditions. The `iframe` is removed before
 * the function returns.
 */
export function collectMediaSwitchWidths(input: {
  from: number;
  to: number;
  /** The frame's height, so a condition that also asks for a height answers as it does at a band stop. */
  height: number;
}): MediaSwitchReading {
  const conditions = new Set<string>();
  let sheets = 0;
  const walk = (rules: CSSRuleList): void => {
    for (const rule of rules) {
      const media = (rule as Partial<CSSMediaRule>).media;
      if (media !== undefined && media !== null && media.mediaText !== "")
        conditions.add(media.mediaText);
      const imported = (rule as Partial<CSSImportRule>).styleSheet;
      if (imported !== undefined && imported !== null) read(imported);
      const nested = (rule as Partial<CSSGroupingRule>).cssRules;
      if (nested !== undefined) walk(nested);
    }
  };
  const read = (sheet: CSSStyleSheet): void => {
    let rules: CSSRuleList;
    try {
      rules = sheet.cssRules;
    } catch {
      // A cross-origin sheet hides its rules; it is not counted as read.
      return;
    }
    sheets += 1;
    if (sheet.media.mediaText !== "") conditions.add(sheet.media.mediaText);
    walk(rules);
  };
  for (const sheet of [...document.styleSheets, ...document.adoptedStyleSheets]) read(sheet);

  const widths: number[] = [];
  const frame = document.createElement("iframe");
  frame.setAttribute("aria-hidden", "true");
  frame.tabIndex = -1;
  const size = (width: number): void => {
    frame.style.setProperty("width", `${width}px`, "important");
  };
  frame.style.cssText =
    `position:fixed!important;left:0!important;top:0!important;height:${input.height}px!important;` +
    "min-width:0!important;max-width:none!important;border:0!important;padding:0!important;" +
    "visibility:hidden!important";
  size(input.from - 1);
  document.body.append(frame);
  try {
    const view = frame.contentWindow;
    if (view !== null) {
      const queries = [...conditions].map((condition) => view.matchMedia(condition));
      let below = queries.map((query) => query.matches);
      for (let width = input.from; width <= input.to; width += 1) {
        size(width);
        const here = queries.map((query) => query.matches);
        if (here.some((matches, index) => matches !== below[index])) widths.push(width);
        below = here;
      }
    }
  } finally {
    frame.remove();
  }
  return { sheets, conditions: conditions.size, widths };
}

/** The range `collectMediaSwitchWidths` scans for the lane: the two of the four widths the band lies between. */
export const REFLOW_BAND_RANGE = { from: 768, to: 1440 } as const;

/**
 * Whether the band-width table still says what the stylesheet says: one line
 * per width the stylesheet switches at and the lane does not read, one per
 * width the lane reads where nothing switches any more. The ends of the range
 * are stops of the four widths already and are not band widths. A reading
 * that found no stylesheet, no condition or no switching width is itself a
 * problem — an empty reading never agrees with anything.
 */
export function bandWidthTableProblems(
  reading: MediaSwitchReading,
  table: readonly number[] = REFLOW_BAND_WIDTHS,
  range: { readonly from: number; readonly to: number } = REFLOW_BAND_RANGE,
): string[] {
  const read = reading.widths.filter((width) => width > range.from && width < range.to);
  if (reading.sheets === 0 || reading.conditions === 0 || read.length === 0) {
    return [
      `read no switching width between ${range.from} and ${range.to} (${reading.sheets} stylesheets, ${reading.conditions} @media conditions): the band-width table cannot be checked`,
    ];
  }
  return [
    ...read
      .filter((width) => !table.includes(width))
      .map((width) => `the stylesheet switches at ${width}px and the lane does not read it`),
    ...table
      .filter((width) => !read.includes(width))
      .map((width) => `no @media condition switches at ${width}px any more`),
  ];
}

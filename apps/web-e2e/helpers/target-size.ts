/**
 * The coarse-pointer census (D-207): the standing instrument that measures
 * every pressable target's hit box on every stable face — company side and
 * candidate side alike — at the mobile viewport with `hasTouch`, and the
 * shrink-only tables of what it does not redden yet — the kinds that do not
 * reach 44×44, and the crossings held on one face — each row owned by the
 * issue that will remove it. Both tables are empty. The same touch context
 * reads three more stops in English — 320 wide, 1024 wide (the wide
 * navigation), and 768 wide under the WCAG 1.4.12 text spacing — and none of
 * them has a table.
 *
 * What a "pressable target" is, and what box the finger gets, live here in
 * one place so the e2e spec, the unit test and the exemption table read the
 * same definition: a pressable target is an element that does something when
 * pressed (a link, a button, a tab, a menu item, a choice, a switch, a
 * disclosure) or that takes the finger's input (a text field, a select, a
 * textarea, a combobox — a target too, D-211); an inline link inside running
 * text is WCAG 2.5.8's own exception. A native checkbox or
 * radio is pressed through its `<label>` (the browser forwards the tap), and a
 * `role="switch"` button through the wordless label the shared Switch wraps it
 * in, so those two read the label's box; everything else reads its own.
 *
 * The faces are the stable scan inventory itself (`VRT_STABLE_SCAN_TARGETS`),
 * never a second list of realms: a face added there is walked here with no
 * other edit.
 */

export const COARSE_TARGET_MIN_PX = 44;

/** Every pressable target the census walks, as one CSS selector list. */
export const PRESSABLE_TARGET_SELECTOR = [
  "a[href]",
  "button",
  // `input` covers every type; the checkbox and radio rows stay so the
  // label branch below keeps its own spelling (`querySelectorAll` is a set).
  // Beyond the text fields this also reads a `type="range"` slider (the
  // avatar crop dialog, opened only after a file is picked — never a listed
  // face), a bare `type="file"` wherever a listed face draws one visibly,
  // and the OTP cells, whose faces are not listed: their width is 36 by
  // ruling (D-230) and the census has no definition for that width yet.
  "input",
  'input[type="checkbox"]',
  'input[type="radio"]',
  "select",
  "textarea",
  '[role="combobox"]',
  '[role="button"]',
  '[role="switch"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menuitemcheckbox"]',
  '[role="menuitemradio"]',
  '[role="option"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="link"]',
  "summary",
].join(", ");

/**
 * The kinds already repaired: the four outer-box kinds the shared parts grew
 * (D-207), every element that wears `.coarse-hit-target` itself — by
 * definition 44×44 under a coarse pointer, so never a kind the table may
 * carry — and the one-axis `.coarse-hit-height` the shared Button face wears
 * (D-296): its height is 44 by the same rule and its width is its own
 * content's, so a Button under 44 wide is a finding to repair, never a row.
 * The class has two other wearers a ruling lets under 44 wide — the OTP cells
 * (36, D-230) and the slot card's weekday boxes (a seventh of a row narrower
 * than 308, D-282) — and neither is drawn in the state a listed face opens
 * in. Walking either starts by giving the census a definition for that
 * width; this entry refuses a row for them as well.
 * Pinned ABSENT from the exemption table by `target-size.test.ts` (by
 * spelling), and — because a spelling pin stops no respelling — matched
 * against every EXEMPT element by the census itself: an exempt target that
 * is one of these kinds reddens the face (`reExemptedTargets`).
 */
export const REPAIRED_TARGET_SELECTORS = [
  '[data-testid$="ref-chip"]',
  '[role="tab"][data-orientation]',
  "nav[aria-label] a[data-state]",
  'label:has(input[type="checkbox"])',
  'label:has(input[type="radio"])',
  '[data-testid="dialog-close"]',
  ".coarse-hit-target",
  ".coarse-hit-height",
] as const;

export interface CoarseTargetExemption {
  /** A selector matched with `Element.matches` against the pressable element itself. */
  readonly selector: string;
  /** The GitHub issue that removes this row by fixing the kind. */
  readonly issue: string;
  /** One stable scan target id where the selector matches today — the row goes stale when it matches nothing there. */
  readonly face: string;
  readonly reason: string;
}

/**
 * The kinds that do not reach 44×44 on a coarse pointer yet, one row per kind,
 * each owned by the sibling issue that fixes it. SHRINK-ONLY: the PR that fixes
 * a kind deletes its row; a new row is a new debt and needs a new issue. A row
 * whose selector matches nothing on its declared face is stale and reddens
 * the census — the same discipline as `NARROWED_STABLE_SCAN_TARGETS` in
 * `scripts/check-axe-baseline.ts`.
 */
export const COARSE_TARGET_EXEMPTIONS: readonly CoarseTargetExemption[] = [];

export interface CoarseCrossingHold {
  /** A selector matched with `Element.matches` against the pressable element on one side of the crossing. */
  readonly selector: string;
  /** The GitHub issue that removes this row by settling the crossing. */
  readonly issue: string;
  /** The stable scan target id the row is declared on — it holds nothing on any other face. */
  readonly face: string;
  readonly reason: string;
}

/**
 * The crossings the census does not redden yet, one row per face and element,
 * each owned by the issue that settles it. A row holds exactly one thing: on
 * its face, a crossing between the element it names and an element no row
 * names. Two named elements crossing each other, every other crossing on the
 * face, and the face's size readings stay red. SHRINK-ONLY like the table
 * above, and stale the same way: a row whose selector matches nothing on its
 * face reddens the census. Whether the pair crosses is not what keeps a row
 * alive — where the page's content lands under a band pinned to the viewport
 * moves with the font metrics of the machine. Empty: a band pinned to the
 * viewport's edge and the content passing under it are two layers
 * (`EDGE_BAND_TOLERANCE_PX`), so that pair is never compared and needs no row.
 */
export const COARSE_CROSSING_HOLDS: readonly CoarseCrossingHold[] = [];

/**
 * The tolerance, in CSS px, of the one definition of an EDGE BAND both
 * browser-side collectors apply (`collectPressableTargets` here,
 * `collectReflowGeometry` in `reflow-geometry.ts`): an element whose computed
 * `position` is `fixed` or `sticky`, whose box starts within this many px of
 * the scrollport's left edge and reaches within this many px of its right
 * edge, whose top or bottom sits within this many px of the viewport's top or
 * bottom at the moment of measurement, and which takes the pointer
 * (`pointer-events` is not `none`). A pressable target's LAYER is its nearest
 * band — itself or an ancestor — or the flow when it has none; a target whose
 * hit box overhangs its band's top or bottom is in EVERY layer, compared with
 * the band's targets and the flow's alike.
 *
 * Every reading that compares two targets compares targets of one layer only
 * (`sameLayer`): a band stays drawn over the content, and content that has
 * scrolled under it is covered there and pressed after scrolling it clear, so
 * two boxes of different layers overlapping is no mis-press. Read from
 * computed style and boxes, never from an attribute the author picks. A
 * `sticky` or `fixed` element that is not full-width (a side rail, a toast, a
 * count pill) is no band and stays in the flow; so does a `sticky` element
 * still at its natural place away from the edge, and a click-through frame.
 * Size readings never look at the layer.
 * `tests/axe/edge-band.axe.spec.ts` runs both collectors over fixture pages:
 * dropping a clause from both collectors reddens at least one of them. Not
 * measured: content a band covers that no scroll can bring clear (flow
 * content pulled under a top band at scroll position 0), and two different
 * bands' targets over each other.
 */
export const EDGE_BAND_TOLERANCE_PX = 1;

/** WCAG 2.5.8 Target Size (Minimum): the fine-pointer floor the reflow lane measures at every width. */
export const FINE_TARGET_MIN_PX = 24;

/**
 * The kinds that do not reach 24×24 on a fine pointer and do not earn the
 * 24px-circle spacing exception yet (`reflow-geometry.ts`), one row per kind,
 * each owned by the issue that fixes it. Same shape, same shrink-only
 * discipline and the same three judges as the coarse table: the offline shape
 * check, the stale-row check per face and the repaired-kind check — a row for a
 * kind the shared parts already repaired is refused whatever its spelling.
 */
export const FINE_TARGET_EXEMPTIONS: readonly CoarseTargetExemption[] = [];

/** The box the census reads, in CSS px relative to the viewport. */
export interface TargetBox {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** One pressable target as the browser-side collector reports it. */
export interface MeasuredTarget {
  /** Tag, testid, role and the first words of the accessible text — for the red's message. */
  readonly label: string;
  /** The element's own box. */
  readonly own: TargetBox;
  /** The finger's box: a label's for a native toggle or a switch, else `own`. */
  readonly hit: TargetBox;
  /**
   * The box the face draws, where the target is a wordless outer box around
   * it: the pill span of a RefChip, the margin box of a bare toggle's input
   * (the caller's `mt-1` rides inside the label), the track of a Switch.
   * `null` where face and target are one element.
   */
  readonly face: TargetBox | null;
  /** The index of the first exemption row whose selector matched, or `null`. */
  readonly exemption: number | null;
  /** Whether the element is one of the kinds this layer repaired (`REPAIRED_TARGET_SELECTORS`). */
  readonly repaired: boolean;
  /**
   * The index of the first crossing-hold selector the element matched, into
   * the list the collector was handed — the holds of the face being read
   * (`crossingHoldsOnFace`), never the whole table. `null` where none
   * matched; absent on targets a lane that holds nothing builds itself.
   */
  readonly crossingHold?: number | null;
  /**
   * The edge band the target sits in — a number naming one band of this
   * measurement — `null` for the flow, or `"every"` for a target that
   * overhangs its band (`EDGE_BAND_TOLERANCE_PX`). Absent reads as the flow.
   */
  readonly layer?: number | "every" | null;
}

/**
 * Whether two targets are compared: the same edge band, both in the flow, or
 * either one overhanging its band.
 */
export function sameLayer(
  a: Pick<MeasuredTarget, "layer">,
  b: Pick<MeasuredTarget, "layer">,
): boolean {
  const layerA = a.layer ?? null;
  const layerB = b.layer ?? null;
  return layerA === "every" || layerB === "every" || layerA === layerB;
}

/**
 * Collect every pressable target on the page. Runs INSIDE the browser through
 * `page.evaluate`, so it closes over nothing: the selectors arrive as its one
 * argument and the result is plain data.
 */
export function collectPressableTargets(input: {
  pressable: string;
  exemptions: readonly string[];
  repaired: string;
  /** The selectors of the crossing holds declared on the face being read; omitted by a lane that holds none. */
  crossingHolds?: readonly string[];
  /** `EDGE_BAND_TOLERANCE_PX`, handed in because this function closes over nothing. */
  bandTolerance: number;
}): MeasuredTarget[] {
  const root = document.documentElement;
  // The edge-band rule, spelled the same in `collectReflowGeometry`.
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
  const box = (element: Element): TargetBox => {
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  };
  // The face a wordless label fits is the input's MARGIN box: the caller's
  // own `mt-1` stays on the input (R4) and the label wraps it, margin and all.
  const marginBox = (element: Element): TargetBox => {
    const own = box(element);
    const style = getComputedStyle(element);
    const top = Number.parseFloat(style.marginTop) || 0;
    const right = Number.parseFloat(style.marginRight) || 0;
    const bottom = Number.parseFloat(style.marginBottom) || 0;
    const left = Number.parseFloat(style.marginLeft) || 0;
    return {
      x: own.x - left,
      y: own.y - top,
      width: own.width + left + right,
      height: own.height + top + bottom,
    };
  };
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
  const isWordless = (label: Element): boolean => {
    for (const node of label.childNodes) {
      if (node.nodeType === Node.TEXT_NODE && (node.textContent ?? "").trim() !== "") return false;
      if (node.nodeType === Node.ELEMENT_NODE && (node.textContent ?? "").trim() !== "")
        return false;
    }
    return true;
  };
  const targets: MeasuredTarget[] = [];
  for (const element of document.querySelectorAll(input.pressable)) {
    if (element.closest('[aria-hidden="true"]') !== null) continue;
    if ((element as HTMLButtonElement).disabled === true) continue;
    if (element.getAttribute("aria-disabled") === "true") continue;
    const style = getComputedStyle(element);
    if (style.display === "none" || style.visibility === "hidden") continue;
    if (element.getClientRects().length === 0) continue;
    const own = box(element);
    // sr-only (1×1, clipped) and collapsed boxes are not targets a finger can aim at.
    if (own.width <= 1 || own.height <= 1) continue;
    if (isInlineInText(element)) continue;

    let hit = own;
    // The element whose box the finger gets: the label around a native
    // toggle or a switch, else the element itself.
    let hitElement: Element = element;
    let face: TargetBox | null = null;
    const tag = element.tagName.toLowerCase();
    const type = element.getAttribute("type");
    if (tag === "input" && (type === "checkbox" || type === "radio")) {
      const label = element.closest("label");
      if (label !== null) {
        hitElement = label;
        hit = box(label);
        if (isWordless(label)) face = marginBox(element);
      }
    } else if (element.getAttribute("role") === "switch") {
      const label = element.closest("label");
      if (label !== null) {
        hitElement = label;
        hit = box(label);
        face = own;
      }
    } else if ((element.getAttribute("data-testid") ?? "").endsWith("ref-chip")) {
      const pill = element.firstElementChild;
      if (pill !== null) face = box(pill);
    }

    let exemption: number | null = null;
    for (const [index, selector] of input.exemptions.entries()) {
      if (element.matches(selector)) {
        exemption = index;
        break;
      }
    }

    let crossingHold: number | null = null;
    for (const [index, selector] of (input.crossingHolds ?? []).entries()) {
      if (element.matches(selector)) {
        crossingHold = index;
        break;
      }
    }

    // Judged on the element AND the label whose box it reads: the census
    // walks the `<input>`, while the repaired kind for a toggle is its label.
    const repaired = element.matches(input.repaired) || hitElement.matches(input.repaired);

    const testId = element.getAttribute("data-testid");
    const role = element.getAttribute("role");
    const text = (element.getAttribute("aria-label") ?? element.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24);
    const label = [
      tag,
      testId === null ? "" : `[data-testid="${testId}"]`,
      role === null ? "" : `[role="${role}"]`,
      text === "" ? "" : ` “${text}”`,
    ].join("");
    targets.push({
      label,
      own,
      hit,
      face,
      exemption,
      repaired,
      crossingHold,
      layer: layerOf(hitElement),
    });
  }
  return targets;
}

export function round(value: number): number {
  return Math.round(value * 10) / 10;
}

export function describeBox(box: TargetBox): string {
  return `${round(box.width)}×${round(box.height)} @${round(box.x)},${round(box.y)}`;
}

/**
 * Every exempt target that is one of the repaired kinds, one line each: a
 * respelled exemption row (`[role=tab]`, `button[role="tab"]`, an `:is()`
 * wrapper) passes the spelling pin in `target-size.test.ts`, but the element
 * it matches is still a repaired kind, and that is what this reads.
 */
export function reExemptedTargets(
  targets: readonly MeasuredTarget[],
  exemptions: readonly CoarseTargetExemption[],
): string[] {
  return targets
    .filter((target) => target.exemption !== null && target.repaired)
    .map((target) => {
      const row = exemptions[target.exemption as number];
      return `${target.label}: repaired target still matches exemption ${row?.issue ?? "?"} ${row?.selector ?? "?"}`;
    });
}

/** Every non-exempt target whose hit box is under `min` in either axis, one line each. */
export function undersizedTargets(targets: readonly MeasuredTarget[], min: number): string[] {
  return targets
    .filter(
      (target) => target.exemption === null && (target.hit.width < min || target.hit.height < min),
    )
    .map((target) => `${target.label}: ${describeBox(target.hit)}`);
}

/**
 * The elements whose width under a coarse pointer is held by their own
 * content instead of a CSS floor: the wearers of the one-axis
 * `.coarse-hit-height` — the shared Button face (D-296) and, in a state no
 * listed face opens in, the slot card's weekday boxes (the OTP cells wear it
 * too and are skipped as form controls). In a row of flex items such an element keeps
 * the default floor — its longest word plus its padding and border — so a
 * row that cannot hold its buttons wraps instead of squeezing a word out of
 * its box. The reading follows the class: a Button face that stops wearing
 * it is no longer read here, and `button.test.tsx` is what pins the class.
 */
export const CONTENT_WIDTH_SELECTOR = ".coarse-hit-height";

/** The census's second coarse stop (D-296): English, the narrowest width WCAG 1.4.10 names. */
export const NARROW_COARSE_STOP = {
  locale: "en",
  viewport: { width: 320, height: 800 },
} as const;

/**
 * The census's third coarse stop: English at 1024, the first width that draws
 * the wide navigation (`lg`). Its two rows of links are outer targets around
 * pills that keep their density, and English is the locale whose labels fill
 * the row — the staff top row fits one line at this width only because the
 * name in the user-menu pill gives way.
 */
export const WIDE_COARSE_STOP = {
  locale: "en",
  viewport: { width: 1024, height: 768 },
} as const;

/**
 * The census's fourth coarse stop: English at 768 under the WCAG 1.4.12 text
 * spacing. A target whose 44 came from its line height loses it when the
 * reader's spacing sets the line height to 1.5; 768 is a width where the
 * import drawer's bar is drawn and stays on one line.
 */
export const SPACED_COARSE_STOP = {
  locale: "en",
  viewport: { width: 768, height: 800 },
} as const;

/** One content-width element: the box it has, and the box its own content asks for. */
export interface ContentWidthReading {
  readonly label: string;
  /** The rendered box's width, in CSS px. */
  readonly width: number;
  /** The width the element takes when sized to its min-content alone, in CSS px. */
  readonly minContent: number;
}

/**
 * Measure every rendered element matching `selector` against its own
 * min-content width. Runs INSIDE the browser through `page.evaluate`, so it
 * closes over nothing. The min-content width is read by taking the element
 * out of its row's share for one layout (`width: min-content`, no floor, no
 * cap, no flex) and putting its inline style back. A form control is skipped:
 * its min-content is the browser's default field width, not its value.
 */
export function collectContentWidths(selector: string): ContentWidthReading[] {
  const readings: ContentWidthReading[] = [];
  for (const element of document.querySelectorAll<HTMLElement>(selector)) {
    const tag = element.tagName.toLowerCase();
    if (tag === "input" || tag === "select" || tag === "textarea") continue;
    if (element.getClientRects().length === 0) continue;
    if (getComputedStyle(element).visibility === "hidden") continue;
    const width = element.getBoundingClientRect().width;
    const saved = element.getAttribute("style");
    element.style.setProperty("width", "min-content", "important");
    element.style.setProperty("min-width", "0", "important");
    element.style.setProperty("max-width", "none", "important");
    element.style.setProperty("flex", "none", "important");
    const minContent = element.getBoundingClientRect().width;
    if (saved === null) element.removeAttribute("style");
    else element.setAttribute("style", saved);
    const testId = element.getAttribute("data-testid");
    const text = (element.getAttribute("aria-label") ?? element.textContent ?? "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 24);
    readings.push({
      label: [
        tag,
        testId === null ? "" : `[data-testid="${testId}"]`,
        text === "" ? "" : ` “${text}”`,
      ].join(""),
      width,
      minContent,
    });
  }
  return readings;
}

/** Every content-width element narrower than its own min-content by more than `tolerance` px, one line each. */
export function narrowerThanOwnContent(
  readings: readonly ContentWidthReading[],
  tolerance = 0.5,
): string[] {
  const px = (value: number) => Math.round(value * 10) / 10;
  return readings
    .filter((reading) => reading.minContent - reading.width > tolerance)
    .map(
      (reading) =>
        `${reading.label}: ${px(reading.width)} wide, its content asks for ${px(reading.minContent)} (-${px(reading.minContent - reading.width)})`,
    );
}

/** True when two boxes share more than a hairline of area (D-064: coarse targets never overlap). */
export function boxesIntersect(a: TargetBox, b: TargetBox, tolerance = 0.5): boolean {
  return (
    a.x + tolerance < b.x + b.width &&
    b.x + tolerance < a.x + a.width &&
    a.y + tolerance < b.y + b.height &&
    b.y + tolerance < a.y + a.height
  );
}

/**
 * Every pair of hit boxes that intersect, one line each. Only pairs with at
 * least one NON-exempt side: a pair of exempt targets is the owner issue's to
 * untangle when it grows them, and a grown target crossing an exempt one is
 * this layer's red. A pair with exactly one side named by a crossing hold of
 * the face is held; a pair of two held elements is not. Only pairs of one
 * layer are compared: an edge band's target and a flow target under it are
 * never a pair (`sameLayer`).
 */
export function overlappingTargets(targets: readonly MeasuredTarget[]): string[] {
  const lines: string[] = [];
  for (let i = 0; i < targets.length; i += 1) {
    for (let j = i + 1; j < targets.length; j += 1) {
      const a = targets[i] as MeasuredTarget;
      const b = targets[j] as MeasuredTarget;
      if (a.exemption !== null && b.exemption !== null) continue;
      if (!sameLayer(a, b)) continue;
      const aHeld = a.crossingHold !== undefined && a.crossingHold !== null;
      const bHeld = b.crossingHold !== undefined && b.crossingHold !== null;
      if (aHeld !== bHeld) continue;
      if (boxesIntersect(a.hit, b.hit)) {
        lines.push(`${a.label} (${describeBox(a.hit)}) × ${b.label} (${describeBox(b.hit)})`);
      }
    }
  }
  return lines;
}

/**
 * On a fine pointer the outer box IS the face's box (D-207): the RefChip
 * button fits its pill, the bare toggle's wordless label fits its input, the
 * Switch label fits its track. One line per target whose boxes differ by more
 * than a rounding hairline.
 */
export function fineBoxMismatches(targets: readonly MeasuredTarget[]): string[] {
  const differs = (a: number, b: number) => Math.abs(a - b) > 0.5;
  return targets
    .filter(
      (target) =>
        target.face !== null &&
        (differs(target.hit.width, target.face.width) ||
          differs(target.hit.height, target.face.height)),
    )
    .map(
      (target) =>
        `${target.label}: target ${describeBox(target.hit)} vs face ${describeBox(target.face as TargetBox)}`,
    );
}

/**
 * The exemption rows declared on `face` that matched nothing there — stale
 * rows the fixing PR forgot to delete, one line each.
 */
export function staleExemptionsOnFace(
  face: string,
  targets: readonly MeasuredTarget[],
  exemptions: readonly CoarseTargetExemption[],
): string[] {
  const matched = new Set(targets.map((target) => target.exemption));
  return exemptions
    .map((row, index) => ({ row, index }))
    .filter(({ row, index }) => row.face === face && !matched.has(index))
    .map(({ row }) => `${row.issue} ${row.selector}: ${face}: no matching element (stale)`);
}

/** The crossing holds declared on `face`, in table order — the list whose selectors the collector is handed. */
export function crossingHoldsOnFace(
  face: string,
  holds: readonly CoarseCrossingHold[],
): CoarseCrossingHold[] {
  return holds.filter((row) => row.face === face);
}

/**
 * The crossing holds of one face that matched no target there — stale rows,
 * one line each. `faceHolds` is `crossingHoldsOnFace`'s list, the one the
 * targets' `crossingHold` indexes into.
 */
export function staleCrossingHolds(
  targets: readonly MeasuredTarget[],
  faceHolds: readonly CoarseCrossingHold[],
): string[] {
  const matched = new Set(targets.map((target) => target.crossingHold));
  return faceHolds
    .filter((_, index) => !matched.has(index))
    .map((row) => `${row.issue} ${row.selector}: ${row.face}: no matching element (stale)`);
}

const ISSUE_ID = /^#[1-9]\d*$/;

/** The hold table's shape, judged offline: a selector, a GitHub issue, a known face, a reason, no row twice. */
export function crossingHoldTableProblems(
  holds: readonly CoarseCrossingHold[],
  faces: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [index, row] of holds.entries()) {
    const at = `row ${index + 1}`;
    if (row.selector.trim() === "") problems.push(`${at}: empty selector`);
    if (!ISSUE_ID.test(row.issue)) problems.push(`${at}: issue must be #<n>, got ${row.issue}`);
    if (!faces.has(row.face)) problems.push(`${at}: unknown face ${row.face}`);
    if (row.reason.trim() === "") problems.push(`${at}: empty reason`);
    const key = `${row.face} ${row.selector}`;
    if (seen.has(key)) problems.push(`${at}: duplicate row ${key}`);
    seen.add(key);
  }
  return problems;
}

/**
 * The table's shape, judged offline: every row names a selector, a GitHub issue,
 * a face and a reason, and no row re-exempts a kind this layer repaired.
 */
export function exemptionTableProblems(
  exemptions: readonly CoarseTargetExemption[],
  faces: ReadonlySet<string>,
): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const [index, row] of exemptions.entries()) {
    const at = `row ${index + 1}`;
    if (row.selector.trim() === "") problems.push(`${at}: empty selector`);
    if (!ISSUE_ID.test(row.issue)) problems.push(`${at}: issue must be #<n>, got ${row.issue}`);
    if (!faces.has(row.face)) problems.push(`${at}: unknown face ${row.face}`);
    if (row.reason.trim() === "") problems.push(`${at}: empty reason`);
    if (seen.has(row.selector)) problems.push(`${at}: duplicate selector ${row.selector}`);
    seen.add(row.selector);
    for (const repaired of REPAIRED_TARGET_SELECTORS) {
      if (row.selector === repaired) problems.push(`${at}: re-exempts a repaired kind ${repaired}`);
    }
  }
  return problems;
}

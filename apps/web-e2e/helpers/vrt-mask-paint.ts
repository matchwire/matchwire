/**
 * Keeps a mask on its own element's paint.
 *
 * Playwright paints a mask as a rectangle over the element's box, above
 * everything in the picture: it reads neither the stacking order nor a
 * clipping frame. So a mask on a row of the page under an open panel lands on
 * the panel, and a mask on a row a scroll frame has cut lands on whatever is
 * below the frame — both take pixels out of the comparison that belong to
 * something else.
 *
 * The rule: a mask is painted only where its own element is what the picture
 * shows. An element that an opaque surface covers, or a frame clips, anywhere
 * inside the picture is taken out of the mask list and made
 * `visibility: hidden` for this one capture instead — its box keeps its place,
 * nothing of it is painted, and the surface over it is compared whole. An
 * element that is partly covered is hidden whole: all of it was a rectangle
 * before, so nothing leaves the comparison that was in it.
 *
 * The reading is taken on the page about to be captured, never from the entry's
 * mask list: which element sits under which surface depends on the viewport,
 * and one entry is shot at several.
 *
 * What the reading does not see, and errs toward hiding or toward the old
 * behaviour: an element is read over its own boxes (`getClientRects`), so the
 * part of a wrapped inline element's bounding box that lies between its lines
 * is not read; a table row in a table with separated borders is read as
 * clipped at the gaps between its cells (the app's tables collapse theirs);
 * any background image counts as opaque, a translucent gradient included; and
 * another element's text, strokes or border over the element are looked through;
 * and an element the reading scroll moves — a fixed or sticky one, or one
 * inside it — is read outside the viewport from its frames alone, so a surface
 * over that part of it is not seen and its mask stays, as it does where
 * `contain: paint` rather than `overflow` clips it; and every ancestor up to
 * the fixed one that hides its overflow counts as a frame there, so an
 * absolutely positioned element is hidden by one it in fact passes.
 */
import type { ElementHandle, Locator, Page } from "@playwright/test";

/** What the capture will show, in the terms the reader needs. */
export type Picture =
  /** The whole document, from its origin, whatever the scroll position. */
  | { readonly kind: "document" }
  /** The viewport as it is scrolled now. */
  | { readonly kind: "viewport" };

/** One element taken out of the mask list and hidden for this capture. */
export interface HiddenMask {
  /** The element's `data-testid`, or the nearest one above it with its tag. */
  readonly element: string;
  /** `under <surface>` or `clipped by its frame`. */
  readonly reason: string;
}

export interface SettledMasks {
  /** The masks to hand to the capture: only elements that show their own paint. */
  readonly mask: Locator[];
  readonly hidden: readonly HiddenMask[];
  /** Undo everything this left on the page. Call it whether or not the capture succeeded. */
  restore(): Promise<void>;
}

/**
 * The marker the page carries between the reading and `restore`, on the
 * elements taken OUT of the mask list. An element the page mounts afresh in
 * between carries none, and falls back to being masked.
 */
const MARK = "data-vrt-mask";

/**
 * Runs in the page. Self-contained: everything it uses is declared inside.
 *
 * A point of the picture is read with `elementsFromPoint`, top surface first:
 * reaching the masked element (or something inside it) before any opaque
 * surface means the element is what the picture shows there. A translucent
 * scrim and an element with no background are looked through.
 *
 * A point outside the viewport is read after scrolling to it. A full-page
 * capture does not scroll, so whatever moved with the viewport — a fixed
 * panel, a stuck header — is not at that place in the picture and is left out
 * of the reading there. When the masked element itself is what moved, the
 * surfaces at that place say nothing about it, and the point is read from the
 * element's frames as they were measured before the scroll.
 */
function readMaskPaint({
  elements,
  picture,
  mark,
}: {
  elements: Element[];
  picture: Picture;
  mark: string;
}): { readonly hidden: HiddenMask[] } {
  const INSET = 2;
  const STEP = 3;
  /** A point on the picture's far edge is outside it. */
  const EDGE = 0.01;
  const root = document.documentElement;
  const home = { x: window.scrollX, y: window.scrollY };
  const view = { width: root.clientWidth, height: root.clientHeight };

  for (const stale of document.querySelectorAll(`[${mark}]`)) stale.removeAttribute(mark);
  for (const stale of document.querySelectorAll(`style[${mark}-style]`)) stale.remove();

  // Document coordinates throughout: a box read now plus the scroll now.
  const bounds = (() => {
    if (picture.kind === "viewport") {
      return {
        left: home.x,
        top: home.y,
        right: home.x + view.width,
        bottom: home.y + view.height,
      };
    }
    // The size Playwright gives a full-page capture.
    const body = document.body;
    return {
      left: 0,
      top: 0,
      right: Math.max(
        body.scrollWidth,
        root.scrollWidth,
        body.offsetWidth,
        root.offsetWidth,
        body.clientWidth,
        root.clientWidth,
      ),
      bottom: Math.max(
        body.scrollHeight,
        root.scrollHeight,
        body.offsetHeight,
        root.offsetHeight,
        body.clientHeight,
        root.clientHeight,
      ),
    };
  })();

  const styles = new Map<Element, CSSStyleDeclaration>();
  const styleOf = (element: Element): CSSStyleDeclaration => {
    let style = styles.get(element);
    if (style === undefined) {
      style = getComputedStyle(element);
      styles.set(element, style);
    }
    return style;
  };

  const alphaOf = (color: string): number => {
    if (color === "transparent") return 0;
    const slash = /\/\s*([\d.]+)(%?)\s*\)$/.exec(color);
    if (slash !== null) return Number(slash[1]) / (slash[2] === "%" ? 100 : 1);
    const legacy = /^rgba\(([^)]+)\)$/.exec(color);
    if (legacy !== null) {
      const parts = (legacy[1] ?? "").split(",");
      if (parts.length === 4) return Number(parts[3]);
    }
    return 1;
  };

  const REPLACED = new Set(["IMG", "VIDEO", "CANVAS", "IFRAME", "OBJECT", "EMBED"]);
  const opaque = new Map<Element, boolean>();
  const isOpaque = (element: Element): boolean => {
    const known = opaque.get(element);
    if (known !== undefined) return known;
    const style = styleOf(element);
    let answer =
      REPLACED.has(element.tagName) ||
      style.backgroundImage !== "none" ||
      alphaOf(style.backgroundColor) >= 1;
    for (let at: Element | null = element; answer && at !== null; at = at.parentElement) {
      if (Number(styleOf(at).opacity) < 1) answer = false;
    }
    opaque.set(element, answer);
    return answer;
  };

  const labelOf = (element: Element): string => {
    const own = element.getAttribute("data-testid");
    if (own !== null) return own;
    const tag = element.tagName.toLowerCase();
    const near = element.closest("[data-testid]");
    return near === null ? tag : `${tag} in ${near.getAttribute("data-testid")}`;
  };

  const radiusOf = (value: string, width: number, height: number): number => {
    const first = Number.parseFloat(value);
    if (!Number.isFinite(first)) return 0;
    const px = value.trim().split(/\s+/)[0]?.endsWith("%")
      ? (first / 100) * Math.max(width, height)
      : first;
    return Math.min(px, Math.min(width, height) / 2);
  };
  const CORNERS = [
    ["borderTopLeftRadius", "left", "top"],
    ["borderTopRightRadius", "right", "top"],
    ["borderBottomLeftRadius", "left", "bottom"],
    ["borderBottomRightRadius", "right", "bottom"],
  ] as const;

  interface Point {
    readonly index: number;
    readonly x: number;
    readonly y: number;
    /** Outside a frame that clips the element, measured where the capture is taken. */
    readonly cut: boolean;
  }
  /** The points to read for one element, in document coordinates, inside the picture. */
  const pointsOf = (element: Element, index: number): Point[] => {
    const frames: Element[] = [];
    for (let at = element.parentElement; at !== null; at = at.parentElement) {
      const style = styleOf(at);
      if (style.overflowX !== "visible" || style.overflowY !== "visible") frames.push(at);
    }
    // The frames that cut the element's paint: up to the nearest fixed element,
    // which nothing above it clips. `html` and `body` are not among them — their
    // overflow is the viewport's (a modal sets it on `body`), and a full-page
    // capture is not cut by it. An inline or `display: contents` ancestor has no
    // box to cut with.
    const cuts: { left: number; top: number; right: number; bottom: number }[] = [];
    for (
      let at = styleOf(element).position === "fixed" ? null : element.parentElement;
      at !== null && at !== document.body && at !== root;
      at = at.parentElement
    ) {
      const style = styleOf(at);
      if (frames.includes(at) && style.display !== "inline" && style.display !== "contents") {
        const box = at.getBoundingClientRect();
        const left = box.left + at.clientLeft;
        const top = box.top + at.clientTop;
        cuts.push({ left, top, right: left + at.clientWidth, bottom: top + at.clientHeight });
      }
      if (style.position === "fixed") break;
    }
    const isCut = (x: number, y: number): boolean =>
      cuts.some((box) => x < box.left || x >= box.right || y < box.top || y >= box.bottom);
    const points: Point[] = [];
    for (const rect of element.getClientRects()) {
      if (rect.width <= 0 || rect.height <= 0) continue;
      // A rounded corner — the element's own, or a frame's that sits on the
      // same corner — shows what is behind it, which is not a surface over it.
      const radii = CORNERS.map(([property, side, edge]) => {
        let radius = radiusOf(styleOf(element)[property], rect.width, rect.height);
        for (const frame of frames) {
          const box = frame.getBoundingClientRect();
          const reach = radiusOf(styleOf(frame)[property], box.width, box.height);
          if (
            Math.abs(box[side] - rect[side]) < reach &&
            Math.abs(box[edge] - rect[edge]) < reach
          ) {
            radius = Math.max(radius, reach);
          }
        }
        return { radius, side, edge };
      });
      // Only the part inside the picture is read. Where that part is thinner
      // than the edge band — a row whose first pixel line is the picture's
      // last — its middle is read, so it is never left both unmasked and shown.
      const axis = (from: number, to: number, low: number, high: number): number[] => {
        const start = Math.max(from + INSET, low);
        const end = Math.min(to - INSET, high - EDGE);
        if (end < start) return [(Math.max(from, low) + Math.min(to, high - EDGE)) / 2];
        const stops: number[] = [];
        for (let at = start; at < end; at += STEP) stops.push(at);
        stops.push(end);
        return stops;
      };
      const shown = {
        left: bounds.left - home.x,
        top: bounds.top - home.y,
        right: bounds.right - home.x,
        bottom: bounds.bottom - home.y,
      };
      if (
        Math.min(rect.right, shown.right) <= Math.max(rect.left, shown.left) ||
        Math.min(rect.bottom, shown.bottom) <= Math.max(rect.top, shown.top)
      ) {
        continue;
      }
      const before = points.length;
      const ys = axis(rect.top, rect.bottom, shown.top, shown.bottom);
      const xs = axis(rect.left, rect.right, shown.left, shown.right);
      for (const y of ys) {
        for (const x of xs) {
          const inCorner = radii.some(
            ({ radius, side, edge }) =>
              Math.abs(x - rect[side]) < radius + INSET &&
              Math.abs(y - rect[edge]) < radius + INSET,
          );
          if (!inCorner) points.push({ index, x: x + home.x, y: y + home.y, cut: isCut(x, y) });
        }
      }
      if (points.length === before) {
        const x = xs[Math.floor(xs.length / 2)] ?? rect.left;
        const y = ys[Math.floor(ys.length / 2)] ?? rect.top;
        points.push({ index, x: x + home.x, y: y + home.y, cut: isCut(x, y) });
      }
    }
    return points;
  };

  // What moved with the viewport is found by measuring it: its place in the
  // document at the capture's scroll position against its place now.
  let anchored: Map<Element, { left: number; top: number }> | null = null;
  let displaced = new Map<Element, boolean>();
  const placeOf = (element: Element) => {
    const box = element.getBoundingClientRect();
    return { left: box.left + window.scrollX, top: box.top + window.scrollY };
  };
  const isDisplaced = (element: Element): boolean => {
    const known = displaced.get(element);
    if (known !== undefined) return known;
    let answer = false;
    for (let at: Element | null = element; at !== null && !answer; at = at.parentElement) {
      const was = anchored?.get(at);
      if (was === undefined) continue;
      const now = placeOf(at);
      answer = Math.abs(now.left - was.left) > 0.5 || Math.abs(now.top - was.top) > 0.5;
    }
    displaced.set(element, answer);
    return answer;
  };

  /** `null`: the element shows its own paint here. Otherwise why it does not. */
  const readAt = (element: Element, point: Point, scrolled: boolean): string | null => {
    // Hit-testing answers nothing for a fractional point in the viewport's
    // last row or column of pixels: read that pixel from inside it.
    const stack = document.elementsFromPoint(
      Math.min(point.x - window.scrollX, view.width - 1),
      Math.min(point.y - window.scrollY, view.height - 1),
    );
    for (const surface of stack) {
      if (scrolled && isDisplaced(surface)) continue;
      if (element.contains(surface)) return null;
      // Reaching what the element sits in means the element is not painted here.
      if (surface.contains(element)) break;
      if (isOpaque(surface)) return `under ${labelOf(surface)}`;
    }
    return "clipped by its frame";
  };

  const verdicts = new Map<number, string>();
  const inPicture = new Set<number>();
  // A surface that takes no pointer events still paints, and a modal takes them
  // away from the whole page under it: hit-testing has to see all of it.
  const probe = document.createElement("style");
  probe.setAttribute(`${mark}-style`, "probe");
  probe.textContent = "*, *::before, *::after { pointer-events: auto !important; }";
  document.head.append(probe);
  try {
    const later: Point[] = [];
    elements.forEach((element, index) => {
      if (!element.isConnected) return;
      const visibility = styleOf(element).visibility;
      if (visibility === "hidden" || visibility === "collapse") return;
      for (const point of pointsOf(element, index)) {
        inPicture.add(index);
        if (verdicts.has(index)) break;
        const x = point.x - home.x;
        const y = point.y - home.y;
        if (x < 0 || x >= view.width || y < 0 || y >= view.height) {
          later.push(point);
          continue;
        }
        const reason = readAt(element, point, false);
        if (reason !== null) verdicts.set(index, reason);
      }
    });

    const pending = later.filter((point) => !verdicts.has(point.index));
    if (pending.length > 0) {
      anchored = new Map();
      for (const element of document.querySelectorAll("*")) {
        const position = styleOf(element).position;
        if (position === "fixed" || position === "sticky") anchored.set(element, placeOf(element));
      }
      pending.sort((a, b) => a.y - b.y || a.x - b.x);
      for (const point of pending) {
        if (verdicts.has(point.index)) continue;
        const element = elements[point.index];
        if (element === undefined) continue;
        let x = point.x - window.scrollX;
        let y = point.y - window.scrollY;
        if (x < 0 || x >= view.width || y < 0 || y >= view.height) {
          window.scrollTo({
            left: point.x - view.width / 2,
            top: point.y - view.height / 2,
            behavior: "instant",
          });
          displaced = new Map();
          x = point.x - window.scrollX;
          y = point.y - window.scrollY;
          if (x < 0 || x >= view.width || y < 0 || y >= view.height) {
            throw new Error(
              `mask paint: cannot scroll to (${point.x}, ${point.y}) to read ${labelOf(element)}`,
            );
          }
        }
        // The element itself moved with the scroll: what is over it here is not
        // what the picture has over it. Only its frames, measured where the
        // capture is taken, say whether it is painted at this point.
        if (isDisplaced(element)) {
          if (point.cut) verdicts.set(point.index, "clipped by its frame");
          continue;
        }
        const reason = readAt(element, point, true);
        if (reason !== null) verdicts.set(point.index, reason);
      }
    }
  } finally {
    probe.remove();
    window.scrollTo({ left: home.x, top: home.y, behavior: "instant" });
  }

  // A mask inside a hidden element would paint a rectangle over nothing.
  const hiddenElements = new Set<Element>();
  for (const index of verdicts.keys()) {
    const element = elements[index];
    if (element !== undefined) hiddenElements.add(element);
  }
  const hidden: HiddenMask[] = [];
  elements.forEach((element, index) => {
    if (element.hasAttribute(mark)) return;
    const reason = verdicts.get(index);
    if (reason !== undefined) {
      element.setAttribute(mark, "hide");
      hidden.push({ element: labelOf(element), reason });
      return;
    }
    let unmasked = !inPicture.has(index);
    for (let at = element.parentElement; at !== null && !unmasked; at = at.parentElement) {
      unmasked = hiddenElements.has(at);
    }
    if (unmasked) element.setAttribute(mark, "skip");
  });
  if (hidden.length > 0) {
    const hide = document.createElement("style");
    hide.setAttribute(`${mark}-style`, "hide");
    hide.textContent = `[${mark}="hide"], [${mark}="hide"] * { visibility: hidden !important; }`;
    document.head.append(hide);
  }
  return { hidden };
}

/**
 * Read where each masked element is painted in `picture`, hide the ones that do
 * not show their own paint there, and return the masks that are left.
 *
 * An element with no part inside the picture is neither hidden nor masked: a
 * rectangle over it would not be in the capture.
 */
export async function settleMaskPaint(
  page: Page,
  masks: readonly Locator[],
  picture: Picture,
): Promise<SettledMasks> {
  if (masks.length === 0) return { mask: [], hidden: [], restore: async () => {} };
  const elements: ElementHandle<Element>[] = [];
  for (const locator of masks) {
    for (const handle of await locator.elementHandles()) {
      elements.push(handle as ElementHandle<Element>);
    }
  }
  const restore = async (): Promise<void> => {
    await page.evaluate((mark) => {
      for (const element of document.querySelectorAll(`[${mark}]`)) element.removeAttribute(mark);
      for (const style of document.querySelectorAll(`style[${mark}-style]`)) style.remove();
    }, MARK);
  };
  try {
    const { hidden } = await page.evaluate(readMaskPaint, { elements, picture, mark: MARK });
    const unmarked = page.locator(`:not([${MARK}])`);
    return { mask: masks.map((locator) => locator.and(unmarked)), hidden, restore };
  } catch (error) {
    await restore().catch(() => {});
    throw error;
  } finally {
    await Promise.all(elements.map((handle) => handle.dispose().catch(() => {})));
  }
}

/** The marker on the masked elements whose text the capture does not paint. */
const INK = "data-vrt-ink";

/**
 * Stop the masked elements from painting text, and return the way back.
 *
 * A mask covers the element's box, and a letter may paint outside it: the
 * first letter of "January" hangs a pixel to the left of the date it opens. So
 * a masked date moved the picture when its month changed. The box stays, so
 * nothing outside it moves.
 */
export async function clearMaskedInk(
  page: Page,
  masks: readonly Locator[],
): Promise<() => Promise<void>> {
  if (masks.length === 0) return async () => {};
  const restore = async (): Promise<void> => {
    await page.evaluate((ink) => {
      for (const element of document.querySelectorAll(`[${ink}]`)) element.removeAttribute(ink);
      for (const style of document.querySelectorAll(`style[${ink}-style]`)) style.remove();
    }, INK);
  };
  try {
    for (const locator of masks) {
      await locator.evaluateAll((elements, ink) => {
        for (const element of elements) element.setAttribute(ink, "");
      }, INK);
    }
    await page.evaluate((ink) => {
      const style = document.createElement("style");
      style.setAttribute(`${ink}-style`, "");
      style.textContent = `[${ink}], [${ink}] * { -webkit-text-fill-color: transparent !important; text-shadow: none !important; }`;
      document.head.append(style);
    }, INK);
    return restore;
  } catch (error) {
    await restore().catch(() => {});
    throw error;
  }
}

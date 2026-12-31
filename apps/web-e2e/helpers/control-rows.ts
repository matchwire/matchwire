/**
 * The control-row read (design §8): a field and the button beside it in one
 * row, or two fields in one row, are the same height and start at the same
 * top edge. The axe lane reads it
 * on every stable face it has already opened, at its four projects — all of
 * them fine-pointer windows, where the height is the row's field's own
 * (41.5 at the body step, 38.95 at the meta step) and nothing grows it to 44.
 *
 * A "field" is a text input, a select or a combobox. A "button" is an
 * element wearing the shared Button face. Two of them are one row when their
 * nearest shared ancestor, within a few levels, is a row-direction flex or a
 * grid, each sits in a cell of it that is about a row tall, and their boxes
 * overlap vertically by at least half of the shorter one. The cell bound is
 * what keeps a page layout out: a two-column grid is a shared grid ancestor
 * of a field in one column and a card's button in the other, and where the
 * two land beside each other depends on the page's height, not on any row.
 */

import type { VrtStableScanTargetId } from "./vrt-inventory.ts";

export const CONTROL_ROW_TOLERANCE_PX = 0.5;

export type ControlRowControl = {
  readonly testId: string;
  readonly name: string;
  readonly height: number;
  readonly top: number;
};

export type ControlRowPair = {
  readonly field: ControlRowControl;
  /** The button beside the field, or the row's other field. */
  readonly other: ControlRowControl;
};

/**
 * Rows the read leaves as they are, named by the field's test id prefix —
 * at every viewport, or at the one named: rows that are not a field with its
 * own button.
 */
export const CONTROL_ROW_EXEMPTIONS: readonly {
  fieldTestIdPrefix: string;
  viewport?: "mobile";
  reason: string;
}[] = [
  {
    fieldTestIdPrefix: "org-member-role-select-",
    reason:
      "a members table row: the role select and the row menu sit in separate cells of one grid, each the control of its own column",
  },
];

/**
 * Rows a named face must yield at the desktop viewport, so a selector that
 * stops matching reddens instead of reading nothing: one body-size row and
 * one compact row. Desktop only — at the mobile width a wrapping row may put
 * its button under the field, and then it is no row to read.
 */
export const CONTROL_ROW_ANCHORS: Readonly<
  Partial<Record<VrtStableScanTargetId, { fieldTestId: string; otherTestId: string }>>
> = {
  "search-browse": { fieldTestId: "search-query", otherTestId: "search-submit" },
  "candidate-privacy": { fieldTestId: "refusals-picker-input", otherTestId: "refusals-add" },
};

/** Runs in the page: every field-and-button or field-and-field row drawn. */
export function readControlRows(): ControlRowPair[] {
  const ROW_ANCESTOR_DEPTH = 6;
  // A row's cell holds one control, with at most a label over it and a
  // line under it: never three controls' height. A layout column does.
  const CELL_MAX_CONTROL_HEIGHTS = 3;
  const inRowSizedCell = (row: Element, control: Element): boolean => {
    let cell = control;
    while (cell.parentElement !== null && cell.parentElement !== row) cell = cell.parentElement;
    return (
      cell.getBoundingClientRect().height <=
      CELL_MAX_CONTROL_HEIGHTS * control.getBoundingClientRect().height
    );
  };
  const drawn = (element: Element): boolean => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return (
      rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none"
    );
  };
  const fields = [
    ...document.querySelectorAll(
      "input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=file]):not([type=range]), select, [role=combobox]",
    ),
  ].filter(drawn);
  const buttons = [...document.querySelectorAll("button, a")].filter((element) => {
    if (!drawn(element) || element.getAttribute("role") === "combobox") return false;
    return element.classList.contains("rounded-input") && element.classList.contains("border");
  });
  const ancestors = (element: Element): Element[] => {
    const chain: Element[] = [];
    for (
      let node = element.parentElement;
      node !== null && chain.length < ROW_ANCESTOR_DEPTH;
      node = node.parentElement
    ) {
      chain.push(node);
    }
    return chain;
  };
  const inOneRow = (a: Element, b: Element): boolean => {
    const chain = ancestors(a);
    const shared = ancestors(b).find((node) => chain.includes(node));
    if (shared === undefined) return false;
    if (!inRowSizedCell(shared, a) || !inRowSizedCell(shared, b)) return false;
    const style = getComputedStyle(shared);
    const flexRow =
      (style.display === "flex" || style.display === "inline-flex") &&
      style.flexDirection.startsWith("row");
    return flexRow || style.display === "grid" || style.display === "inline-grid";
  };
  const describe = (element: Element): ControlRowControl => ({
    testId: element.getAttribute("data-testid") ?? "",
    name: (
      element.getAttribute("aria-label") ??
      element.getAttribute("placeholder") ??
      element.textContent ??
      ""
    )
      .trim()
      .slice(0, 40),
    height: element.getBoundingClientRect().height,
    top: element.getBoundingClientRect().top,
  });
  const pairs: ControlRowPair[] = [];
  fields.forEach((field, index) => {
    const others = [...fields.slice(index + 1), ...buttons];
    for (const other of others) {
      if (field.contains(other) || other.contains(field)) continue;
      const a = field.getBoundingClientRect();
      const b = other.getBoundingClientRect();
      const sharedHeight = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (sharedHeight < 0.5 * Math.min(a.height, b.height)) continue;
      // Side by side, never one drawn over the other (a field's own clear button).
      if (Math.min(a.right, b.right) - Math.max(a.left, b.left) > 2) continue;
      if (!inOneRow(field, other)) continue;
      pairs.push({ field: describe(field), other: describe(other) });
    }
  });
  return pairs;
}

/** The rows whose two boxes differ in height or in top edge, the exempt rows left out. */
export function unevenControlRows(
  pairs: readonly ControlRowPair[],
  viewport: string,
): ControlRowPair[] {
  return pairs.filter(
    ({ field, other }) =>
      (Math.abs(field.height - other.height) > CONTROL_ROW_TOLERANCE_PX ||
        Math.abs(field.top - other.top) > CONTROL_ROW_TOLERANCE_PX) &&
      !CONTROL_ROW_EXEMPTIONS.some(
        (exempt) =>
          field.testId.startsWith(exempt.fieldTestIdPrefix) &&
          (exempt.viewport === undefined || exempt.viewport === viewport),
      ),
  );
}

/** Whether the face's named row is among the rows read (true where none is named). */
export function readsAnchorRow(
  scan: VrtStableScanTargetId,
  viewport: string,
  pairs: readonly ControlRowPair[],
): boolean {
  const anchor = viewport === "desktop" ? CONTROL_ROW_ANCHORS[scan] : undefined;
  if (anchor === undefined) return true;
  return pairs.some(
    ({ field, other }) =>
      field.testId === anchor.fieldTestId && other.testId === anchor.otherTestId,
  );
}

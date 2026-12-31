import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { inPageMoveLinkProps } from "../../lib/in-page-move";
import { cn, FOCUS_RING } from "./cn";

export type PaginationProps = {
  /** 1-based current page. */
  page: number;
  pageCount: number;
  /** Link mode — renders a router `Link` (an `<a href>`); omit and pass onPageChange for button mode. */
  hrefFor?: (page: number) => string;
  onPageChange?: (page: number) => void;
  /**
   * Link mode only: keep the viewport where it is instead of the router's
   * scroll to the top — for a pager over ONE section of a page, whose section
   * then places itself (the job's ended lens). A list that is the page's
   * subject omits it: the top IS the list's head. Button mode never reads it.
   */
  preventScrollReset?: boolean;
  /**
   * Link mode only: the page turn is an in-page move (`lib/in-page-move.ts`)
   * — the root scrim stays away and the list's own container (a
   * `TabsContent` or `InPageLens`) wears the wait. The marker alone rides
   * here; the scroll keeps the rule above, so a list that is the page's
   * subject still lands at its head. Button mode never reads it.
   */
  inPageMove?: boolean;
  className?: string;
};

const MAX_UNWINDOWED_PAGE_COUNT = 7;

/** Windowed page list: 1 … page±1 … last (all pages when ≤7). */
function pageItems(page: number, pageCount: number): (number | "gap")[] {
  const wanted =
    pageCount <= MAX_UNWINDOWED_PAGE_COUNT
      ? Array.from({ length: pageCount }, (_, index) => index + 1)
      : [...new Set([1, page - 1, page, page + 1, pageCount])]
          .filter((candidate) => candidate >= 1 && candidate <= pageCount)
          .sort((a, b) => a - b);
  const items: (number | "gap")[] = [];
  let previous = 0;
  for (const candidate of wanted) {
    if (candidate - previous > 1) items.push("gap");
    items.push(candidate);
    previous = candidate;
  }
  return items;
}

// An item never wraps its label or shrinks: when a row does not fit, the nav
// wraps whole items onto the next row instead (the canonical mocks' `.pager`).
// The item is its own 44×44 seat on a coarse pointer (D-278): links, buttons
// and the disabled boundary items share this one constant, so a row stays level.
const ITEM_CLASSES = cn(
  "coarse-hit-target inline-flex min-w-8 shrink-0 cursor-pointer items-center justify-center whitespace-nowrap rounded-full border border-transparent bg-transparent px-2 py-1 text-fg-muted text-meta no-underline hover:bg-ink-tint",
  FOCUS_RING,
);
const CURRENT_CLASSES = "bg-wire-tint text-wire-text";

/**
 * Hides when only one page exists, disables Previous and Next at boundaries,
 * and marks the current page with `aria-current`. Loader-driven lists use link
 * mode — a client-side `Link`, so a page turn never reloads the document;
 * local state uses button mode. At a width the row does not fit, whole items
 * fall to the next row; a label never breaks across lines.
 */
export function Pagination({
  page,
  pageCount,
  hrefFor,
  onPageChange,
  preventScrollReset,
  inPageMove,
  className,
}: PaginationProps) {
  const { t } = useTranslation("common");
  if (pageCount <= 1) return null;

  const item = (target: number, label: string, options?: { current?: boolean }) => {
    const current = options?.current === true;
    const disabled = target < 1 || target > pageCount;
    if (disabled) {
      return (
        <button
          type="button"
          disabled
          className={cn(ITEM_CLASSES, "cursor-not-allowed opacity-50")}
        >
          {label}
        </button>
      );
    }
    if (hrefFor !== undefined) {
      return (
        <Link
          to={hrefFor(target)}
          state={inPageMove === true ? inPageMoveLinkProps().state : undefined}
          preventScrollReset={preventScrollReset}
          aria-current={current ? "page" : undefined}
          className={cn(ITEM_CLASSES, current ? CURRENT_CLASSES : null)}
        >
          {label}
        </Link>
      );
    }
    return (
      <button
        type="button"
        aria-current={current ? "page" : undefined}
        onClick={() => onPageChange?.(target)}
        className={cn(ITEM_CLASSES, current ? CURRENT_CLASSES : null)}
      >
        {label}
      </button>
    );
  };

  const previousTarget = page <= 1 ? 0 : page - 1;
  const nextTarget = page >= pageCount ? 0 : page + 1;
  return (
    <nav
      aria-label={t("ui.pagination")}
      className={cn("flex flex-wrap items-center gap-1", className)}
    >
      {item(previousTarget, t("ui.previous"))}
      {pageItems(page, pageCount).map((entry, index) =>
        entry === "gap" ? (
          <span
            // biome-ignore lint/suspicious/noArrayIndexKey: gaps are positional separators with no identity — the index key is right.
            key={`gap-${index}`}
            aria-hidden="true"
            className="shrink-0 px-1 text-fg-faint text-meta"
          >
            …
          </span>
        ) : (
          <span key={entry} className="shrink-0">
            {item(entry, String(entry), { current: entry === page })}
          </span>
        ),
      )}
      {item(nextTarget, t("ui.next"))}
    </nav>
  );
}

export type PaginationRangeProps = {
  /** The list's total under the page's own predicates (an aggregate, never the shown length). */
  total: number;
  pageSize: number;
  /** 1-based current page. */
  page: number;
  shownCount: number;
  className?: string;
};

/**
 * The range line {from}–{to} of {total} that sits ABOVE a paged list,
 * with {@link Pagination} below it — the one pager shape of the person's
 * faces. Draws even when the list fits one page (the count is the line's
 * point) and nothing at all when the list is empty or the page shows no row
 * (the empty state speaks; a page emptied between the count and the read
 * never prints an inverted range).
 */
export function PaginationRange({
  total,
  pageSize,
  page,
  shownCount,
  className,
}: PaginationRangeProps) {
  const { t } = useTranslation("common");
  if (total <= 0 || shownCount <= 0) return null;
  const from = Math.min((page - 1) * pageSize + 1, total);
  return (
    <p className={cn("text-fg-faint text-sub", className)} data-testid="pagination-range">
      {t("pager.range", {
        total: String(total),
        from: String(from),
        to: String(from + shownCount - 1),
      })}
    </p>
  );
}

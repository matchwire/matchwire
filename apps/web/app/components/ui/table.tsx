import { type ComponentProps, type ReactNode, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./button";
import { cn } from "./cn";

/**
 * Table primitives: the receptacle for raw
 * `<table>` surfaces. Selection state stays with the caller
 * (`useRowSelection` is the offered helper); the selection column reuses
 * `Checkbox`; bulk actions appear ONLY while something is selected.
 */

export type TableProps = ComponentProps<"table"> & {
  /**
   * `false` drops the built-in `overflow-x-auto` wrapper: the table sits at
   * its natural height and the PAGE scrolls (the members-tab posture) —
   * required wherever a row hosts a Portal-free popup or the design bans an
   * internal scroll context. Default `true` keeps every existing surface's
   * horizontal-scroll receptacle.
   */
  overflowX?: boolean;
};

export function Table({ className, overflowX = true, ...props }: TableProps) {
  const table = (
    <table className={cn("w-full border-collapse text-body text-fg", className)} {...props} />
  );
  if (!overflowX) return table;
  return <div className="w-full overflow-x-auto">{table}</div>;
}

export function TableHead({ className, ...props }: ComponentProps<"thead">) {
  return <thead className={cn("border-border border-b", className)} {...props} />;
}

export function TableBody(props: ComponentProps<"tbody">) {
  return <tbody {...props} />;
}

export type TableRowProps = ComponentProps<"tr"> & {
  /** Selected rows use the wire-tint face. */
  selected?: boolean;
};

export function TableRow({ className, selected, ...props }: TableRowProps) {
  return (
    <tr
      data-selected={selected === true ? "true" : undefined}
      className={cn(
        "border-border-soft border-b",
        selected === true ? "bg-wire-tint" : null,
        className,
      )}
      {...props}
    />
  );
}

export function TableHeaderCell({ className, ...props }: ComponentProps<"th">) {
  return (
    <th
      className={cn("px-3 py-2 text-left font-medium text-fg-muted text-meta", className)}
      {...props}
    />
  );
}

export function TableCell({ className, ...props }: ComponentProps<"td">) {
  return <td className={cn("px-3 py-2 align-top", className)} {...props} />;
}

export type BulkActionBarProps = {
  /** Selected-row count — the bar renders ONLY when count > 0. */
  count: number;
  onClear?: () => void;
  className?: string;
  /** The bulk action controls (Buttons). */
  children?: ReactNode;
};

/** Bulk-action bar that renders only while at least one item is selected. */
export function BulkActionBar({ count, onClear, className, children }: BulkActionBarProps) {
  const { t } = useTranslation("common");
  if (count <= 0) return null;
  return (
    <div
      className={cn(
        "flex flex-wrap items-center gap-3 rounded-input border border-border bg-surface-2 px-4 py-2",
        className,
      )}
    >
      <span className="text-fg text-meta">{t("ui.selectionCount", { selectedCount: count })}</span>
      <div className="flex flex-wrap items-center gap-2">{children}</div>
      {onClear !== undefined ? (
        <Button size="sm" variant="ghost" onClick={onClear} className="ml-auto">
          {t("ui.clearSelection")}
        </Button>
      ) : null}
    </div>
  );
}

export type RowSelection<T extends string | number> = {
  selected: ReadonlySet<T>;
  count: number;
  allSelected: boolean;
  selectAllLabel: string;
  selectRowLabel: string;
  isSelected: (id: T) => boolean;
  toggle: (id: T) => void;
  toggleAll: () => void;
  clear: () => void;
};

/** Caller-side selection state for the selection column. */
export function useRowSelection<T extends string | number>(ids: readonly T[]): RowSelection<T> {
  const { t } = useTranslation("common");
  const [selected, setSelected] = useState<ReadonlySet<T>>(new Set());
  const allSelected = ids.length > 0 && ids.every((id) => selected.has(id));
  return {
    selected,
    count: selected.size,
    allSelected,
    selectAllLabel: t("ui.selectAll"),
    selectRowLabel: t("ui.selectRow"),
    isSelected: (id) => selected.has(id),
    toggle: (id) =>
      setSelected((previous) => {
        const next = new Set(previous);
        if (next.has(id)) next.delete(id);
        else next.add(id);
        return next;
      }),
    toggleAll: () => setSelected(allSelected ? new Set() : new Set(ids)),
    clear: () => setSelected(new Set()),
  };
}

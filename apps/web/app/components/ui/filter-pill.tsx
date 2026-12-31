import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ChipRemoveButton } from "./chip";
import { cn } from "./cn";

export type FilterPillProps = {
  /** Remove handler; its control renders only when present. */
  onRemove?: () => void;
  className?: string;
  children: ReactNode;
};

/** Applied search-condition pill with a wire-tint face and one-click removal. */
export function FilterPill({ onRemove, className, children }: FilterPillProps) {
  const { t } = useTranslation("common");
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full bg-wire-tint py-0.5 pl-2.5 text-meta text-wire-text",
        onRemove !== undefined ? "pr-1" : "pr-2.5",
        className,
      )}
    >
      {children}
      {onRemove !== undefined ? (
        <ChipRemoveButton
          aria-label={t("ui.removeFilter")}
          onClick={onRemove}
          className="text-wire-text hover:bg-wire-tint-strong"
        />
      ) : null}
    </span>
  );
}

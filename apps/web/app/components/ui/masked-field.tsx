import { useTranslation } from "react-i18next";
import { cn } from "./cn";

export type MaskedFieldProps = {
  /** Chooses the standard anonymous-name or private-value placeholder. */
  kind: "name" | "value";
  /**
   * Required one-sentence reason, including the disclosure condition when relevant.
   */
  reason: string;
  className?: string;
};

/**
 * Structurally pairs standard masked copy with a reason, preventing bare
 * asterisks or unexplained hidden data. Copy belongs to this UI primitive.
 */
export function MaskedField({ kind, reason, className }: MaskedFieldProps) {
  const { t } = useTranslation("common");
  return (
    <span className={cn("inline-flex flex-wrap items-baseline gap-x-2 gap-y-0.5", className)}>
      <span className="rounded-input bg-ink-tint px-1.5 text-fg-muted">
        {kind === "name" ? t("ui.maskedName") : t("ui.maskedValue")}
      </span>
      <span className="text-fg-faint text-sub">{reason}</span>
    </span>
  );
}

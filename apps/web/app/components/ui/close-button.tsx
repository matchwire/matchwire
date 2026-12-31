import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./button";
import { cn } from "./cn";
import { CloseIcon } from "./icons";

export type CloseButtonProps = Omit<
  ComponentProps<typeof Button>,
  "children" | "variant" | "size" | "intent" | "aria-label"
>;

/**
 * The one close control of every overlay that closes itself — `Dialog`,
 * `Sheet`, `Toast` (D-237). It reads × Close: the glyph never carries the
 * meaning alone (§12), and the visible word is the whole accessible name, so
 * no `aria-label` exists to drift from it (WCAG 2.5.3). The box is
 * `Button variant="ghost" size="sm"` — the same body as the row menu's
 * ⋯ Actions (D-234) — which wears `.coarse-hit-height` itself, so the control
 * is 44 high under a coarse pointer wherever it sits, and as wide as its
 * glyph and word (D-296). Colour and seat are the
 * consumer's (`className`): the modals pass `text-fg-muted` and an absolute
 * corner, the toast `text-current` in the flow.
 */
export function CloseButton({ className, ...props }: CloseButtonProps) {
  const { t } = useTranslation("common");
  return (
    <Button
      variant="ghost"
      size="sm"
      className={cn("shrink-0 whitespace-nowrap", className)}
      {...props}
    >
      <CloseIcon />
      {t("ui.close")}
    </Button>
  );
}

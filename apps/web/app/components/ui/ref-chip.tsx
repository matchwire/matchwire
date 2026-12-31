import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { cn, FOCUS_RING } from "./cn";
import { PersonChipAvatar } from "./person-chip";

/**
 * The clickable reference chip — the seat `PersonChip` left
 * open: a person or a job named on a decision card is a `<button>` that
 * opens that subject's full-information SlideOver (the candidate panel, the
 * stacked job reference). Same face for both: a bordered pill on the
 * surface, wire on hover, the shared focus ring, and a label that says what
 * it opens. The non-interactive `PersonChip` stays for data surfaces
 * (owner columns) where nothing opens.
 *
 * The button is the finger's target and the pill is a span inside it
 * (D-207): on a coarse pointer `.coarse-hit-target` grows the button to
 * 44×44 CSS px while the pill keeps its density centred inside; on a fine
 * pointer the button has no padding, border or min-size, so its box IS the
 * pill's box. Hover reaches the pill through the `group`, the focus ring
 * rounds the button (a pill on either pointer), and the accessible name,
 * `data-testid` and every other prop stay on the button.
 */
const REF_CHIP_TARGET_CLASSES = cn(
  "coarse-hit-target group inline-flex max-w-full cursor-pointer items-center rounded-full border-0 bg-transparent p-0 text-left font-sans",
  FOCUS_RING,
);

const REF_CHIP_FACE_CLASSES =
  "inline-flex min-w-0 max-w-full items-center gap-1.5 whitespace-nowrap rounded-full border border-border bg-surface py-0.5 pr-2.5 pl-1 text-fg text-meta transition group-hover:border-wire group-hover:bg-wire-tint motion-reduce:transition-none";

type RefChipButtonProps = Omit<ComponentProps<"button">, "type" | "aria-label" | "children">;

export function PersonRefChip({
  name,
  avatarUrl,
  className,
  ...props
}: RefChipButtonProps & {
  /** The person's full display name (bare — no honorific on the chip). */
  name: string;
  /** Presigned display-raster URL; null = the initials chip. */
  avatarUrl: string | null;
}) {
  const { t } = useTranslation("common");
  return (
    <button
      type="button"
      aria-label={t("refChip.person", { name })}
      data-testid="person-ref-chip"
      className={cn(REF_CHIP_TARGET_CLASSES, className)}
      {...props}
    >
      <span className={REF_CHIP_FACE_CLASSES}>
        <PersonChipAvatar name={name} avatarUrl={avatarUrl} />
        <span className="truncate font-semibold">{name}</span>
      </span>
    </button>
  );
}

export function JobRefChip({
  title,
  className,
  ...props
}: RefChipButtonProps & {
  /** The posting's title as shown on the card. */
  title: string;
}) {
  const { t } = useTranslation("common");
  return (
    <button
      type="button"
      aria-label={t("refChip.job", { title })}
      data-testid="job-ref-chip"
      className={cn(REF_CHIP_TARGET_CLASSES, className)}
      {...props}
    >
      <span className={cn(REF_CHIP_FACE_CLASSES, "pl-2.5")}>
        <span className="truncate">{title}</span>
      </span>
    </button>
  );
}

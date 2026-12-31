import type { ComponentProps, RefObject } from "react";
import { useTranslation } from "react-i18next";
import { watchChipRemovePressed } from "./chip-remove-focus";
import { cn, FOCUS_RING } from "./cn";
import { CloseIcon } from "./icons";

type ChipTier = 1 | 2 | "quiet" | "confirmed";

/**
 * A chip either has no remove control, or has one with an accessible name:
 * the pair is one discriminated union so a wordless × (axe `button-name`)
 * cannot be typed.
 */
export type ChipRemoveProps =
  | {
      onRemove?: undefined;
      removeLabel?: undefined;
      removeTestId?: undefined;
      addField?: undefined;
    }
  | {
      /** Remove handler; the × renders only when present. */
      onRemove: () => void;
      /** The ×'s accessible name — "Remove <label>", which contains its visible word Remove — required with `onRemove`. */
      removeLabel: string;
      removeTestId?: string;
      /**
       * The field that adds to this chip's list: where the focus the × held
       * goes when the last chip leaves (`chip-remove-focus.ts`). The consumer
       * names it — required with `onRemove`, never guessed from the page.
       */
      addField: RefObject<HTMLElement | null>;
    };

export type ChipProps = ComponentProps<"span"> & {
  /**
   * Saturation hierarchy: Tier 1 is a light-wire opportunity attribute; Tier
   * 2 is a neutral general attribute. Quiet is an unemphasised fact or a
   * pending value — no fill, soft border, muted text: the posting's facts on a
   * reading card, a verdict not yet given, an item excluded from automatic
   * handling. It reads as information, never as a state or an opportunity
   * attribute (D-135). Confirmed is the quiet shape (1px border, no fill) in the success colour:
   * a settled / reflected confirmation (§4 success). It never carries a fill
   * (persistent chips take no background); the word carries the meaning and
   * the colour only reinforces it (§12).
   */
  tier: ChipTier;
  /**
   * Allow unusually long localized copy to wrap inside the available width. A
   * chip with `onRemove` folds without it (D-355).
   */
  wrap?: boolean;
} & ChipRemoveProps;

const TIER_CLASSES: Record<ChipTier, string> = {
  1: "bg-wire-tint text-wire-text",
  2: "bg-ink-tint text-fg",
  quiet: "border border-border-soft bg-transparent text-fg-muted",
  confirmed: "border border-success-text bg-transparent text-success-text",
};

export type ChipRemoveButtonProps = Omit<ComponentProps<"button">, "children" | "type"> & {
  /**
   * Required: the visible word is the bare verb Remove, so the name must say
   * WHICH chip — Remove {name} — and contain that word (WCAG 2.5.3, §12).
   */
  "aria-label": string;
};

/**
 * The one × of every chip (D-209), reading × Remove (D-234): the glyph never
 * carries the meaning alone (§12), so the word rides beside it in every
 * consumer — brief chips, the candidate's conditions, the occupation chips,
 * `FilterPill`. Face and hit box are the same box, so the button wears
 * `.coarse-hit-target` itself: 16 high under a fine pointer (`h-4`, the word
 * sets the width), at least 44×44 under a coarse one, where the chip around
 * it grows with it and the row's gap keeps neighbouring ×s apart. The word is
 * the part's own short fixed word, so the part keeps it whole: in a row it
 * neither shrinks under its word nor folds it — a coarse pointer's 44px
 * floor would otherwise replace a flex item's own, and a Japanese word folds
 * between any two characters (D-351). Colour is the consumer's (`FilterPill`
 * tints it); the shape, the glyph, the word and the focus ring are not.
 */
export function ChipRemoveButton({ className, ...props }: ChipRemoveButtonProps) {
  const { t } = useTranslation("common");
  return (
    <button
      type="button"
      className={cn(
        "coarse-hit-target inline-flex h-4 shrink-0 cursor-pointer items-center justify-center gap-0.5 whitespace-nowrap rounded-full border-0 bg-transparent px-1 py-0 text-fg text-sub hover:bg-border-soft",
        FOCUS_RING,
        className,
      )}
      {...props}
    >
      <CloseIcon className="size-3" />
      {t("ui.remove")}
    </button>
  );
}

/**
 * Attribute chip — the fill saturation ceiling is Tier1 (§5). Native span
 * props pass through (the Card precedent) so routes can attach `data-testid`
 * without a wrapper element. With `onRemove` the chip ends in its ×
 * (`ChipRemoveButton`) and pulls its right padding in to `pr-1`; without it
 * the class string is exactly the one the markup pins read. A removable chip
 * carries a value a person chose or typed and is the only place that value is
 * read, so the part folds it itself (D-355): the chip stops at its row's width
 * and the name breaks inside it, anywhere when a word is longer than a line.
 * The × holds itself on one line (D-351), so it inherits none of that. The ×
 * leaves with its chip, so the focus it held is passed on at the press: to
 * the chip beside it, whose row the consumer marks as a seat
 * (`CHIP_SEAT_PROPS`), or to `addField` when none is left.
 */
export function Chip({
  tier,
  wrap = false,
  className,
  children,
  onRemove,
  removeLabel,
  removeTestId,
  addField,
  ...props
}: ChipProps) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-chip rounded-full px-2.5 py-px text-meta",
        wrap || onRemove !== undefined ? "max-w-full whitespace-normal" : "whitespace-nowrap",
        TIER_CLASSES[tier],
        onRemove === undefined ? undefined : "wrap-anywhere pr-1",
        className,
      )}
      {...props}
    >
      {children}
      {onRemove === undefined ? null : (
        <ChipRemoveButton
          aria-label={removeLabel}
          onClick={(event) => {
            watchChipRemovePressed(event, addField);
            onRemove();
          }}
          data-testid={removeTestId}
        />
      )}
    </span>
  );
}

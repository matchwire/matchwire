import { skillProficiencyTierLabel } from "@matchwire/schema";
import type { ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Chip } from "./ui/chip";
import { cn } from "./ui/cn";

/** A reading chip: the span's own props pass through, the Chip's remove pair never applies. */
export type SkillChipProps = Omit<ComponentProps<"span">, "children"> & {
  /** The verbatim skill name the candidate stated. */
  name: string;
  /** Free-form keywords, rendered in parentheses after the name when present. */
  keywords?: readonly string[];
  /**
   * The stored mw7 level (1..7). When present, the tier's name — read from the
   * schema's five-tier ladder in the viewer's language, so it is letter-for-letter
   * the label the candidate chose in the editor — sits inside the chip after the
   * name in muted text. Absent = the chip is the name alone, unchanged.
   */
  proficiencyLevel?: number;
  /** `data-testid` for the tier span, when a test addresses it. */
  tierTestId?: string;
};

/**
 * A company-facing reading of one skill the candidate claims (D-140): a Tier2
 * chip carrying the name, its keywords, and the candidate's own proficiency
 * tier. The tier lives INSIDE the claim's chip — the verification badge sits
 * outside it and judges the whole claim — so a reader never mistakes the tier
 * for a rating matchwire or the company gave. A tiered chip wraps (D-140) and
 * folds BETWEEN its items first (D-259): where the name (and keywords) and the
 * tier fit on one line, nothing changes; where they do not, the tier drops to
 * the next line whole — flex lays rows out by each item's full width, so the
 * tier never shrinks beside the name — and only a tier longer than the chip's
 * own box breaks between its words. The name and keywords are a value the
 * candidate typed: they fold anywhere once the chip alone is wider than its
 * row, tiered or not, and the tier never inherits that (D-310). The chip has
 * this one shape wherever it stands — beside a verification badge too, where
 * the row wraps and the badge drops under the chip (D-320).
 */
export function SkillChip({
  name,
  keywords,
  proficiencyLevel,
  tierTestId,
  className,
  ...props
}: SkillChipProps) {
  const { t, i18n } = useTranslation("candidates");
  const tiered = proficiencyLevel !== undefined;
  const claim = (
    <>
      {name}
      {keywords !== undefined && keywords.length > 0
        ? t("candidateDetail.skillKeywords", {
            keywords: keywords.join(t("common:separator.list")),
          })
        : ""}
    </>
  );
  return (
    <Chip tier={2} wrap className={cn(tiered && "flex-wrap", className)} {...props}>
      <span className="wrap-anywhere">{claim}</span>
      {tiered ? (
        <span className="text-fg-muted" data-testid={tierTestId}>
          {skillProficiencyTierLabel(proficiencyLevel, i18n.language)}
        </span>
      ) : null}
    </Chip>
  );
}

import { useTranslation } from "react-i18next";
import type { ClaimTrustBadge } from "../../verification.server";
import { trustLabels, verificationMethodLabels } from "../verification-labels";
import { cn } from "./cn";
import { ExplainChip } from "./explain-chip";

export type VerificationBadgeProps = {
  badge: ClaimTrustBadge;
  testId?: string;
  className?: string;
};

/**
 * Derived trust badge for one claim. Canonical vocabulary remains in
 * `verification-labels` and resolves through local translation. A verified
 * claim that carries its method and date is a button: pressing it opens the
 * two in a Popover (`ExplainChip`, D-327) — a finger, a mouse and a keyboard
 * read them the same way. Every other badge is a plain span outside the tab
 * order. All of them use a wire outline.
 */
export function VerificationBadge({ badge, testId, className }: VerificationBadgeProps) {
  const { t } = useTranslation("candidates");
  const method = badge.method !== undefined ? verificationMethodLabels(t)[badge.method] : undefined;
  const detail =
    badge.label === "verified" && method !== undefined && badge.verifiedAt !== undefined
      ? t("trust.verifiedTitle", { method, date: badge.verifiedAt.slice(0, 10) })
      : undefined;
  const label = trustLabels(t)[badge.label];
  const faceClassName = cn(
    "inline-flex items-center rounded-full border border-wire px-2 py-0.5 text-sub text-wire-text",
    className,
  );
  if (detail === undefined) {
    return (
      <span data-testid={testId} className={faceClassName}>
        {label}
      </span>
    );
  }
  return (
    <ExplainChip explanation={detail} label={label} testId={testId}>
      <span className={faceClassName}>{label}</span>
    </ExplainChip>
  );
}

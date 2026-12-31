import type { ProgressWorkState } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { Chip } from "./ui/chip";
import { progressWorkStateLabel } from "./work-state-labels";

/**
 * The row's ONE progress chip: the most advanced derived state
 * (decision_pending > in_contact > considering), or nothing. Neutral Tier-2 by rule
 * (`work-state-labels.ts` — §5 tone mapping, §9 color rule) and shared by
 * every list row so the same person can never wear different chips on
 * different surfaces. Organization-internal — never candidate-visible.
 */
export function ProgressWorkStateChip({
  state,
  personId,
}: {
  state: ProgressWorkState | undefined;
  personId: string;
}) {
  const { t } = useTranslation();
  if (state === undefined) return null;
  return (
    <Chip tier={2} data-testid={`work-state-${personId}`}>
      {progressWorkStateLabel(t, state)}
    </Chip>
  );
}

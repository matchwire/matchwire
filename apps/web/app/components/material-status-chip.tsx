import type { JobMaterialStage } from "@matchwire/schema";
import { useTranslation } from "react-i18next";
import { materialStageRoomLabel } from "./material-room-section";
import { StateChip } from "./ui/state-chip";

/** The pair's material now-state as list rows read it (the summary's web shape). */
export interface MaterialStatusSummary {
  open: boolean;
  declined: boolean;
  disclosed: boolean;
  scheduledStage: JobMaterialStage | null;
}

type MaterialStatusChipState = "requested" | "shared" | "declined" | "scheduled";

/**
 * The ONE priority fold (requested > shared > declined > scheduled), kept in one place
 * so the same pair never wears different chips on different surfaces (the
 * `work-state-chip` rule). `null` = no chip: no request is absence, not a state —
 * the content gate that keeps declaration-less worlds DOM-identical.
 */
function materialStatusChipState(summary: MaterialStatusSummary): MaterialStatusChipState | null {
  if (summary.open) return "requested";
  if (summary.disclosed) return "shared";
  if (summary.declined) return "declined";
  if (summary.scheduledStage !== null) return "scheduled";
  return null;
}

/**
 * The row's material status chip: at most one, state instead of nudging
 * (show the status instead of prompting again). The scheduled face is the ADR-0163 opening
 * forecast — the declared stage's word only, never the boundary's own
 * milestone or a policy value. Neutral tones within the four-tone rule:
 * requested/scheduled = progress, shared = active, declined = closed —
 * material state is never a recorded human decision, so no amber.
 */
export function MaterialStatusChip({
  summary,
  personId,
}: {
  summary: MaterialStatusSummary | undefined;
  personId: string;
}) {
  const { t } = useTranslation("materialRequests");
  if (summary === undefined) return null;
  const state = materialStatusChipState(summary);
  if (state === null) return null;
  const tone = state === "shared" ? "active" : state === "declined" ? "closed" : "progress";
  return (
    <StateChip tone={tone} data-testid={`material-status-${personId}`}>
      {state === "requested" ? t("chip.requested") : null}
      {state === "shared" ? t("chip.shared") : null}
      {state === "declined" ? t("chip.declined") : null}
      {state === "scheduled" && summary.scheduledStage !== null
        ? t("chip.scheduled", { stage: materialStageRoomLabel(t, summary.scheduledStage) })
        : null}
    </StateChip>
  );
}

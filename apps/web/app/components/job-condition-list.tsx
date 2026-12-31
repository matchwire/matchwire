import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { JobConditionRowState, JobConditionRowView } from "../lib/job-condition-rows";
import { jobConditionStateLabels } from "./assessment-labels";
import { KICKER_CLASSES } from "./candidate-room/room-classes";
import { MatchList, type MatchListRow } from "./match-list";
import { cn } from "./ui/cn";

/**
 * Registered conditions (D-068): the job's registered conditions as one
 * comparison stack under the staff surfaces' existing tables — the candidate
 * room's comparison table (after the five axes) and the staff decision detail (after
 * band B). One row per `job_conditions` row: the ORIGINAL TEXT as the item and
 * ONE state word as the verdict; no compiled rule, no tags, no count (the
 * D-067 line, extended to the reading faces). Display-only: the state arrives
 * computed from the server projection; nothing here judges. Zero rows render
 * nothing — a job without registrations keeps its surfaces byte-identical.
 *
 * Tones back the words, never replace them: `applies` is the reject rule
 * firing on THIS person (they fall out of the engine's serve — the outside
 * tone), `does_not_apply` is the rule missing (within), and the three
 * non-verdicts are neutral.
 */

const STATE_TONE: Record<JobConditionRowState, MatchListRow["tone"]> = {
  applies: "outside",
  does_not_apply: "within",
  unknown: "neutral",
  not_automated: "neutral",
  paused: "neutral",
};

/** Display rows only: original text + state word, the criteria rows' shape (no sides). */
export function buildJobConditionRows(
  t: TFunction,
  rows: readonly JobConditionRowView[],
): MatchListRow[] {
  const words = jobConditionStateLabels(t);
  return rows.map((row) => ({
    key: `condition-${row.id}`,
    item: row.text,
    verdict: words[row.state],
    tone: STATE_TONE[row.state],
    sides: [],
  }));
}

export function JobConditionList({
  rows,
  testId,
  className,
}: {
  rows: readonly JobConditionRowView[];
  /** The `<dl>`'s testid; rows carry `match-row-condition-<id>` / `match-verdict-condition-<id>` from `MatchList`. */
  testId: string;
  className?: string;
}) {
  const { t } = useTranslation("candidates");
  if (rows.length === 0) return null;
  return (
    <div className={cn(className)}>
      <p className={KICKER_CLASSES}>{t("room.conditionsHeading")}</p>
      <MatchList rows={buildJobConditionRows(t, rows)} testId={testId} />
    </div>
  );
}

import { useTranslation } from "react-i18next";
import { formatDate } from "../lib/intl-format";
import { useDeviceTimeZone } from "../lib/use-device-time-zone";
import { StateChip } from "./ui/state-chip";

/** How one pair came into the organization's view (ADR-0143's two arms), as a list row shows it. */
export interface PairOriginView {
  kind: "matched" | "expressed_interest";
  /** The earliest exposure, or the standing interested's instant — a Date, or its serialized form. */
  at: string | Date;
}

/**
 * The origin chip of one pair on a job's list (product canon §3 3.: the
 * list distinguishes an engine match from a person who expressed interest
 * after searching; D-066). `matched` reads as the active tone, the person's
 * own interested from search as the progress tone — text first, tone as
 * reinforcement, no marker (the chip states a fact, not a stage). The words
 * are the candidate room's picker's (`room.propose.origin*`), so the two
 * surfaces read one origin in one vocabulary.
 */
export function PairOriginChip({
  origin,
  "data-testid": testId,
}: {
  origin: PairOriginView;
  "data-testid"?: string;
}) {
  const { t, i18n } = useTranslation("jobs");
  const timeZone = useDeviceTimeZone();
  const date = formatDate(new Date(origin.at), timeZone, i18n.language);
  const isEngineMatch = origin.kind === "matched";
  return (
    <StateChip tone={isEngineMatch ? "active" : "progress"} marker={false} data-testid={testId}>
      {isEngineMatch
        ? t("room.people.originMatched", { date })
        : t("room.people.originInterested", { date })}
    </StateChip>
  );
}

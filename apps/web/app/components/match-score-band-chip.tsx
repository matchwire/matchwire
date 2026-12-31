import type { MatchScoreBand } from "@matchwire/rag";
import { useTranslation } from "react-i18next";
import { matchScoreBandLabel } from "./match-score-band-labels";
import { Chip } from "./ui/chip";

/**
 * The row's match-reading chip: low, medium or high match on a room
 * match row and a frame-consultation row. The WORD carries the three steps; the fill
 * only reinforces high — Tier 1 (the opportunity-attribute saturation, §5:
 * both sides place each other near the top) — while medium and low stay the
 * neutral Tier 2. Never `quiet`: a low match is a counted value, not an
 * unaggregated one. No amber, no new pair, the Chip's own `text-meta`.
 */
export function MatchScoreBandChip({ band }: { band: MatchScoreBand }) {
  const { t } = useTranslation();
  return (
    <Chip tier={band === "high" ? 1 : 2} data-testid="match-score-band" data-band={band}>
      {matchScoreBandLabel(t, band)}
    </Chip>
  );
}

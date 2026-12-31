import type { MatchScoreBand } from "@matchwire/rag";
import type { TFunction } from "i18next";

/**
 * Display names for the three-step match reading (`matchScoreBand`, the
 * server-decided band on a room match row and a frame-consultation row) — backed by the
 * `candidates` catalog (both realms read it). One string per band per
 * locale: the label carries the whole phrase (e.g. a high match), so no code
 * assembles a separator. Type-only import from `@matchwire/rag` — the band
 * is decided in the loader, this module only names it.
 */
export function matchScoreBandLabels(t: TFunction): Record<MatchScoreBand, string> {
  return {
    low: t("candidates:matchScoreBand.low"),
    mid: t("candidates:matchScoreBand.mid"),
    high: t("candidates:matchScoreBand.high"),
  } satisfies Record<MatchScoreBand, string>;
}

export function matchScoreBandLabel(t: TFunction, band: MatchScoreBand): string {
  return matchScoreBandLabels(t)[band];
}

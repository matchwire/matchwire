import { MATCH_SCORE_BANDS } from "@matchwire/rag";
import { describe, expect, it } from "vitest";
import { jaTestInstance } from "../i18n/test-instance";
import { matchScoreBandLabel, matchScoreBandLabels } from "./match-score-band-labels";

describe("matchScoreBandLabels", () => {
  it("names every band from the candidates catalog in ja", () => {
    const t = jaTestInstance().t;
    const labels = matchScoreBandLabels(t);
    expect(MATCH_SCORE_BANDS.map((band) => matchScoreBandLabel(t, band))).toEqual(
      MATCH_SCORE_BANDS.map((band) => labels[band]),
    );
    expect(labels).toEqual({ low: "マッチ度: 低", mid: "マッチ度: 中", high: "マッチ度: 高" });
  });
});

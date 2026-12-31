import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES } from "./person-settings";
import {
  mw7LevelOfSkillProficiencyTier,
  SKILL_PROFICIENCY_TIER_LABELS,
  SKILL_PROFICIENCY_TIERS,
  skillProficiencyTierLabel,
  skillProficiencyTierLabels,
  skillProficiencyTierOf,
} from "./skill-proficiency";

describe("the five-tier skill ladder", () => {
  it("projects mw7 1..7 onto the tiers 1,2,3,3,4,4,5", () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(skillProficiencyTierOf)).toEqual([1, 2, 3, 3, 4, 4, 5]);
  });

  it("stores the tiers 1..5 as mw7 1,2,4,6,7 — and the round trip lands on the same tier", () => {
    expect(SKILL_PROFICIENCY_TIERS.map(mw7LevelOfSkillProficiencyTier)).toEqual([1, 2, 4, 6, 7]);
    for (const tier of SKILL_PROFICIENCY_TIERS) {
      expect(skillProficiencyTierOf(mw7LevelOfSkillProficiencyTier(tier))).toBe(tier);
    }
  });

  it("clamps a level outside 1..7 instead of throwing", () => {
    expect(skillProficiencyTierOf(0)).toBe(1);
    expect(skillProficiencyTierOf(9)).toBe(5);
  });

  it("names five tiers in every supported locale, each starting with its digit", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const labels = SKILL_PROFICIENCY_TIER_LABELS[locale];
      expect(labels).toHaveLength(5);
      labels.forEach((label, index) => {
        expect(label.startsWith(`${index + 1} — `)).toBe(true);
      });
    }
  });

  it("carries the ja names the editor has always shown", () => {
    expect(SKILL_PROFICIENCY_TIER_LABELS.ja).toEqual([
      "1 — 補助的に適用",
      "2 — 指示のもとで遂行",
      "3 — 自律的に遂行",
      "4 — 主導・助言",
      "5 — 推進・指導",
    ]);
  });

  it("names a stored level in the asked locale, and an unknown locale reads the default one", () => {
    expect(skillProficiencyTierLabel(6, "ja")).toBe("4 — 主導・助言");
    expect(skillProficiencyTierLabel(6, "en")).toBe("4 — Lead and advise");
    expect(skillProficiencyTierLabel(2, "zh-Hant")).toBe("2 — 在指導下完成");
    expect(skillProficiencyTierLabels("fr")).toBe(SKILL_PROFICIENCY_TIER_LABELS.en);
  });
});

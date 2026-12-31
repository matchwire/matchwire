import {
  type CandidateEducationLevel,
  educationLevelOfStudyType,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import enProfile from "../locales/en/profile.json";
import jaProfile from "../locales/ja/profile.json";
import zhHansProfile from "../locales/zh-Hans/profile.json";
import zhHantProfile from "../locales/zh-Hant/profile.json";

/**
 * Oracle: every curated study-type option the editor can save (the
 * `editor.studyType.*` display wordings, in every supported locale) must
 * resolve to its ladder rung in the schema catalog's mapping table — the
 * write choke derives `level` from exactly these saved wordings (ADR-0176),
 * so a locale copy edit that silently falls out of the mapping would strand
 * new saves without a structured level.
 */

type ProfileCatalog = {
  readonly editor: { readonly studyType: Readonly<Record<string, string>> };
};

const profileByLocale = {
  en: enProfile,
  ja: jaProfile,
  "zh-Hans": zhHansProfile,
  "zh-Hant": zhHantProfile,
} as const satisfies Record<SupportedLocale, ProfileCatalog>;

const LEVEL_OF_OPTION_KEY = {
  bachelor: "bachelor",
  master: "master",
  doctorate: "doctorate",
  kosen: "associate",
  vocational: "associate",
  highSchool: "high_school",
} as const satisfies Record<string, CandidateEducationLevel>;
type StudyTypeOptionKey = keyof typeof LEVEL_OF_OPTION_KEY;

const optionEntries = Object.entries(LEVEL_OF_OPTION_KEY) as ReadonlyArray<
  [StudyTypeOptionKey, CandidateEducationLevel]
>;

describe("editor.studyType wordings resolve in the education catalog (all locales)", () => {
  it("covers exactly the curated option keys", () => {
    for (const locale of SUPPORTED_LOCALES) {
      expect(Object.keys(profileByLocale[locale].editor.studyType).sort()).toEqual(
        Object.keys(LEVEL_OF_OPTION_KEY).sort(),
      );
    }
  });

  it("maps every locale's display wording to its ladder rung", () => {
    for (const locale of SUPPORTED_LOCALES) {
      for (const [key, level] of optionEntries) {
        const wording = profileByLocale[locale].editor.studyType[key];
        expect(wording, `${locale}:${key}`).toBeTruthy();
        expect(educationLevelOfStudyType(wording), `${locale}:${key} "${wording}"`).toBe(level);
      }
    }
  });
});

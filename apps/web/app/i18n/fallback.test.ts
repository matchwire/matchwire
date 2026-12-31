import { describe, expect, it } from "vitest";
import { localeChain } from "./config";
import { createI18nInstance } from "./instance";
import { clientChainResources, RESOURCES } from "./resources.server";

/**
 * The fallback chain is target locale → en only. CI rule A guarantees a complete en catalog, so raw keys and
 * empty strings cannot render even without a ja leg. The client receives only the active locale's resolution
 * chain.
 */

const fixtureResources = {
  en: { common: { realEn: "Hello" } },
  ja: { common: { realEn: "やあ" } },
};

describe("fallback chain resolves through en", () => {
  it("zh-Hant resolves to en (chain zh-Hant→en; no ja leg)", () => {
    const i18n = createI18nInstance({
      lng: "zh-Hant",
      resources: { ...fixtureResources, "zh-Hant": { common: {} } },
    });
    expect(i18n.t("common:realEn")).toBe("Hello");
  });

  it("ja renders ja; en renders en — neither leaks the other", () => {
    const ja = createI18nInstance({ lng: "ja", resources: fixtureResources });
    expect(ja.t("common:realEn")).toBe("やあ");
    const en = createI18nInstance({ lng: "en", resources: fixtureResources });
    expect(en.t("common:realEn")).toBe("Hello");
  });

  it("the real en catalog carries actual translations (no ja leakage)", () => {
    const i18n = createI18nInstance({ lng: "en", resources: RESOURCES });
    expect(i18n.t("auth:signin.title")).toBe("Log in");
    expect(i18n.t("auth:orgSignin.title")).toBe("Hiring-team log-in");
    // Candidate-surface namespaces also contain real en values.
    expect(i18n.t("profile:editor.section.work")).toBe("Work history");
    expect(i18n.t("search:job.matchHeading")).toBe("Match against your preferences");
  });
});

describe("client resources include only the active fallback chain", () => {
  it("localeChain uses the current locale then English without duplicates or a Japanese fallback", () => {
    expect(localeChain("zh-Hant")).toEqual(["zh-Hant", "en"]);
    expect(localeChain("en")).toEqual(["en"]);
    expect(localeChain("ja")).toEqual(["ja", "en"]);
    expect(localeChain("zh-Hans")).toEqual(["zh-Hans", "en"]);
  });

  it("excludes the zh-Hans catalog for zh-Hant visitors", () => {
    expect(Object.keys(clientChainResources("zh-Hant")).sort()).toEqual(["en", "zh-Hant"]);
  });

  it("loads only en for English and only ja and en for Japanese", () => {
    expect(Object.keys(clientChainResources("en")).sort()).toEqual(["en"]);
    expect(Object.keys(clientChainResources("ja")).sort()).toEqual(["en", "ja"]);
  });
});

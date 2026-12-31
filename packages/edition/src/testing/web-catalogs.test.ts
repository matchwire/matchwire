import { describe, expect, it } from "vitest";
import type { WebCatalogContribution } from "../slots/web-catalogs";
import { oneWebCatalog } from "../testing";

describe("oneWebCatalog", () => {
  it("is the namespace testEeCatalog with one word per language it was given, and nothing else", () => {
    expect(oneWebCatalog(["en", "ja"])).toStrictEqual({
      namespace: "testEeCatalog",
      locales: { en: { word: "test-ee word (en)" }, ja: { word: "test-ee word (ja)" } },
    });
  });

  it("returns new plain objects on every call", () => {
    const one = oneWebCatalog(["en"]);
    const other = oneWebCatalog(["en"]);
    expect(one).not.toBe(other);
    expect(one.locales).not.toBe(other.locales);
    expect(one.locales.en).not.toBe(other.locales.en);
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(one.locales)).toBe(Object.prototype);
  });

  it("is an entry of the kind's item type, and takes the entrance tier with a spread", () => {
    const entry: WebCatalogContribution = oneWebCatalog(["en"]);
    const atEntrance: WebCatalogContribution = { ...entry, tier: "entrance" };
    expect(atEntrance.tier).toBe("entrance");
    expect(entry).not.toHaveProperty("tier");
  });
});

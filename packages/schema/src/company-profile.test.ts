import { describe, expect, it } from "vitest";
import { companyProfileSchema } from "./company-profile";
import { COMPANY_PROFILE_VERSION } from "./version";

/**
 * The company profile contract has a strict shape, nonempty-optional
 * facts/links, trimmed non-empty texts, URL
 * validation, engineering ceilings — and structurally NO slot for the
 * organization's legal title because `organizations` stays its single source.
 */

const fullDoc = {
  schemaVersion: COMPANY_PROFILE_VERSION,
  intro: "## About us\n\nOur small team simplifies order processing.",
  facts: [
    { label: "Founded", value: "2019" },
    { label: "Headcount", value: "48 people" },
  ],
  links: [
    { label: "Company website", url: "https://example.co.jp/" },
    { label: "Recruiting deck", url: "https://example.co.jp/pitch" },
  ],
};

describe("companyProfileSchema", () => {
  it("parses the full document (intro + facts + links) losslessly", () => {
    expect(companyProfileSchema.parse(fullDoc)).toEqual(fullDoc);
  });

  it("parses the minimal document ({ schemaVersion } only)", () => {
    expect(companyProfileSchema.parse({ schemaVersion: COMPANY_PROFILE_VERSION })).toEqual({
      schemaVersion: COMPANY_PROFILE_VERSION,
    });
  });

  it("is major 2: accepts 2.x and rejects the retired 1.0.0 (no acceptance window, ADR-0065 D5)", () => {
    expect(COMPANY_PROFILE_VERSION).toBe("2.0.0");
    expect(companyProfileSchema.safeParse({ schemaVersion: "2.1.0" }).success).toBe(true);
    expect(companyProfileSchema.safeParse({ schemaVersion: "1.0.0" }).success).toBe(false);
  });

  it("rejects unknown top-level keys (strict)", () => {
    expect(
      companyProfileSchema.safeParse({ schemaVersion: COMPANY_PROFILE_VERSION, motto: "be kind" })
        .success,
    ).toBe(false);
    // The legal title stays on `organizations`, its single source.
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        name: "Acme Ltd.",
      }).success,
    ).toBe(false);
  });

  it("rejects unknown keys inside facts and links entries (strict at every level)", () => {
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        facts: [{ label: "Founded", value: "2019", url: "https://example.com/" }],
      }).success,
    ).toBe(false);
    // A fact is label + value only — no provenance (D-156).
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        facts: [{ label: "Founded", value: "2019", source: "Company website" }],
      }).success,
    ).toBe(false);
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        links: [
          { label: "Company website", url: "https://example.com/", source: "Company website" },
        ],
      }).success,
    ).toBe(false);
  });

  it("rejects a whitespace-only intro (trimmed non-empty)", () => {
    expect(
      companyProfileSchema.safeParse({ schemaVersion: COMPANY_PROFILE_VERSION, intro: "  \n " })
        .success,
    ).toBe(false);
  });

  it("rejects empty facts/links arrays (nonempty-optional: absent is the only 'none')", () => {
    expect(
      companyProfileSchema.safeParse({ schemaVersion: COMPANY_PROFILE_VERSION, facts: [] }).success,
    ).toBe(false);
    expect(
      companyProfileSchema.safeParse({ schemaVersion: COMPANY_PROFILE_VERSION, links: [] }).success,
    ).toBe(false);
  });

  it("rejects blank fact fields and blank link labels", () => {
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        facts: [{ label: " ", value: "2019" }],
      }).success,
    ).toBe(false);
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        facts: [{ label: "Founded", value: " " }],
      }).success,
    ).toBe(false);
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        links: [{ label: "", url: "https://example.com/" }],
      }).success,
    ).toBe(false);
  });

  it("rejects an invalid link URL", () => {
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        links: [{ label: "Company website", url: "not a url" }],
      }).success,
    ).toBe(false);
  });

  it("rejects documents over the engineering ceilings (facts≤50, links≤20, intro≤20000, texts≤200)", () => {
    const fact = (index: number) => ({ label: `L${index}`, value: "v" });
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        facts: Array.from({ length: 51 }, (_, index) => fact(index)),
      }).success,
    ).toBe(false);
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        links: Array.from({ length: 21 }, (_, index) => ({
          label: `L${index}`,
          url: `https://example.com/${index}`,
        })),
      }).success,
    ).toBe(false);
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        intro: "a".repeat(20_001),
      }).success,
    ).toBe(false);
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        facts: [{ label: "Founded", value: "v".repeat(201) }],
      }).success,
    ).toBe(false);
  });

  it("accepts documents exactly at the ceilings", () => {
    expect(
      companyProfileSchema.safeParse({
        schemaVersion: COMPANY_PROFILE_VERSION,
        intro: "€".repeat(20_000),
        facts: Array.from({ length: 50 }, (_, index) => ({ label: `L${index}`, value: "v" })),
        links: Array.from({ length: 20 }, (_, index) => ({
          label: `L${index}`,
          url: `https://example.com/${index}`,
        })),
      }).success,
    ).toBe(true);
  });
});

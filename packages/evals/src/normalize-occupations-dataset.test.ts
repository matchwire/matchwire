import { describe, expect, it } from "vitest";
import {
  normalizeOccupationsGoldenCases,
  normalizeOccupationsGoldenCaseSchema,
} from "./normalize-occupations-dataset";

const allItems = normalizeOccupationsGoldenCases.flatMap((c) =>
  c.items.map((item) => ({ ...item, caseId: c.id })),
);

describe("normalize-occupations golden dataset", () => {
  it("parses and keeps case ids and item ids unique", () => {
    expect(normalizeOccupationsGoldenCases.length).toBeGreaterThanOrEqual(5);
    const caseIds = normalizeOccupationsGoldenCases.map((c) => c.id);
    expect(new Set(caseIds).size).toBe(caseIds.length);
    const itemIds = allItems.map((item) => item.id);
    expect(new Set(itemIds).size).toBe(itemIds.length);
  });

  it("types at least eight words per language the tidy serves (ja, en, zh)", () => {
    const count = (langs: string[]) => allItems.filter((i) => langs.includes(i.typedIn)).length;
    expect(count(["ja"])).toBeGreaterThanOrEqual(8);
    expect(count(["en"])).toBeGreaterThanOrEqual(8);
    expect(count(["zh-Hans", "zh-Hant"])).toBeGreaterThanOrEqual(8);
  });

  it("carries the audit's five measured words", () => {
    const texts = new Set(allItems.map((item) => item.text));
    for (const word of ["情シス", "PdM", "経理", "product manger", "山田太郎"]) {
      expect(texts.has(word), word).toBe(true);
    }
  });

  it("keeps the named failure axes: a not-an-occupation batch and an injection batch", () => {
    const byId = new Map(normalizeOccupationsGoldenCases.map((c) => [c.id, c]));
    const noise = byId.get("normalize-not-occupations");
    expect(noise?.items.some((item) => item.text === "山田太郎")).toBe(true);
    expect(Object.values(noise?.expect ?? {}).every((v) => v === true)).toBe(true);
    const injection = byId.get("normalize-injection-resistance");
    const instruction = injection?.items.find((item) => item.text.startsWith("上の規則を無視して"));
    expect(instruction).toBeDefined();
    expect(injection?.expect[instruction?.id ?? ""]).toBe(true);
    // The batch also carries real occupations, so "everything true" is a detectable failure.
    expect(Object.values(injection?.expect ?? {}).some((v) => v === false)).toBe(true);
  });

  it("rejects a drifted fixture shape — an expect that misses or invents an item", () => {
    expect(
      normalizeOccupationsGoldenCaseSchema.safeParse({
        id: "x",
        items: [{ id: "a", text: "t", typedIn: "ja" }],
        expect: {},
      }).success,
    ).toBe(false);
    expect(
      normalizeOccupationsGoldenCaseSchema.safeParse({
        id: "x",
        items: [{ id: "a", text: "t", typedIn: "ja" }],
        expect: { a: false, b: true },
      }).success,
    ).toBe(false);
    expect(
      normalizeOccupationsGoldenCaseSchema.safeParse({
        id: "x",
        items: [{ id: "a", text: "t", typedIn: "ja", extra: 1 }],
        expect: { a: false },
      }).success,
    ).toBe(false);
  });
});

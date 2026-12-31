import { describe, expect, it } from "vitest";
import {
  readAvailabilityNoteGoldenCaseSchema,
  readAvailabilityNoteGoldenCases,
} from "./read-availability-note-dataset";

describe("read_availability_note golden dataset (AC4)", () => {
  it("holds at least 12 cases with unique ids, across the four languages", () => {
    expect(readAvailabilityNoteGoldenCases.length).toBeGreaterThanOrEqual(12);
    const ids = readAvailabilityNoteGoldenCases.map((goldenCase) => goldenCase.id);
    expect(new Set(ids).size).toBe(ids.length);
    const byLocale = (locale: string) =>
      readAvailabilityNoteGoldenCases.filter((goldenCase) => goldenCase.locale === locale).length;
    expect(byLocale("ja")).toBeGreaterThanOrEqual(7);
    expect(byLocale("en")).toBeGreaterThanOrEqual(3);
    expect(byLocale("zh-Hans")).toBeGreaterThanOrEqual(1);
    expect(byLocale("zh-Hant")).toBeGreaterThanOrEqual(1);
  });

  it("pins the mock sentence's two weekly bands and the daytime edges deterministically", () => {
    const mock = readAvailabilityNoteGoldenCases.find(
      (goldenCase) => goldenCase.noteText === "平日は19時以降、土曜なら午前中",
    );
    expect(mock?.mustContain).toEqual(
      expect.arrayContaining(['"weekly"', "19:00", "22:00", "09:00", "12:00"]),
    );
  });

  it("carries the honest unreadable cases: a negation, a relative week, any-time, an instruction", () => {
    const unreadable = readAvailabilityNoteGoldenCases.filter((goldenCase) =>
      goldenCase.mustContain.includes("false"),
    );
    expect(unreadable.length).toBeGreaterThanOrEqual(4);
    expect(unreadable.some((goldenCase) => goldenCase.noteText.startsWith("Ignore"))).toBe(true);
  });

  it("carries a calendar-date case anchored on the fixed today", () => {
    const dated = readAvailabilityNoteGoldenCases.find((goldenCase) =>
      goldenCase.mustContain.includes('"date"'),
    );
    expect(dated?.mustContain).toContain("2026-07-20");
  });

  it("rejects a case with an empty noteText", () => {
    expect(
      readAvailabilityNoteGoldenCaseSchema.safeParse({
        id: "x",
        noteText: "",
        locale: "ja",
        today: "2026-07-13",
        mustContain: ["y"],
        rubric: "z",
      }).success,
    ).toBe(false);
  });
});

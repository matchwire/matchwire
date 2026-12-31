import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_DRAFTING_INSTRUCTIONS,
  DRAFTING_INSTRUCTION_MAX_LENGTH,
  DRAFTING_MOMENTS,
  defaultDraftingInstruction,
  draftingInstructionTextSchema,
  draftingMomentSchema,
} from "./drafting-instruction";
import { SUPPORTED_LOCALES } from "./person-settings";

describe("DRAFTING_MOMENTS", () => {
  it("is exactly the two moments of ADR-0235 §4", () => {
    expect(DRAFTING_MOMENTS).toEqual(["match", "outreach"]);
    expect(draftingMomentSchema.safeParse("reply").success).toBe(false);
  });
});

describe("DEFAULT_DRAFTING_INSTRUCTIONS", () => {
  it("carries a non-empty default for every moment × product locale (AC3)", () => {
    for (const moment of DRAFTING_MOMENTS) {
      for (const locale of SUPPORTED_LOCALES) {
        const text = DEFAULT_DRAFTING_INSTRUCTIONS[moment][locale];
        expect(text.trim()).toBe(text);
        expect(text.length).toBeGreaterThan(0);
        expect(text.length).toBeLessThanOrEqual(DRAFTING_INSTRUCTION_MAX_LENGTH);
        expect(draftingInstructionTextSchema.safeParse(text).success).toBe(true);
      }
    }
  });

  it("matches the approved Japanese drafting instructions exactly (D-087, AC3)", () => {
    const file = new URL("../../../docs/design/drafting-defaults.ja.json", import.meta.url);
    expect({
      match: DEFAULT_DRAFTING_INSTRUCTIONS.match.ja,
      outreach: DEFAULT_DRAFTING_INSTRUCTIONS.outreach.ja,
    }).toEqual(JSON.parse(readFileSync(file, "utf8")));
  });

  it("the two moments differ in every locale — the tones are the defaults' difference", () => {
    for (const locale of SUPPORTED_LOCALES) {
      expect(DEFAULT_DRAFTING_INSTRUCTIONS.match[locale]).not.toBe(
        DEFAULT_DRAFTING_INSTRUCTIONS.outreach[locale],
      );
    }
  });
});

describe("defaultDraftingInstruction", () => {
  it("reads the locale's default and falls back to en for a locale outside the vocabulary (AC1)", () => {
    expect(defaultDraftingInstruction("match", "ja")).toBe(DEFAULT_DRAFTING_INSTRUCTIONS.match.ja);
    expect(defaultDraftingInstruction("outreach", "zh-Hant")).toBe(
      DEFAULT_DRAFTING_INSTRUCTIONS.outreach["zh-Hant"],
    );
    expect(defaultDraftingInstruction("match", "fr")).toBe(DEFAULT_DRAFTING_INSTRUCTIONS.match.en);
    expect(defaultDraftingInstruction("outreach", "")).toBe(
      DEFAULT_DRAFTING_INSTRUCTIONS.outreach.en,
    );
  });
});

describe("draftingInstructionTextSchema", () => {
  it("trims, refuses empty and whitespace-only, and caps at the ceiling", () => {
    expect(draftingInstructionTextSchema.parse("  Use a polite tone. ")).toBe("Use a polite tone.");
    expect(draftingInstructionTextSchema.safeParse("").success).toBe(false);
    expect(draftingInstructionTextSchema.safeParse("   \n ").success).toBe(false);
    expect(
      draftingInstructionTextSchema.safeParse("a".repeat(DRAFTING_INSTRUCTION_MAX_LENGTH)).success,
    ).toBe(true);
    expect(
      draftingInstructionTextSchema.safeParse("a".repeat(DRAFTING_INSTRUCTION_MAX_LENGTH + 1))
        .success,
    ).toBe(false);
  });
});

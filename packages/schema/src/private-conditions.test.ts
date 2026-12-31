import { describe, expect, it } from "vitest";
import {
  PRIVATE_CONDITION_CLASSIFICATIONS,
  PRIVATE_CONDITION_CONCEPT_TAGS_MAX,
  PRIVATE_CONDITION_RESIDUE_KINDS,
  PRIVATE_CONDITION_ROWS_MAX,
  conditionConceptTagSchema,
  privateConditionTextSchema,
  splitPrivateConditionInput,
} from "./private-conditions";

describe("private-condition vocabulary", () => {
  it("residue kinds are exactly the classifications minus auto", () => {
    expect(["auto", ...PRIVATE_CONDITION_RESIDUE_KINDS]).toEqual([
      ...PRIVATE_CONDITION_CLASSIFICATIONS,
    ]);
  });

  it("row and tag ceilings hold their contract values", () => {
    expect(PRIVATE_CONDITION_ROWS_MAX).toBe(20);
    expect(PRIVATE_CONDITION_CONCEPT_TAGS_MAX).toBe(6);
  });

  it("condition text is trimmed, non-empty, and short-string bounded", () => {
    expect(privateConditionTextSchema.parse("  Fully remote only  ")).toBe("Fully remote only");
    expect(privateConditionTextSchema.safeParse("").success).toBe(false);
    expect(privateConditionTextSchema.safeParse("a".repeat(257)).success).toBe(false);
    expect(privateConditionTextSchema.safeParse("€".repeat(256)).success).toBe(true);
  });

  it("concept tags accept lowercase slugs only", () => {
    expect(conditionConceptTagSchema.safeParse("annual-salary").success).toBe(true);
    expect(conditionConceptTagSchema.safeParse("remote2").success).toBe(true);
    expect(conditionConceptTagSchema.safeParse("Annual").success).toBe(false);
    expect(conditionConceptTagSchema.safeParse("年収").success).toBe(false);
    expect(conditionConceptTagSchema.safeParse("-lead").success).toBe(false);
    expect(conditionConceptTagSchema.safeParse("a".repeat(41)).success).toBe(false);
  });
});

describe("splitPrivateConditionInput — 1 sentence = 1 row", () => {
  it("splits at Japanese full stops and discards the delimiter", () => {
    expect(
      splitPrivateConditionInput(
        "エンジニア職なら年収800万円でも可。フルリモートでない求人は断る。",
      ),
    ).toEqual(["エンジニア職なら年収800万円でも可", "フルリモートでない求人は断る"]);
  });

  it("splits pasted newlines the same way and trims fragments", () => {
    expect(splitPrivateConditionInput("  Avoid Company A \n Side jobs welcome。 ")).toEqual([
      "Avoid Company A",
      "Side jobs welcome",
    ]);
  });

  it("keeps one sentence without a full stop and returns no rows for blank input", () => {
    expect(splitPrivateConditionInput("Fully remote only")).toEqual(["Fully remote only"]);
    expect(splitPrivateConditionInput("  。 。 ")).toEqual([]);
  });
});

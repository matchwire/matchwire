import { describe, expect, it } from "vitest";
import { bundledCloseDb } from "./server-close-db.ts";

describe("bundledCloseDb", () => {
  it("returns the entry module's own closeDb", () => {
    const closeDb = async () => {};
    expect(bundledCloseDb({ closeDb })).toBe(closeDb);
  });

  it.each([
    ["an entry module without the export", {}],
    ["an export that is not a function", { closeDb: "closeDb" }],
    ["no entry module", undefined],
  ])("refuses %s, saying what is missing", (_name, entryModule) => {
    expect(() => bundledCloseDb(entryModule)).toThrow(/entry module exports no closeDb/);
  });
});

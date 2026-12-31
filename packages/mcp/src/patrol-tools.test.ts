import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { compareOpenItemsByArrival } from "./patrol-tools";

describe("patrol-tools reads the frame consultation through one choke", () => {
  const source = readFileSync(fileURLToPath(new URL("./patrol-tools.ts", import.meta.url)), "utf8");

  it("never reaches the engine directly — no second read path exists", () => {
    expect(source).not.toContain("listFrameConsultation");
    expect(source).not.toContain("frame-consultation");
    expect(source).not.toContain("listCandidateDecisionsPage");
  });
});

describe("compareOpenItemsByArrival sorts oldest first with zero for ties", () => {
  const instant = fc
    .integer({ min: 0, max: 3 })
    .map((day) => new Date(Date.UTC(2026, 0, 3 + day)).toISOString());
  const item = fc.record({ waitingSince: instant, ref: fc.uuid() });

  it("equal timestamps compare as zero in either direction", () => {
    const a = { waitingSince: "2026-01-03T00:00:00.000Z" };
    const b = { waitingSince: "2026-01-03T00:00:00.000Z" };
    expect(compareOpenItemsByArrival(a, b)).toBe(0);
    expect(compareOpenItemsByArrival(b, a)).toBe(0);
  });

  it("the sign matches the time difference with older items first and opposite signs on reversal", () => {
    fc.assert(
      fc.property(item, item, (a, b) => {
        const expected = Math.sign(Date.parse(a.waitingSince) - Date.parse(b.waitingSince));
        expect(compareOpenItemsByArrival(a, b)).toBe(expected);
        expect(compareOpenItemsByArrival(b, a)).toBe(expected === 0 ? 0 : -expected);
      }),
    );
  });

  it("sorts chronologically while preserving input order for ties", () => {
    fc.assert(
      fc.property(fc.array(item, { maxLength: 30 }), (items) => {
        const sorted = [...items].sort(compareOpenItemsByArrival);
        const times = sorted.map((entry) => entry.waitingSince);
        expect(times).toEqual([...times].sort());
        for (const at of new Set(times)) {
          expect(sorted.filter((entry) => entry.waitingSince === at)).toEqual(
            items.filter((entry) => entry.waitingSince === at),
          );
        }
      }),
    );
  });
});

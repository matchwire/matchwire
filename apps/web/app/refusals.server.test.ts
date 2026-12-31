import type { WorkEntry } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { deriveCurrentEmployerNames } from "./refusals.server";

/**
 * The ③ list's derived rows as a rule over the work history alone. That the
 * privacy loader serves the person's own stored history through this rule is
 * `routes/privacy.integration.test.ts`.
 */

// The entries as the privacy suite stored them, without the provenance the
// rule never reads.
const workOf = (work: Record<string, unknown>[]) => work as unknown as WorkEntry[];

describe("deriveCurrentEmployerNames", () => {
  it("sorts current employers by normalized key and drops ended employment on the next load", () => {
    // Two spellings of ONE current employer (key-identical after the
    // whitespace fold) plus a second employer and non-deriving shapes.
    const before = deriveCurrentEmployerNames(
      workOf([
        { name: "Beta Trading", position: "Engineer", startDate: "2024-01", current: true },
        { name: "Alpha Tech", position: "Advisor", startDate: "2023-01", current: true },
        { name: "AlphaTech", position: "Engineer", startDate: "2022-01", current: true },
        {
          name: "Former Co.",
          position: "Engineer",
          startDate: "2018-01",
          endDate: "2021-12",
        },
        { name: "Legacy Store", position: "Engineer" },
      ]),
    );
    // Key-ascending, first spelling wins the fold; endDate and legacy
    // no-current entries derive nothing.
    expect(before).toEqual(["Alpha Tech", "Beta Trading"]);

    // Ending a tenure IS the removal — the very next load derives it away.
    const after = deriveCurrentEmployerNames(
      workOf([
        { name: "Beta Trading", position: "Engineer", startDate: "2024-01", current: true },
        { name: "Alpha Tech", position: "Advisor", startDate: "2023-01", endDate: "2026-08" },
        {
          name: "AlphaTech",
          position: "Engineer",
          startDate: "2022-01",
          endDate: "2026-08",
        },
      ]),
    );
    expect(after).toEqual(["Beta Trading"]);
  });
});

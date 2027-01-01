import { describe, expect, it } from "vitest";
import {
  employmentEndReasonSchema,
  employmentSourceSchema,
  employmentStateSchema,
  validHireDates,
} from "./employment";

describe("employment enum gates", () => {
  it.each([
    ["state", employmentStateSchema],
    ["source", employmentSourceSchema],
    ["endReason", employmentEndReasonSchema],
  ] as const)("employment %s refuses off-vocabulary strings", (_name, schema) => {
    for (const bad of ["", "ACTIVE", "fired", "hired", "42"]) {
      if ((schema.options as readonly string[]).includes(bad)) continue;
      expect(schema.safeParse(bad).success).toBe(false);
    }
  });
});

describe("validHireDates", () => {
  const id = "66666666-6666-4666-8666-666666666666";
  it.each([
    ["internal_move", "2025-03-01", "2025-03-01", true],
    ["internal_move", "2025-02-28", "2025-03-01", false],
    ["internal_move", "2025-03-02", "2025-03-01", false],
    ["resignation", "2025-02-28", "2025-03-01", true],
    ["resignation", "2025-03-01", "2025-03-01", false],
    ["resignation", "2025-03-02", "2025-03-01", false],
    ["termination", "2025-02-28", "2025-03-01", true],
    ["termination", "2025-03-01", "2025-03-01", false],
    ["internal_move", "2025-03-01", undefined, false],
    ["resignation", "2025-02-28", undefined, false],
    ["resignation", "2025-02-28", "2025-02-30", false],
    ["resignation", "2025-02-28", "2025-3-1", false],
  ] as const)("%s ending %s before a start on %s is %s", (reason, endDate, startDate, valid) => {
    expect(validHireDates({ id, reason, endDate }, startDate)).toBe(valid);
  });
});

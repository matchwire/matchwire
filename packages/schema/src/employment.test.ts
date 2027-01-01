import { describe, expect, it } from "vitest";
import { catchallType, collectObjectDefs } from "./test-helpers";
import {
  type Employment,
  employmentEndReasonSchema,
  employmentSchema,
  employmentSourceSchema,
  employmentStateSchema,
  validHireDates,
} from "./employment";
import { EMPLOYMENT_VERSION } from "./version";

/** A complete canonical active employment (converted from a candidacy). */
const activeEmployment: Employment = {
  schemaVersion: EMPLOYMENT_VERSION,
  personId: "11111111-1111-4111-8111-111111111111",
  title: "Senior Engineer",
  employmentType: "FULL_TIME",
  startDate: "2026-08-01",
  state: "active",
  source: "converted",
  candidacyId: "66666666-6666-4666-8666-666666666666",
};

const endedEmployment: Employment = {
  schemaVersion: "3.0.0",
  personId: "11111111-1111-4111-8111-111111111111",
  startDate: "2020-04-01",
  endDate: "2026-07-31",
  state: "ended",
  source: "imported",
  endReason: "resignation",
};

describe("employment enum gates", () => {
  it.each([
    ["state", employmentStateSchema],
    ["source", employmentSourceSchema],
    ["endReason", employmentEndReasonSchema],
  ] as const)(
    "employment %s refuses off-vocabulary strings (the value sets are the contract snapshot's)",
    (_name, schema) => {
      for (const bad of ["", "ACTIVE", "fired", "hired", "42"]) {
        if ((schema.options as readonly string[]).includes(bad)) continue;
        expect(schema.safeParse(bad).success).toBe(false);
      }
    },
  );
});

describe("employmentSchema document", () => {
  it("parses complete active and ended fixtures", () => {
    expect(employmentSchema.parse(activeEmployment)).toEqual(activeEmployment);
    expect(employmentSchema.parse(endedEmployment)).toEqual(endedEmployment);
  });

  it("is strict at every nesting level and rejects unknown keys", () => {
    const objects = collectObjectDefs(employmentSchema);
    expect(objects.length).toBeGreaterThanOrEqual(1);
    for (const def of objects) {
      expect(catchallType(def)).toBe("never");
    }
    expect(employmentSchema.safeParse({ ...activeEmployment, unknownKey: 1 }).success).toBe(false);
  });

  it.each(["organizationId", "requisitionId"])("refuses `%s`, which major 3 dropped", (key) => {
    const doc = { ...activeEmployment, [key]: "55555555-5555-4555-8555-555555555555" };
    expect(employmentSchema.safeParse(doc).error?.issues).toMatchObject([
      { code: "unrecognized_keys", keys: [key] },
    ]);
  });

  it("accepts any 3.x schemaVersion, rejects other majors and non-SemVer", () => {
    const withVersion = (schemaVersion: string) =>
      employmentSchema.safeParse({ ...activeEmployment, schemaVersion }).success;
    expect(withVersion("3.9.9")).toBe(true);
    expect(withVersion("2.0.0")).toBe(false);
    expect(withVersion("3.0")).toBe(false);
  });
});

describe("employment refinements", () => {
  const parses = (doc: unknown) => employmentSchema.safeParse(doc).success;

  it("rejects endDate with state active", () => {
    expect(parses({ ...activeEmployment, endDate: "2026-12-31" })).toBe(false);
  });

  it("rejects endReason with state active", () => {
    expect(parses({ ...activeEmployment, endReason: "resignation" })).toBe(false);
  });

  it("rejects state ended with endDate missing", () => {
    const { endDate: _omitted, ...doc } = endedEmployment;
    expect(parses(doc)).toBe(false);
  });

  it("rejects state ended with endReason missing", () => {
    const { endReason: _omitted, ...doc } = endedEmployment;
    expect(parses(doc)).toBe(false);
  });

  it("rejects startDate > endDate and accepts startDate = endDate", () => {
    expect(parses({ ...endedEmployment, startDate: "2026-08-01", endDate: "2026-07-31" })).toBe(
      false,
    );
    expect(parses({ ...endedEmployment, startDate: "2026-07-31", endDate: "2026-07-31" })).toBe(
      true,
    );
  });

  it("rejects source converted without candidacyId", () => {
    const { candidacyId: _omitted, ...doc } = activeEmployment;
    expect(parses(doc)).toBe(false);
  });

  it("rejects source imported with candidacyId", () => {
    expect(
      parses({ ...endedEmployment, candidacyId: "66666666-6666-4666-8666-666666666666" }),
    ).toBe(false);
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

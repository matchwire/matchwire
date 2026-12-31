import { describe, expect, it } from "vitest";
import { ZodError } from "zod";
import { saveAvailabilityTool } from "./availability-tools";

/**
 * The per-slot date order is enforced at the input
 * boundary — `endsAt <= startsAt` anywhere in the batch refuses the whole
 * call as a caller bug (ZodError) before any write.
 */

const valid = {
  personId: "12345678-1234-4123-8123-123456789012",
  slots: [
    { startsAt: "2030-01-06T10:00:00.000Z", endsAt: "2030-01-06T11:00:00.000Z" },
    { startsAt: "2030-01-07T10:00:00.000Z", endsAt: "2030-01-07T12:00:00.000Z" },
  ],
};

function refine(input: unknown) {
  if (saveAvailabilityTool.refineInput === undefined) {
    throw new Error("save_availability must declare refineInput");
  }
  return saveAvailabilityTool.refineInput(input as never);
}

describe("save_availability refineInput refuses an invalid date order for the whole batch", () => {
  it("passes a valid batch through unchanged", () => {
    expect(refine(valid)).toEqual(valid);
  });

  it("accepts offset-bearing slots and compares instants across mixed Z/offset forms", () => {
    // 19:00+09:00 = 10:00Z — a JST-expressed interval passes the order check.
    const offsetInput = {
      ...valid,
      slots: [{ startsAt: "2030-01-08T19:00:00+09:00", endsAt: "2030-01-08T20:00:00+09:00" }],
    };
    expect(refine(offsetInput)).toEqual(offsetInput);
  });

  it.each([
    ["reversed", { startsAt: "2030-01-08T12:00:00.000Z", endsAt: "2030-01-08T11:00:00.000Z" }],
    ["zero-length", { startsAt: "2030-01-08T12:00:00.000Z", endsAt: "2030-01-08T12:00:00.000Z" }],
    // Mixed representations: endsAt 21:00+09:00 = 12:00Z, equal to
    // the Z-form startsAt instant, so the INSTANT comparison refuses it.
    [
      "mixed-offset zero-length",
      { startsAt: "2030-01-08T12:00:00Z", endsAt: "2030-01-08T21:00:00+09:00" },
    ],
  ])("one %s slot anywhere in the batch throws ZodError naming its index", (_label, bad) => {
    const input = { ...valid, slots: [...valid.slots, bad] };
    let thrown: unknown;
    try {
      refine(input);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ZodError);
    const issues = (thrown as ZodError).issues;
    expect(issues).toHaveLength(1);
    expect(issues[0]?.path).toEqual(["slots", 2, "endsAt"]);
    expect(issues[0]?.message).toBe("a slot must end after it starts");
  });
});

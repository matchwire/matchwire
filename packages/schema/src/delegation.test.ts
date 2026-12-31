import { describe, expect, it } from "vitest";
import { DELEGATION_VERBS, delegationVerbSchema } from "./delegation";

describe("candidate standing delegation vocabulary", () => {
  it("contains only the one thing a person can leave to matchwire — answering proposed slots", () => {
    expect(DELEGATION_VERBS).toEqual(["slots"]);
  });

  it("rejects the retired verbs: scout reply, apply, continue", () => {
    expect(delegationVerbSchema.safeParse("reply").success).toBe(false);
    expect(delegationVerbSchema.safeParse("apply").success).toBe(false);
    expect(delegationVerbSchema.safeParse("continue").success).toBe(false);
  });
});

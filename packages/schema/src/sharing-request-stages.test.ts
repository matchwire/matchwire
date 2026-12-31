import { describe, expect, it } from "vitest";
import { materialMilestoneSchema } from "./material-disclosure";
import {
  CONTACT_REQUEST_STAGES,
  NAME_REQUEST_STAGES,
  setSharingRequestStagesInputSchema,
  sharingRequestStageFor,
  sharingRequestStagesSchema,
} from "./sharing-request-stages";

describe("the stages an organization can set for its sharing requests", () => {
  it("offers every selection milestone for the name", () => {
    expect([...NAME_REQUEST_STAGES]).toEqual([...materialMilestoneSchema.options]);
  });

  it("offers only the stages before a confirmed interview for contact details", () => {
    expect([...CONTACT_REQUEST_STAGES]).toEqual(["match", "scheduling"]);
  });

  it("accepts null for either item and refuses a stage outside the item's list", () => {
    expect(sharingRequestStagesSchema.parse({ nameStage: null, contactStage: null })).toEqual({
      nameStage: null,
      contactStage: null,
    });
    expect(
      sharingRequestStagesSchema.safeParse({ nameStage: "interview_passed", contactStage: "match" })
        .success,
    ).toBe(true);
    expect(
      sharingRequestStagesSchema.safeParse({ nameStage: null, contactStage: "interview_passed" })
        .success,
    ).toBe(false);
    expect(
      sharingRequestStagesSchema.safeParse({ nameStage: "offered", contactStage: null }).success,
    ).toBe(false);
  });

  it("takes a change to one item and refuses an unknown key", () => {
    expect(setSharingRequestStagesInputSchema.parse({ contactStage: "match" })).toEqual({
      contactStage: "match",
    });
    expect(
      setSharingRequestStagesInputSchema.safeParse({ nameStage: null, required: true }).success,
    ).toBe(false);
  });

  it("gives the name its own stage and both contact channels the other", () => {
    const stages = { nameStage: "interview_passed", contactStage: "match" } as const;
    expect(sharingRequestStageFor(stages, "identity")).toBe("interview_passed");
    expect(sharingRequestStageFor(stages, "email")).toBe("match");
    expect(sharingRequestStageFor(stages, "phone")).toBe("match");
  });
});

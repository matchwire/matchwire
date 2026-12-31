import { describe, expect, it } from "vitest";
import { CANDIDATE_OR_ENGINE_VIEWER, jobOrganizationCondition } from "./job-visibility";

const organizationId = "00000000-0000-4000-8000-00000000a001";

describe("jobOrganizationCondition without an organization", () => {
  it("allows unrestricted candidate and engine calls but rejects staff without an organization", () => {
    // The candidate web faces state no organization at all: the market is one
    // shared pool (ADR-0070), so the seam's candidate arm composes nothing.
    expect(jobOrganizationCondition(CANDIDATE_OR_ENGINE_VIEWER, null)).toBeUndefined();
    // A staff read arriving without one is a wiring bug, never a wider read.
    expect(() => jobOrganizationCondition({ side: "staff", personId: null }, null)).toThrow(
      /must state its organization/,
    );
    expect(
      jobOrganizationCondition({ side: "staff", personId: null }, { organizationId }),
    ).toBeDefined();
  });
});

import { describe, expect, it } from "vitest";
import { isOnboardingAllowedPath, isStaffOnboardingAllowedPath } from "./shell.server";

describe("onboarding gates read a data request as its document", () => {
  it("candidate: `/profile.data` is `/profile`", () => {
    expect(isOnboardingAllowedPath("/profile")).toBe(true);
    expect(isOnboardingAllowedPath("/profile.data")).toBe(true);
    expect(isOnboardingAllowedPath("/conditions/next.data")).toBe(true);
    expect(isOnboardingAllowedPath("/settings.data")).toBe(false);
  });

  it("staff: `/org/ready.data` is `/org/ready`, `/org/_.data` is `/org/` and stays outside the allowlist", () => {
    expect(isStaffOnboardingAllowedPath("/org/ready.data", false)).toBe(true);
    expect(isStaffOnboardingAllowedPath("/company.data", true)).toBe(true);
    expect(isStaffOnboardingAllowedPath("/company.data", false)).toBe(false);
    expect(isStaffOnboardingAllowedPath("/org/_.data", true)).toBe(false);
    expect(isStaffOnboardingAllowedPath("/org/_.data", false)).toBe(false);
  });
});

import { CANDIDATE_PROFILE_VERSION } from "@matchwire/schema";
import { expect, it } from "vitest";
import { hasProfileBody } from "./anonymous-profile-return";

it("counts education alone but no empty arrays or preferences", () => {
  const preferences = {
    schemaVersion: CANDIDATE_PROFILE_VERSION,
    skills: [],
    desiredLocations: ["JP"],
  };
  expect(hasProfileBody(preferences)).toBe(false);
  expect(
    hasProfileBody({
      ...preferences,
      education: [{ institution: "School", provenance: "provided" }],
    }),
  ).toBe(true);
});

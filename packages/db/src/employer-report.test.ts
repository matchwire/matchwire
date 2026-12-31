import { JOB_POSTING_VERSION, type JobPosting } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { candidateConditionsForPosting } from "./employer-report";

describe("candidateConditionsForPosting axis mapping", () => {
  it("preferred-only skillRequirements state no skill condition at all", async () => {
    const posting: JobPosting = {
      schemaVersion: JOB_POSTING_VERSION,
      title: "x",
      description: "x",
      hiringOrganization: { name: "x" },
      skills: ["Ruby"],
      skillRequirements: [{ name: "Go", necessity: "preferred" }],
    };
    expect(candidateConditionsForPosting(posting).axes).toEqual([]);
  });
});

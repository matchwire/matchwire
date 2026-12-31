import { describe, expect, it } from "vitest";
import { z } from "zod";
import { expressInterestTool } from "./interest-tools";

const JOB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PERSON = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function refusalOf(kind: string): string {
  if (expressInterestTool.refineInput === undefined) {
    throw new Error("express_interest must declare refineInput");
  }
  try {
    expressInterestTool.refineInput({
      actorPersonId: PERSON,
      direction: "person_to_job",
      jobId: JOB,
      kind,
    } as never);
  } catch (error) {
    if (error instanceof z.ZodError) return error.issues.map((issue) => issue.message).join("\n");
    throw error;
  }
  throw new Error(`express_interest accepted kind ${kind}`);
}

describe("express_interest names the tool that owns a verb it refuses", () => {
  it("passed points at pass_match_card — the one door that passes a proposed job — and never at answer_proposal, which takes no job", () => {
    const message = refusalOf("passed");
    expect(message).toContain("pass_match_card");
    expect(message).not.toContain("answer_proposal");
  });

  it("offered points at propose_jobs", () => {
    expect(refusalOf("offered")).toContain("propose_jobs");
  });
});

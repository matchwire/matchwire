import { describe, expect, it } from "vitest";
import { CANDIDATE_DECISIONS_HREF } from "../lib/candidate-home";
import { applicationSeatHref } from "./application-detail";

describe("302 destination for /applications/:candidacyId", () => {
  it("links to an active job, agreement chat or candidate decisions as appropriate", () => {
    expect(applicationSeatHref({ jobId: "j", threadId: "t" })).toBe("/engagements/j");
    expect(applicationSeatHref({ jobId: null, threadId: "t" })).toBe("/conversations/t");
    expect(applicationSeatHref({ jobId: null, threadId: null })).toBe(CANDIDATE_DECISIONS_HREF);
  });
});

import { describe, expect, it, vi } from "vitest";
import { jobContinuationFor, jobIdFromReturnTo } from "./job-continuation.server";

// The route-side entry must answer a job-less returnTo without touching the
// database at all: a handle here is the escape this mock turns red.
vi.mock("@matchwire/db", () => ({
  getDb: vi.fn(() => {
    throw new Error("getDb must not be called for a returnTo naming no job");
  }),
  getPublicJobFace: vi.fn(),
}));

const JOB_ID = "00000000-0000-4000-8000-0000000000ab";

describe("jobIdFromReturnTo accepts only a single UUID segment under /search", () => {
  it("extracts the candidate job ID from /search/<uuid> with or without a query", () => {
    expect(jobIdFromReturnTo(`/search/${JOB_ID}`)).toBe(JOB_ID);
    expect(jobIdFromReturnTo(`/search/${JOB_ID}?tab=x`)).toBe(JOB_ID);
  });

  it("returns null for lists, deeper paths, invalid UUIDs, other route prefixes, public pages and null", () => {
    for (const returnTo of [
      "/search",
      "/search/",
      `/search/${JOB_ID}/x`,
      "/search/not-a-uuid",
      "/profile",
      `/public/jobs/${JOB_ID}`,
      "/decisions?tab=log",
      null,
    ]) {
      expect(jobIdFromReturnTo(returnTo), String(returnTo)).toBeNull();
    }
  });
});

describe("jobContinuationFor returns null without opening the database for non-job destinations", () => {
  it("skips getDb for /profile, /decisions?tab=log and null", async () => {
    for (const returnTo of ["/profile", "/decisions?tab=log", `/search/${JOB_ID}/x`, null]) {
      await expect(jobContinuationFor(returnTo), String(returnTo)).resolves.toBeNull();
    }
  });
});

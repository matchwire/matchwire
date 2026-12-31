import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("pools.server.ts import discipline", () => {
  it("pools.server.ts no longer imports the legacy full-organization list reads", () => {
    const source = readFileSync(new URL("./pools.server.ts", import.meta.url), "utf8");
    expect(source).not.toContain("listCandidateProfiles");
    // The selector replacement contains the old function name as a prefix, so
    // the word boundary avoids a false positive.
    expect(source).not.toMatch(/\blistJobPostings\b/);
  });
});

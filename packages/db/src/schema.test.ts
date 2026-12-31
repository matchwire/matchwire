import { describe, expect, it } from "vitest";
import { EMBEDDING_DIMENSIONS } from "./schema";

describe("EMBEDDING_DIMENSIONS", () => {
  it("is exported as the single repo-wide embedding width, 1536", () => {
    // The physical constraint lives in the frozen `chunks.embedding`
    // migration DDL (`vector(1536)`); this pins the exported constant to it.
    expect(EMBEDDING_DIMENSIONS).toBe(1536);
  });
});

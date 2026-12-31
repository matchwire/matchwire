import { describe, expect, it } from "vitest";
import { listPublicJobSitemapBoundaries, listPublicJobSitemapPage } from "./job-public-publication";

/** The database double has no method: a refusal moved behind a query fails another way. */
const untouchable = {} as never;

describe("sitemap set reads — boundary stability (AC3)", () => {
  it("a malformed key and a non-positive size are RangeErrors before any round-trip", async () => {
    for (const fromJobId of [
      "not-a-uuid",
      "",
      "' OR 1=1 --",
      "00000000-0000-4000-8000-00000000000",
    ]) {
      await expect(
        listPublicJobSitemapPage(untouchable, { fromJobId, limit: 2 }),
        fromJobId,
      ).rejects.toBeInstanceOf(RangeError);
    }
    for (const size of [0, -1, 1.5, Number.NaN]) {
      await expect(
        listPublicJobSitemapBoundaries(untouchable, { pageSize: size }),
      ).rejects.toBeInstanceOf(RangeError);
      await expect(
        listPublicJobSitemapPage(untouchable, {
          fromJobId: "00000000-0000-4000-8000-000000000000",
          limit: size,
        }),
      ).rejects.toBeInstanceOf(RangeError);
    }
  });
});

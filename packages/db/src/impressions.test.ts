import { describe, expect, it } from "vitest";
import { recordShownImpressions } from "./impressions";

/** The database double has no method: a failure that reached a query would say something else. */
const untouchable = {} as never;
const organizationId = "00000000-0000-4000-8000-00000000a001";

describe("recordShownImpressions shared shown-list log", () => {
  it("delegates to the injected writer seam — a failing writer rejects the call (exposure-or-fail)", async () => {
    await expect(
      recordShownImpressions(
        untouchable,
        { organizationId },
        {
          viewerToken: crypto.randomUUID(),
          itemKind: "job",
          surface: "web:job-browse",
          rankerVersion: "browse:published-recency:1",
          refs: [crypto.randomUUID()],
        },
        {
          recordImpressions: async () => {
            throw new Error("impressions unavailable");
          },
        },
      ),
    ).rejects.toThrow("impressions unavailable");
  });
});

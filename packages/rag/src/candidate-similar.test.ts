import { describe, expect, it } from "vitest";
import { similarCandidatesForViewer } from "./candidate-similar";

/** The database double has no method: a refusal moved behind a read fails another way. */
const untouchable = {} as never;
const organizationId = "00000000-0000-4000-8000-00000000a001";
const VIEWER = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";

describe("input guards", () => {
  it("rejects a non-positive limit before any read or write", async () => {
    await expect(
      similarCandidatesForViewer(
        untouchable,
        { organizationId },
        { personId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd", viewerToken: VIEWER, limit: 0 },
      ),
    ).rejects.toThrow(RangeError);
  });
});

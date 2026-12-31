import { describe, expect, it } from "vitest";
import { replaceMatchRankings } from "./match-rankings";

/** A database double with no method: a refusal moved behind a query fails another way. */
const untouchable = {} as never;

describe("replaceMatchRankings", () => {
  it("rejects a malformed sourceId before touching the database", async () => {
    await expect(
      replaceMatchRankings(untouchable, { direction: "person_to_job", sourceId: "nope" }, []),
    ).rejects.toThrow(RangeError);
  });
});

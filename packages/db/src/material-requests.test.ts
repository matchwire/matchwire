import { describe, expect, it } from "vitest";
import { InvalidCursorError } from "./candidate-profile";
import { listMaterialRequestsPage } from "./material-requests";

/** The database double has no method: a refusal moved behind a query fails another way. */
const untouchable = {} as never;

describe("listMaterialRequestsPage — the person-axis keyset page", () => {
  it("refuses a malformed cursor typed and an out-of-range limit as a RangeError", async () => {
    const viewer = { personId: "00000000-0000-4000-8000-00000000c001" };
    await expect(
      listMaterialRequestsPage(untouchable, viewer, { limit: 2, cursor: "not-a-cursor" }),
    ).rejects.toBeInstanceOf(InvalidCursorError);
    await expect(
      listMaterialRequestsPage(untouchable, viewer, { limit: 0 }),
    ).rejects.toBeInstanceOf(RangeError);
    await expect(
      listMaterialRequestsPage(untouchable, viewer, { limit: 51 }),
    ).rejects.toBeInstanceOf(RangeError);
  });
});

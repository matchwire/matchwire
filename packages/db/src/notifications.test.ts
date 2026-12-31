import { describe, expect, it } from "vitest";
import { InvalidCursorError } from "./candidate-profile";
import { listNotificationDeliveriesPage } from "./notifications";

/** The database double has no method: a refusal moved behind a query fails another way. */
const untouchable = {} as never;

describe("listNotificationDeliveriesPage", () => {
  it("a malformed cursor is an InvalidCursorError; out-of-range or non-integer limit is a RangeError", async () => {
    await expect(
      listNotificationDeliveriesPage(untouchable, { limit: 10, cursor: "garbage!!" }),
    ).rejects.toThrow(InvalidCursorError);
    // Structurally valid base64url JSON with a non-timestamp field still refuses.
    const bogus = Buffer.from(JSON.stringify({ occurredAt: "yesterday", id: "nope" })).toString(
      "base64url",
    );
    await expect(
      listNotificationDeliveriesPage(untouchable, { limit: 10, cursor: bogus }),
    ).rejects.toThrow(InvalidCursorError);
    for (const limit of [0, 101, 1.5]) {
      await expect(listNotificationDeliveriesPage(untouchable, { limit })).rejects.toThrow(
        RangeError,
      );
    }
  });

  it("the organization axis does not come without its reader", async () => {
    await expect(
      // @ts-expect-error — an employer-face read names the staff member it answers (ADR-0149).
      listNotificationDeliveriesPage(untouchable, {
        limit: 10,
        cursor: "garbage!!",
        organizationId: crypto.randomUUID(),
      }),
    ).rejects.toThrow(InvalidCursorError);
  });
});

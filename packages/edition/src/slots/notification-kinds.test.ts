import { describe, expect, it } from "vitest";
import { notificationKindBundleSlot } from "./notification-kinds";

describe("notificationKindBundleSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(notificationKindBundleSlot.id).toBe("notification-kinds");
    expect(notificationKindBundleSlot.key).toBe(
      Symbol.for("matchwire.edition.slot:notification-kinds"),
    );
  });
});

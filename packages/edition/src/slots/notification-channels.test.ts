import { describe, expect, it } from "vitest";
import { notificationChannelBundleSlot } from "./notification-channels";

describe("notificationChannelBundleSlot", () => {
  it("is a stable production slot: the id, and the Symbol.for key a separately bundled copy derives too", () => {
    expect(notificationChannelBundleSlot.id).toBe("notification-channels");
    expect(notificationChannelBundleSlot.key).toBe(
      Symbol.for("matchwire.edition.slot:notification-channels"),
    );
  });
});

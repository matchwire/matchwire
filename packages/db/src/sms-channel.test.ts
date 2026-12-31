import { describe, expect, it } from "vitest";
import { reminderWindowLabelOf } from "./sms-channel";

describe("reminderWindowLabelOf", () => {
  it("reads the window label off the reminder dedupe key and fails closed elsewhere", () => {
    expect(reminderWindowLabelOf(`interview_reminder:${crypto.randomUUID()}:1h`)).toBe("1h");
    expect(reminderWindowLabelOf(`interview_reminder:${crypto.randomUUID()}:24h`)).toBe("24h");
    expect(reminderWindowLabelOf("two:parts")).toBeNull();
    expect(reminderWindowLabelOf(`interview_reminder:${crypto.randomUUID()}:`)).toBeNull();
    expect(reminderWindowLabelOf(null)).toBeNull();
    expect(reminderWindowLabelOf(undefined)).toBeNull();
  });
});

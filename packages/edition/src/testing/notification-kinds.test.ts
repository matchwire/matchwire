import { describe, expect, it } from "vitest";
import type { NotificationKindContribution } from "../slots/notification-kinds";
import { oneNotificationKind } from "../testing";

describe("oneNotificationKind", () => {
  it("is the announcement test_ee_kind about a job, named in each language it was given, and nothing else", () => {
    expect(oneNotificationKind(["en", "ja"])).toStrictEqual({
      kind: "test_ee_kind",
      workClass: "announcement",
      subjectKind: "job",
      description: "a kind the test EE module added, about one job.",
      displayName: { en: "test-ee kind (en)", ja: "test-ee kind (ja)" },
    });
  });

  it("returns new plain objects on every call", () => {
    const one = oneNotificationKind(["en"]);
    const other = oneNotificationKind(["en"]);
    expect(one).not.toBe(other);
    expect(one.displayName).not.toBe(other.displayName);
    expect(Object.getPrototypeOf(one)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(one.displayName)).toBe(Object.prototype);
  });

  it("is an entry of the kind's item type, and takes a subject kind of its own with a spread", () => {
    const entry: NotificationKindContribution = oneNotificationKind(["en"]);
    const aboutItsOwn: NotificationKindContribution = {
      ...entry,
      subjectKind: "test_ee_record",
      subjectDescription: "a record the test EE module added.",
    };
    expect(aboutItsOwn.subjectKind).toBe("test_ee_record");
    expect(entry).not.toHaveProperty("subjectDescription");
  });
});

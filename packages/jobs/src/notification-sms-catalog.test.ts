import { SUPPORTED_LOCALES } from "@matchwire/schema";
import { describe, expect, it } from "vitest";
import { formatInterviewStartTime } from "./notification-mail-catalog";
import { interviewReminderSms } from "./notification-sms-catalog";

describe("interviewReminderSms", () => {
  // A realistic worst-case display string: long month name, weekday, zone.
  const startsAt = new Date("2026-09-30T05:00:00.000Z");

  it("renders every supported locale with the start time in place", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", locale);
      const body = interviewReminderSms(formatted, locale);
      expect(body, locale).toContain(formatted);
      expect(body, locale).toContain("matchwire");
    }
  });

  it("keeps the Japanese body inside one UCS-2 segment (70 characters)", () => {
    const formatted = formatInterviewStartTime(startsAt, "Asia/Tokyo", "ja");
    const body = interviewReminderSms(formatted, "ja");
    expect([...body].length).toBeLessThanOrEqual(70);
  });

  it("carries no URL and no preference line — one glanceable sentence", () => {
    for (const locale of SUPPORTED_LOCALES) {
      const body = interviewReminderSms(formatInterviewStartTime(startsAt, null, locale), locale);
      expect(body, locale).not.toMatch(/https?:\/\//);
      expect(body, locale).not.toContain("\n");
    }
  });
});

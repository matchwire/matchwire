import { createTransport } from "nodemailer";
import { describe, expect, it } from "vitest";
import type { MailIcalEvent, SendNotificationMail } from "./deliver-email";
import { interviewScheduleConfirmedMail, notificationMailFor } from "./notification-mail-catalog";

/**
 * MIME composition pin: the delivery seam hands nodemailer `text` + `html`
 * (+ `icalEvent` on schedule mails), and the wire message must carry ALL the
 * parts — a text-only or html-only regression would otherwise pass every
 * content test silently. The stream transport renders the real MIME without
 * a network.
 */

async function composeRaw(mail: Parameters<SendNotificationMail>[0]): Promise<string> {
  const transporter = createTransport({ streamTransport: true, buffer: true, newline: "\r\n" });
  const info = (await transporter.sendMail(mail)) as unknown as { message: Buffer };
  return info.message.toString("utf8");
}

/** Quoted-printable soft line breaks removed, so content asserts verbatim. */
function unwrapQp(raw: string): string {
  return raw.replaceAll("=\r\n", "").replaceAll("=\n", "");
}

const ICS_FIXTURE = [
  "BEGIN:VCALENDAR",
  "VERSION:2.0",
  "METHOD:PUBLISH",
  "BEGIN:VEVENT",
  "UID:slot-fixture",
  "DTSTAMP:20260801T000000Z",
  "DTSTART:20260901T010000Z",
  "DTEND:20260901T020000Z",
  "SUMMARY:Interview",
  "END:VEVENT",
  "END:VCALENDAR",
].join("\r\n");

const ICAL_EVENT: MailIcalEvent = {
  method: "PUBLISH",
  filename: "invite.ics",
  content: ICS_FIXTURE,
};

describe("multipart MIME composition through nodemailer", () => {
  it("a plain notification mail goes out as text + html alternatives", async () => {
    const content = notificationMailFor("mutual_interest", {
      locale: "en",
      webUrl: "https://app.example.com",
    });
    const raw = await composeRaw({
      from: "no-reply@example.com",
      to: "person@example.com",
      subject: content.subject,
      text: content.text,
      html: content.html,
    });
    expect(raw).toContain("Content-Type: multipart/alternative");
    expect(raw).toContain("Content-Type: text/plain");
    expect(raw).toContain("Content-Type: text/html");
    const unwrapped = unwrapQp(raw);
    // The text part rides verbatim; the html part is present and non-trivial.
    expect(unwrapped).toContain("You and a company are both interested.");
    expect(unwrapped).toContain("<!doctype html>");
  });

  it("a schedule mail with an ICS carries text, html, AND calendar parts", async () => {
    const content = interviewScheduleConfirmedMail("September 1, 2026", {
      locale: "en",
      webUrl: "https://app.example.com",
    });
    const raw = await composeRaw({
      from: "no-reply@example.com",
      to: "person@example.com",
      subject: content.subject,
      text: content.text,
      html: content.html,
      icalEvent: ICAL_EVENT,
    });
    expect(raw).toContain("Content-Type: text/plain");
    expect(raw).toContain("Content-Type: text/html");
    expect(raw).toContain("method=PUBLISH");
    expect(raw).toMatch(/Content-Type: text\/calendar/i);
    expect(unwrapQp(raw)).toContain("BEGIN:VCALENDAR");
  });

  it("a REQUEST invitation rides the wire as text/calendar; method=REQUEST", async () => {
    const content = interviewScheduleConfirmedMail("September 1, 2026", {
      locale: "en",
      webUrl: "https://app.example.com",
    });
    const raw = await composeRaw({
      from: "no-reply@example.com",
      to: "person@example.com",
      subject: content.subject,
      text: content.text,
      html: content.html,
      icalEvent: {
        ...ICAL_EVENT,
        method: "REQUEST",
        content: ICS_FIXTURE.replace("METHOD:PUBLISH", "METHOD:REQUEST"),
      },
    });
    expect(raw).toContain("method=REQUEST");
    expect(raw).toMatch(/Content-Type: text\/calendar/i);
    expect(unwrapQp(raw)).toContain("METHOD:REQUEST");
  });
});

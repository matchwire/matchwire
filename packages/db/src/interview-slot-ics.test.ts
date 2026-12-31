import { describe, expect, it } from "vitest";
import {
  buildInterviewSlotIcs,
  escapeIcsText,
  formatIcsUtc,
  INTERVIEW_SLOT_ICS_FILENAME,
  type InterviewSlotIcsInput,
  type InterviewSlotIcsInvite,
  interviewSlotIcsUid,
} from "./interview-slot-ics";

/**
 * The pure ICS core is byte-deterministic, RFC 5545-shaped,
 * environment-TZ-independent, and discloses nothing beyond what the caller
 * passed. No DB, no locale — display strings arrive pre-localized. The
 * `request`/`cancel` invitation pair carries the iMIP ORGANIZER/ATTENDEE
 * roles; `publish` (the download face) stays invite-free by construction.
 */

const SLOT_ID = "5aee35b8-93a4-4a44-90fc-6ab0c5a05c68";

const INVITE: InterviewSlotIcsInvite = {
  organizerEmail: "noreply@example.com",
  organizerName: "matchwire",
  attendeeEmail: "candidate@example.com",
};

const confirmedInput: InterviewSlotIcsInput = {
  slotId: SLOT_ID,
  // Deliberately non-UTC instants (constructed from an offset string): the
  // output must be the UTC projection regardless of the process TZ.
  startsAt: new Date("2026-08-01T19:00:00+09:00"),
  endsAt: new Date("2026-08-01T20:00:00+09:00"),
  summary: "Interview at matchwire — Founding Engineer",
  description: "Confirm your appointment on matchwire.\nhttps://example.test/engagements/j1",
  url: "https://example.test/engagements/j1",
  method: "publish",
  dtstamp: new Date("2026-07-26T12:34:56.789Z"),
};

const unfold = (ics: string) => ics.replaceAll("\r\n ", "");
const linesOf = (ics: string) =>
  unfold(ics)
    .split("\r\n")
    .filter((line) => line !== "");

describe("buildInterviewSlotIcs — confirmed (AC1)", () => {
  const ics = buildInterviewSlotIcs(confirmedInput);

  it("emits CRLF-only line endings with a trailing CRLF", () => {
    expect(ics.endsWith("\r\n")).toBe(true);
    expect(ics.replaceAll("\r\n", "")).not.toContain("\n");
    expect(ics.replaceAll("\r\n", "")).not.toContain("\r");
  });

  it("folds every physical line to at most 75 octets", () => {
    const encoder = new TextEncoder();
    for (const line of ics.split("\r\n")) {
      expect(encoder.encode(line).byteLength).toBeLessThanOrEqual(75);
    }
    // The long description actually exercised folding.
    expect(ics).toContain("\r\n ");
  });

  it("never splits a multi-byte character across a fold", () => {
    // Re-decoding the unfolded text must reproduce the input strings intact.
    expect(unfold(ics)).toContain("SUMMARY:Interview at matchwire — Founding Engineer");
  });

  it("carries the RFC 5545 confirmation envelope", () => {
    const lines = linesOf(ics);
    expect(lines[0]).toBe("BEGIN:VCALENDAR");
    expect(lines.at(-1)).toBe("END:VCALENDAR");
    expect(lines).toContain("VERSION:2.0");
    expect(lines).toContain("PRODID:-//matchwire//interview-slot//EN");
    expect(lines).toContain("METHOD:PUBLISH");
    expect(lines).toContain("STATUS:CONFIRMED");
    expect(lines).toContain("SEQUENCE:0");
    expect(lines.filter((line) => line === "BEGIN:VEVENT")).toHaveLength(1);
  });

  it("emits DTSTART/DTEND as exact UTC Z strings — environment-TZ-independent", () => {
    const lines = linesOf(ics);
    expect(lines).toContain("DTSTART:20260801T100000Z");
    expect(lines).toContain("DTEND:20260801T110000Z");
    // No floating time, no TZID reference anywhere (spec D1).
    expect(ics).not.toContain("TZID");
    expect(ics).not.toContain("VTIMEZONE");
  });

  it("is byte-deterministic with DTSTAMP = confirmedAt (subsecond truncated)", () => {
    expect(linesOf(ics)).toContain("DTSTAMP:20260726T123456Z");
    expect(buildInterviewSlotIcs(confirmedInput)).toBe(ics);
  });

  it("exposes the stable UID and filename constants", () => {
    expect(interviewSlotIcsUid(SLOT_ID)).toBe(`mw-slot-${SLOT_ID}@matchwire`);
    expect(linesOf(ics)).toContain(`UID:mw-slot-${SLOT_ID}@matchwire`);
    expect(INTERVIEW_SLOT_ICS_FILENAME).toBe("matchwire-interview.ics");
  });
});

describe("buildInterviewSlotIcs — request invitation", () => {
  const requested = buildInterviewSlotIcs({ ...confirmedInput, method: "request", invite: INVITE });

  it("carries METHOD:REQUEST with the confirmation envelope (STATUS:CONFIRMED, SEQUENCE:0)", () => {
    const lines = linesOf(requested);
    expect(lines).toContain("METHOD:REQUEST");
    expect(lines).toContain("STATUS:CONFIRMED");
    expect(lines).toContain("SEQUENCE:0");
    expect(lines).toContain(`UID:mw-slot-${SLOT_ID}@matchwire`);
  });

  it("emits the ORGANIZER with a quoted CN and the RSVP-able recipient ATTENDEE", () => {
    const lines = linesOf(requested);
    expect(lines).toContain('ORGANIZER;CN="matchwire":mailto:noreply@example.com');
    expect(lines).toContain(
      "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:candidate@example.com",
    );
  });

  it("omits the CN parameter entirely when the organizer has no display name", () => {
    const bare = buildInterviewSlotIcs({
      ...confirmedInput,
      method: "request",
      invite: { ...INVITE, organizerName: null },
    });
    expect(linesOf(bare)).toContain("ORGANIZER:mailto:noreply@example.com");
    expect(bare).not.toContain("CN=");
  });

  it("always DQUOTE-quotes the CN value and strips embedded DQUOTEs", () => {
    const tricky = buildInterviewSlotIcs({
      ...confirmedInput,
      method: "request",
      invite: { ...INVITE, organizerName: 'match "wire"; K.K.,' },
    });
    expect(linesOf(tricky)).toContain(
      'ORGANIZER;CN="match wire; K.K.,":mailto:noreply@example.com',
    );
  });
});

describe("buildInterviewSlotIcs — cancel (AC2)", () => {
  const cancelled = buildInterviewSlotIcs({
    ...confirmedInput,
    method: "cancel",
    invite: INVITE,
    dtstamp: new Date("2026-07-27T01:02:03Z"),
  });

  it("shares the confirmation's UID with the CANCEL envelope and SEQUENCE:1", () => {
    const lines = linesOf(cancelled);
    expect(lines).toContain(`UID:mw-slot-${SLOT_ID}@matchwire`);
    expect(lines).toContain("METHOD:CANCEL");
    expect(lines).toContain("STATUS:CANCELLED");
    expect(lines).toContain("SEQUENCE:1");
    expect(lines).toContain("DTSTAMP:20260727T010203Z");
  });

  it("carries the same-form ORGANIZER and the bare ATTENDEE for retraction matching", () => {
    const lines = linesOf(cancelled);
    expect(lines).toContain('ORGANIZER;CN="matchwire":mailto:noreply@example.com');
    expect(lines).toContain("ATTENDEE:mailto:candidate@example.com");
    // The reply-soliciting parameters belong to the REQUEST alone.
    expect(cancelled).not.toContain("RSVP=");
    expect(cancelled).not.toContain("PARTSTAT=");
  });
});

describe("buildInterviewSlotIcs — boundaries and disclosure (AC3)", () => {
  it("omits DTEND when endsAt is null and emits it when present", () => {
    const open = buildInterviewSlotIcs({ ...confirmedInput, endsAt: null });
    expect(open).not.toContain("DTEND");
    expect(buildInterviewSlotIcs(confirmedInput)).toContain("DTEND:20260801T110000Z");
  });

  it("omits the URL property when the caller has no link", () => {
    const noUrl = buildInterviewSlotIcs({ ...confirmedInput, url: null, description: "Details" });
    expect(noUrl).not.toContain("URL:");
  });

  it("escapes TEXT values (backslash, semicolon, comma, newline)", () => {
    const tricky = buildInterviewSlotIcs({
      ...confirmedInput,
      summary: `${String.raw`a\b;c,d`}\ne`,
      description: "one\r\ntwo",
      url: null,
    });
    expect(unfold(tricky)).toContain(String.raw`SUMMARY:a\\b\;c\,d\ne`);
    expect(unfold(tricky)).toContain(String.raw`DESCRIPTION:one\ntwo`);
  });

  it("publish carries ONLY the caller-passed facts — no emails, no availability (AC3)", () => {
    // Structural: every content line is from the fixed property set.
    const properties = linesOf(buildInterviewSlotIcs(confirmedInput)).map(
      (line) => line.split(/[:;]/)[0],
    );
    expect(new Set(properties)).toEqual(
      new Set([
        "BEGIN",
        "END",
        "VERSION",
        "PRODID",
        "METHOD",
        "UID",
        "SEQUENCE",
        "DTSTAMP",
        "DTSTART",
        "DTEND",
        "SUMMARY",
        "DESCRIPTION",
        "URL",
        "STATUS",
      ]),
    );
    // iTIP roles belong to the mail-face invitation pair alone; the type
    // already forbids invite material here — this pins the emitted bytes.
    expect(buildInterviewSlotIcs(confirmedInput)).not.toContain("ATTENDEE");
    expect(buildInterviewSlotIcs(confirmedInput)).not.toContain("ORGANIZER");
  });

  it("folds long organizer/attendee lines to at most 75 octets intact (AC4)", () => {
    const longInvite: InterviewSlotIcsInvite = {
      organizerEmail: `organizer-${"o".repeat(60)}@really-long-domain.example.com`,
      organizerName: "matchwire scheduling and interview coordination service organizer",
      attendeeEmail: `attendee-${"a".repeat(60)}@really-long-domain.example.com`,
    };
    const encoder = new TextEncoder();
    const ics = buildInterviewSlotIcs({ ...confirmedInput, method: "request", invite: longInvite });
    for (const line of ics.split("\r\n")) {
      expect(encoder.encode(line).byteLength).toBeLessThanOrEqual(75);
    }
    // Unfolding reproduces the full role lines byte-for-byte.
    expect(unfold(ics)).toContain(
      `ORGANIZER;CN="${longInvite.organizerName}":mailto:${longInvite.organizerEmail}`,
    );
    expect(unfold(ics)).toContain(
      `ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:${longInvite.attendeeEmail}`,
    );
  });
});

describe("escapeIcsText / formatIcsUtc", () => {
  it("escapes each special independently", () => {
    expect(escapeIcsText("a;b")).toBe(String.raw`a\;b`);
    expect(escapeIcsText("a,b")).toBe(String.raw`a\,b`);
    expect(escapeIcsText("a\\b")).toBe(String.raw`a\\b`);
    expect(escapeIcsText("a\nb")).toBe(String.raw`a\nb`);
  });

  it("formats an instant as second-precision UTC", () => {
    expect(formatIcsUtc(new Date("2026-01-02T03:04:05.999Z"))).toBe("20260102T030405Z");
  });
});

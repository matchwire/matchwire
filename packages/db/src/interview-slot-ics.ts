/**
 * RFC 5545 iCalendar rendering for ONE confirmed interview slot —
 * the shared pure core under both distribution faces (the confirmation
 * mail's attachment in `@matchwire/jobs` and the web download route). No DB,
 * no locale resolution: the caller passes ALREADY-LOCALIZED display strings
 * (summary/description) and the room link, so the ICS vocabulary can never
 * drift from the surface that serves it.
 *
 * Time representation: DTSTART/DTEND/DTSTAMP are emitted as
 * explicit UTC (`Z` suffix) — never floating local time, never a TZID
 * reference (which would require shipping VTIMEZONE definitions). Clients
 * convert to the viewer's zone; the bytes are environment-independent and
 * snapshot-testable.
 *
 * Cancellation shares the SAME UID with a higher SEQUENCE, so an import of
 * the CANCEL object supersedes the previously imported confirmation. The
 * slot state machine is one-way (confirmed → cancelled, at most once), so
 * the static 0/1 sequence pair is exact — nothing needs storing.
 *
 * Methods split by distribution face: `publish` is the download face's
 * file-import object (no iTIP roles); `request`/`cancel` are the mail face's
 * iMIP invitation pair, which RFC 5546 requires to carry ORGANIZER (and the
 * ATTENDEE the message addresses) for clients to auto-add and later retract
 * the same event. The type forbids invite material on `publish`, keeping the
 * download bytes invite-free by construction.
 */

export const INTERVIEW_SLOT_ICS_FILENAME = "matchwire-interview.ics";

/** The deterministic per-slot UID — identical bytes on mail and download. */
export function interviewSlotIcsUid(slotId: string): string {
  return `mw-slot-${slotId}@matchwire`;
}

/** The iMIP role material a `request`/`cancel` object carries. */
export interface InterviewSlotIcsInvite {
  /** ORGANIZER mailto — the sending address (must match the SMTP From). */
  organizerEmail: string;
  /** ORGANIZER display name (CN); null omits the CN parameter entirely. */
  organizerName: string | null;
  /** ATTENDEE mailto — the message's own recipient, no one else. */
  attendeeEmail: string;
}

interface InterviewSlotIcsBase {
  /** `interview_slots.id` — the UID key. */
  slotId: string;
  startsAt: Date;
  /** NULL emits no DTEND (a point event) — no default duration is invented. */
  endsAt: Date | null;
  /** Localized SUMMARY text (the caller owns locale + lane vocabulary). */
  summary: string;
  /** Localized DESCRIPTION text; the caller appends the room link when it has one. */
  description: string;
  /** Absolute room link for the URL property, or null to omit it. */
  url: string | null;
  /** The byte-deterministic DTSTAMP instant (see `method`). */
  dtstamp: Date;
}

/**
 * `publish` = METHOD:PUBLISH / STATUS:CONFIRMED / SEQUENCE:0 with
 * DTSTAMP = `confirmedAt` and NO invite material; `request` = the same
 * confirmation as a METHOD:REQUEST invitation with ORGANIZER/ATTENDEE;
 * `cancel` = METHOD:CANCEL / STATUS:CANCELLED / SEQUENCE:1 with
 * DTSTAMP = `cancelledAt ?? updatedAt`, carrying the same ORGANIZER (and the
 * bare ATTENDEE) so clients match and retract the REQUEST-imported event.
 */
export type InterviewSlotIcsInput = InterviewSlotIcsBase &
  (
    | { method: "publish"; invite?: undefined }
    | { method: "request" | "cancel"; invite: InterviewSlotIcsInvite }
  );

const CRLF = "\r\n";
/** RFC 5545 §3.1: a content line is at most 75 octets, excluding CRLF. */
const MAX_LINE_OCTETS = 75;

const encoder = new TextEncoder();

/** RFC 5545 §3.3.11 TEXT escaping: backslash, semicolon, comma, newline. */
export function escapeIcsText(value: string): string {
  return value
    .replaceAll("\\", "\\\\")
    .replaceAll(";", "\\;")
    .replaceAll(",", "\\,")
    .replace(/\r\n|\r|\n/g, "\\n");
}

/** `YYYYMMDDTHHMMSSZ` — explicit UTC, second precision. */
export function formatIcsUtc(instant: Date): string {
  return instant
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}Z$/, "Z");
}

/**
 * Fold one content line to 75-octet segments (octets, not code points — the
 * limit is byte-measured, and a multi-byte character never splits).
 * Continuation lines start with a single space that counts toward their
 * budget.
 */
function foldIcsLine(line: string): string[] {
  const folded: string[] = [];
  let segment = "";
  let segmentOctets = 0;
  // The first line owns the full budget; continuations spend one on the space.
  let budget = MAX_LINE_OCTETS;
  for (const char of line) {
    const charOctets = encoder.encode(char).byteLength;
    if (segmentOctets + charOctets > budget) {
      folded.push(segment);
      segment = ` ${char}`;
      segmentOctets = 1 + charOctets;
      budget = MAX_LINE_OCTETS;
      continue;
    }
    segment += char;
    segmentOctets += charOctets;
  }
  folded.push(segment);
  return folded;
}

const METHOD_TOKEN = { publish: "PUBLISH", request: "REQUEST", cancel: "CANCEL" } as const;

/**
 * The CN value rides always DQUOTE-quoted (a RFC 5545 param value cannot
 * carry COLON/SEMICOLON/COMMA unquoted), and DQUOTE itself — unrepresentable
 * inside a quoted param value — is dropped.
 */
function organizerIcsLine(invite: InterviewSlotIcsInvite): string {
  const cn =
    invite.organizerName === null ? "" : `;CN="${invite.organizerName.replaceAll('"', "")}"`;
  return `ORGANIZER${cn}:mailto:${invite.organizerEmail}`;
}

function attendeeIcsLine(invite: InterviewSlotIcsInvite, method: "request" | "cancel"): string {
  // RSVP=TRUE is the standard invitation shape clients render as a card; the
  // iMIP REPLY it invites lands in the From mailbox and is deliberately
  // unread — attendance truth lives in the product's confirmed state.
  const params =
    method === "request" ? ";ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE" : "";
  return `ATTENDEE${params}:mailto:${invite.attendeeEmail}`;
}

/** Render the full iCalendar object (CRLF-joined, trailing CRLF included). */
export function buildInterviewSlotIcs(input: InterviewSlotIcsInput): string {
  const cancel = input.method === "cancel";
  const inviteLines =
    input.method === "publish"
      ? []
      : [organizerIcsLine(input.invite), attendeeIcsLine(input.invite, input.method)];
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//matchwire//interview-slot//EN",
    `METHOD:${METHOD_TOKEN[input.method]}`,
    "BEGIN:VEVENT",
    `UID:${interviewSlotIcsUid(input.slotId)}`,
    `SEQUENCE:${cancel ? 1 : 0}`,
    `DTSTAMP:${formatIcsUtc(input.dtstamp)}`,
    `DTSTART:${formatIcsUtc(input.startsAt)}`,
    ...(input.endsAt === null ? [] : [`DTEND:${formatIcsUtc(input.endsAt)}`]),
    `SUMMARY:${escapeIcsText(input.summary)}`,
    `DESCRIPTION:${escapeIcsText(input.description)}`,
    ...(input.url === null ? [] : [`URL:${input.url}`]),
    ...inviteLines,
    `STATUS:${cancel ? "CANCELLED" : "CONFIRMED"}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.flatMap(foldIcsLine).join(CRLF)}${CRLF}`;
}

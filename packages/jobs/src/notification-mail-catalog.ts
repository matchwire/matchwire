import { renderMailHtml, toSingleLine } from "@matchwire/mail";
import {
  DEFAULT_LOCALE,
  formatJobContactText,
  publicWebOrigin,
  type JobContact,
  type NotificationKindSend,
  type StaffNotificationRecipientKind,
  type SupportedLocale,
  supportedLocaleSchema,
} from "@matchwire/schema";
import IntlMessageFormat from "intl-messageformat";
import {
  type CandidateNotificationMailKind,
  NOTIFICATION_LANDING_FALLBACKS,
  notificationLandingFallbackFor,
} from "./notification-landing";
import { notifications as translations } from "./notification-locales";

/**
 * Jobs-owned outbound notification catalog. Content is rendered at
 * send time from the recipient's latest person setting; nothing here is ever
 * stored on a delivery row or queue payload (ADR-0068). Two voices, one
 * grammar (ADR-0164): the candidate catalog speaks to the person in
 * selection, the staff catalog to the hiring side — a shared kind
 * carries SEPARATE entries because the candidate wording ("your selection")
 * would be dishonest to a staff reader.
 */

export interface NotificationMailContent {
  subject: string;
  text: string;
  /** Lightweight HTML part derived from `text`; sent as multipart. */
  html: string;
}

export interface NotificationMailOptions {
  locale?: SupportedLocale;
  webUrl?: string;
  /**
   * The resolved direct landing (`resolveNotificationLanding`) the link line
   * carries. Unset falls to the kind's static fallback — a link is always a
   * valid path (ADR-0147).
   */
  landingPath?: string;
  /**
   * Optional schema.org object the HTML part embeds as `application/ld+json`
   * ({@link renderMailHtml}); only the schedule mails pass one.
   */
  jsonLd?: Record<string, unknown>;
}

/** What a mail to staff can say beyond {@link NotificationMailOptions}. */
export interface StaffNotificationMailOptions extends NotificationMailOptions {
  /**
   * The organization the notice is about, for a reader with a seat at another
   * one too: the first line names it, and a line above the link says which
   * address to log in with. Unset says neither.
   */
  organizationName?: string;
}

const SIGNATURE = "matchwire";

interface CatalogEntry {
  subject: string;
  body: string;
}

/**
 * The candidate voice's one-entry kinds. `candidacy_stage_changed` is
 * deliberately absent: its external copy is arm-split (offered/declined —
 * {@link candidacyStageChangedMail}), and announcement arms never reach the
 * external channels at all (ADR-0147).
 */
type LocaleCatalog = Record<
  Exclude<CandidateNotificationMailKind, "candidacy_stage_changed">,
  CatalogEntry
>;

/**
 * The staff voice: every kind a staff reader can receive on
 * email/push — the preference rows plus the folded kinds that reach staff.
 * The shared kinds carry their OWN entries (never the candidate wording).
 * Same grammar as the candidate catalog: the subject carries the
 * errand, no company/person names, one link, the preference line. The company's
 * own name is a line of its own, added around an entry and never inside it
 * ({@link StaffNotificationMailOptions}).
 */
type StaffLocaleCatalog = Record<StaffNotificationRecipientKind, CatalogEntry>;
const notifications: Record<
  SupportedLocale,
  {
    candidate: LocaleCatalog;
    staff: StaffLocaleCatalog;
    stage: Record<CandidacyStageExternalArm, CatalogEntry>;
    start: string;
    contact: string;
    preference: string;
    calendar: {
      summaryInterviewJob: string;
      summaryInterviewAgreedTerms: string;
      description: string;
      descriptionCancelled: string;
    };
    cancelled: { candidate: string; staff: string };
    availability: string;
    company: string;
    companyLogin: string;
  }
> = translations;

/**
 * The `candidacy_stage_changed` arms that reach email/push — exactly the
 * non-announcement arms of the ADR-0147 canon (pinned by test). Each arm
 * speaks its own language: an offer asks a decision, a decline states the
 * outcome respectfully — the retired all-arm "moved forward" copy misled on
 * declines.
 */
export const EXTERNAL_STAGE_ARMS = ["offered", "declined"] as const;
export type CandidacyStageExternalArm = (typeof EXTERNAL_STAGE_ARMS)[number];

function dayOfContactLine(locale: SupportedLocale, contact: JobContact): string {
  return formatLine(notifications[locale].contact, locale, {
    contact: formatJobContactText(contact),
  });
}

/**
 * Format one catalog message with every string value folded to one line
 * first (ADR-0164): a value another person wrote (a name, a note, a contact)
 * stays inside the line the catalog put it in. Numbers pass through to the
 * ICU plurals. The line breaks between lines are joined after formatting, so
 * they are never folded.
 */
function formatLine(
  message: string,
  locale: SupportedLocale,
  values: Record<string, number | string> = {},
): string {
  const folded = Object.fromEntries(
    Object.entries(values).map(([key, value]) => [
      key,
      typeof value === "string" ? toSingleLine(value) : value,
    ]),
  );
  return String(new IntlMessageFormat(message, locale).format(folded));
}

/** Unsupported out-of-band DB values fail closed to the product default. */
export function resolveNotificationLocale(value: unknown): SupportedLocale {
  const parsed = supportedLocaleSchema.safeParse(value);
  return parsed.success ? parsed.data : DEFAULT_LOCALE;
}

/** The candidate link line's path: the resolved direct landing, else the kind's fallback. */
function landingPathOf(
  kind: CandidateNotificationMailKind,
  options: NotificationMailOptions,
): string {
  return options.landingPath ?? NOTIFICATION_LANDING_FALLBACKS[kind];
}

/** The staff link line's path: the resolved direct landing, else the ROW's fallback. */
function staffLandingPathOf(
  kind: StaffNotificationRecipientKind,
  options: NotificationMailOptions,
): string {
  return options.landingPath ?? notificationLandingFallbackFor(kind, "staff");
}

function assemble(
  entry: CatalogEntry,
  landingPath: string,
  locale: SupportedLocale,
  options: StaffNotificationMailOptions,
  values: Record<string, number | string> = {},
  detail?: string,
): NotificationMailContent {
  return assembleLines(
    {
      subject: formatLine(entry.subject, locale, values),
      body: formatLine(entry.body, locale, values),
    },
    landingPath,
    locale,
    options,
    notifications[locale].preference,
    detail,
  );
}

/** How much of a company's name a push prints: a name has no limit of its own, a push does. */
const PUSH_COMPANY_NAME_LENGTH = 40;

/** The line that names the company in a staff notice. */
function companyLine(organizationName: string, locale: SupportedLocale): string {
  return formatLine(notifications[locale].company, locale, { organizationName });
}

/** {@link companyLine} for a push, with a long name cut. */
export function pushCompanyLine(organizationName: string, locale: SupportedLocale): string {
  const characters = Array.from(toSingleLine(organizationName));
  return companyLine(
    characters.length > PUSH_COMPANY_NAME_LENGTH
      ? `${characters.slice(0, PUSH_COMPANY_NAME_LENGTH - 1).join("")}…`
      : organizationName,
    locale,
  );
}

/** Put finished lines in the one order every notification mail has. */
function assembleLines(
  { subject, body }: CatalogEntry,
  landingPath: string,
  locale: SupportedLocale,
  options: StaffNotificationMailOptions,
  howToStop: string,
  detail?: string,
): NotificationMailContent {
  const { organizationName } = options;
  const lines = organizationName === undefined ? [] : [companyLine(organizationName, locale), ""];
  lines.push(body);
  if (detail !== undefined) {
    lines.push("", detail);
  }
  const origin = publicWebOrigin(options.webUrl);
  // The link line is the only line the HTML part may turn into its button.
  const actionUrl = origin === undefined ? undefined : origin + landingPath;
  if (actionUrl !== undefined) {
    if (organizationName !== undefined) {
      lines.push("", notifications[locale].companyLogin);
    }
    lines.push("", actionUrl);
  }
  lines.push("", howToStop);
  lines.push("", "--", SIGNATURE);
  const text = lines.join("\n");
  return {
    subject,
    text,
    html: renderMailHtml({ text, locale, actionUrl, jsonLd: options.jsonLd }),
  };
}

/** Render one candidate immediate-kind notification; message_received is digest-only. */
export function notificationMailFor(
  kind: CandidateNotificationMailKind,
  options: NotificationMailOptions = {},
): NotificationMailContent {
  if (kind === "message_received") {
    throw new RangeError("message_received has no immediate mail; the digest owns it");
  }
  if (kind === "candidacy_stage_changed") {
    throw new RangeError(
      "candidacy_stage_changed mail is arm-split; render via candidacyStageChangedMail",
    );
  }
  if (kind === "proposal_received") {
    // The generic reach signal reads as one proposal; the dispatchers re-count
    // the batch at send time through proposalMail.
    return proposalMail(1, options);
  }
  const locale = options.locale ?? DEFAULT_LOCALE;
  return assemble(
    notifications[locale].candidate[kind],
    landingPathOf(kind, options),
    locale,
    options,
  );
}

/**
 * Render the proposal mail: one delivery per proposal, whose ICU plural is
 * the number of jobs the proposal carried — re-counted by the dispatcher at
 * send time from the proposal's own rows (the batch shares one instant), so
 * the message distinguishes one proposal from several without naming anyone.
 */
export function proposalMail(
  proposalCount: number,
  options: NotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  return assemble(
    notifications[locale].candidate.proposal_received,
    landingPathOf("proposal_received", options),
    locale,
    options,
    { proposalCount: Math.max(proposalCount, 1) },
  );
}

/**
 * Render one staff-voice notification — any staff-deliverable
 * kind (rows + folds) except the digest-owned `message_received`. The
 * slot-timed staff kinds also render here (the plain reach signal — push's
 * body); the mail with the start-time line is {@link staffInterviewStartMail}.
 */
export function staffNotificationMailFor(
  kind: StaffNotificationRecipientKind,
  options: StaffNotificationMailOptions = {},
): NotificationMailContent {
  if (kind === "message_received") {
    throw new RangeError("message_received has no immediate mail; the digest owns it");
  }
  const locale = options.locale ?? DEFAULT_LOCALE;
  return assemble(
    notifications[locale].staff[kind],
    staffLandingPathOf(kind, options),
    locale,
    options,
  );
}

/**
 * Render a kind a loaded module added, from the words its entry carries. The
 * words are plain text and never a message format, so a brace in them stays a
 * brace. A notice the person asked for on another screen ends with the
 * sentence that says how to stop it there, not with the line about settings.
 */
export function addedNotificationMail(
  send: NotificationKindSend,
  options: StaffNotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  return assembleLines(
    send.copy[locale],
    options.landingPath ?? send.path,
    locale,
    options,
    send.control.askedFor?.[locale] ?? notifications[locale].preference,
  );
}

/** Render the staff message digest; its ICU plural count is re-tallied at send time. */
export function staffMessageDigestMail(
  messageCount: number,
  options: StaffNotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  return assemble(
    notifications[locale].staff.message_received,
    staffLandingPathOf("message_received", options),
    locale,
    options,
    { messageCount },
  );
}

/**
 * Render one staff slot-timed mail with the start-time line — the reminder
 * and the confirmation nudge both anchor on the slot's start. `startsAt` is
 * the ALREADY-FORMATTED display string ({@link formatInterviewStartTime});
 * the caller re-reads the slot and the recipient's zone at send time.
 */
export function staffInterviewStartMail(
  kind: "interview_reminder" | "interview_slot_confirmation_nudge",
  startsAt: string,
  options: StaffNotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  const detail = formatLine(notifications[locale].start, locale, { startsAt });
  return assemble(
    notifications[locale].staff[kind],
    staffLandingPathOf(kind, options),
    locale,
    options,
    {},
    detail,
  );
}

/**
 * Render the arm-split `candidacy_stage_changed` mail (ADR-0147): the caller
 * re-reads the transition at send time (`getCandidacyTransitionFacts` — the
 * dedupe key IS the transition id) and passes the arm; announcement arms
 * never reach here (the fire point drops their email/push legs).
 */
export function candidacyStageChangedMail(
  arm: CandidacyStageExternalArm,
  options: NotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  return assemble(
    notifications[locale].stage[arm],
    landingPathOf("candidacy_stage_changed", options),
    locale,
    options,
  );
}

/** Render the candidate message digest; its ICU plural count is re-tallied at send time. */
export function messageDigestMail(
  messageCount: number,
  options: NotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  return assemble(
    notifications[locale].candidate.message_received,
    landingPathOf("message_received", options),
    locale,
    options,
    { messageCount },
  );
}

/**
 * Format a slot start for the reminder mail in the recipient's zone. An
 * unset (or unusable) zone renders as UTC; the zone label is always part of
 * the output, so a UTC fallback is explicit to the reader, never implied.
 */
export function formatInterviewStartTime(
  startsAt: Date,
  timeZone: string | null,
  locale: SupportedLocale,
): string {
  const formatOptions: Intl.DateTimeFormatOptions = {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZoneName: "short",
  };
  try {
    return new Intl.DateTimeFormat(locale, {
      ...formatOptions,
      timeZone: timeZone ?? "UTC",
    }).format(startsAt);
  } catch {
    // A stored zone Intl no longer recognizes must not sink the send.
    return new Intl.DateTimeFormat(locale, { ...formatOptions, timeZone: "UTC" }).format(startsAt);
  }
}

/**
 * Render the reminder mail with the start-time line. `startsAt` is the
 * ALREADY-FORMATTED display string ({@link formatInterviewStartTime}) — the
 * caller re-reads the slot and the recipient's zone at send time.
 */
export function interviewReminderMail(
  startsAt: string,
  options: NotificationMailOptions = {},
): NotificationMailContent {
  return interviewSlotNudgeMail("interview_reminder", startsAt, options);
}

/**
 * The localized SUMMARY/DESCRIPTION for one slot's ICS attachment. `url` is
 * the absolute room link (appended to the description as its own line) or
 * null when no public web URL is configured — the URL property is the
 * caller's separate concern ({@link buildInterviewSlotIcs} input).
 */
export function interviewSlotIcsContent(
  /** `jobTitle: null` = an agreement seat: the summary names the agreed terms instead of a job. */
  values: { jobTitle: string | null; organizationName: string },
  options: {
    locale?: SupportedLocale;
    url?: string | null;
    /** The resolved day-of contact (ADR-0217); null or absent adds no line. */
    dayOfContact?: JobContact | null;
    /** "cancelled" swaps the fixed sentence for the cancellation's; absent = confirmed. */
    status?: "confirmed" | "cancelled";
  } = {},
): { summary: string; description: string } {
  const locale = options.locale ?? DEFAULT_LOCALE;
  const entry = notifications[locale].calendar;
  const summary =
    values.jobTitle === null
      ? formatLine(entry.summaryInterviewAgreedTerms, locale, {
          organizationName: values.organizationName,
        })
      : formatLine(entry.summaryInterviewJob, locale, {
          jobTitle: values.jobTitle,
          organizationName: values.organizationName,
        });
  const url = options.url ?? null;
  const dayOfContact = options.dayOfContact ?? null;
  // Description order: the fixed sentence, the day-of contact line, the room link.
  const description = [
    options.status === "cancelled" ? entry.descriptionCancelled : entry.description,
    ...(dayOfContact === null ? [] : [dayOfContactLine(locale, dayOfContact)]),
    ...(url === null ? [] : [url]),
  ].join("\n");
  return { summary, description };
}

/**
 * The schema.org `EventReservation` a schedule mail's HTML embeds as
 * JSON-LD — the machine-readable shadow of the ICS attachment, built from
 * the SAME materials (UID, summary, slot instants, room link) so the two
 * representations cannot disagree. `underName` is required by the
 * EventReservation shape; the candidate is the mail's own recipient, so no
 * new disclosure rides here.
 */
export function interviewSlotEventReservation(input: {
  status: "confirmed" | "cancelled";
  /** The ICS UID (`interviewSlotIcsUid`) — one identity across both shapes. */
  reservationNumber: string;
  /** The candidate's display name — the reservation holder. */
  underName: string;
  /** The ICS SUMMARY string. */
  eventName: string;
  startsAt: Date;
  /** NULL omits endDate — mirroring the ICS's omitted DTEND. */
  endsAt: Date | null;
  /** The absolute room link, or null when no public web URL is configured. */
  url: string | null;
}): Record<string, unknown> {
  return {
    "@context": "https://schema.org",
    "@type": "EventReservation",
    reservationNumber: input.reservationNumber,
    reservationStatus:
      input.status === "confirmed"
        ? "https://schema.org/ReservationConfirmed"
        : "https://schema.org/ReservationCancelled",
    underName: { "@type": "Person", name: input.underName },
    reservationFor: {
      "@type": "Event",
      name: input.eventName,
      startDate: input.startsAt.toISOString(),
      ...(input.endsAt === null ? {} : { endDate: input.endsAt.toISOString() }),
      ...(input.url === null ? {} : { location: { "@type": "VirtualLocation", url: input.url } }),
    },
  };
}

/**
 * Use the recipient's time zone at send time. The caller supplies the formatted start for
 * the confirmed slot.
 */
export function interviewScheduleConfirmedMail(
  startsAt: string,
  options: NotificationMailOptions & {
    /**
     * The resolved day-of contact (ADR-0217) — one line after the start
     * time; null or absent puts no line.
     */
    dayOfContact?: JobContact | null;
  } = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  const startLine = formatLine(notifications[locale].start, locale, { startsAt });
  const dayOfContact = options.dayOfContact ?? null;
  const detail =
    dayOfContact === null ? startLine : `${startLine}\n${dayOfContactLine(locale, dayOfContact)}`;
  return assemble(
    notifications[locale].candidate.interview_schedule_updated,
    landingPathOf("interview_schedule_updated", options),
    locale,
    options,
    {},
    detail,
  );
}

/**
 * Render the candidate's `interview_cancelled` mail — the company cancelled
 * a confirmed interview. `startsAt` is the ALREADY-FORMATTED display string
 * ({@link formatInterviewStartTime}); the caller re-reads the slot, the
 * organization name and the recipient's zone at send time. The generic
 * catalog entry (no names) stays the push body and the fallback when the
 * slot no longer resolves.
 */
export function interviewCancelledMail(
  input: { startsAt: string; organizationName: string },
  options: NotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  return assemble(
    {
      subject: notifications[locale].candidate.interview_cancelled.subject,
      body: notifications[locale].cancelled.candidate,
    },
    landingPathOf("interview_cancelled", options),
    locale,
    options,
    input,
  );
}

/**
 * Render the staff `interview_cancelled` mail — the candidate cancelled a
 * confirmed interview (the fire point is the candidate's own cancel verb).
 * `startsAt` is the ALREADY-FORMATTED display string; `candidateName` is
 * the organization-scoped folded display name; a non-null
 * `availabilityNote` adds the quote line under the body, absent otherwise.
 */
export function staffInterviewCancelledMail(
  input: { startsAt: string; candidateName: string; availabilityNote: string | null },
  options: StaffNotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  const detail =
    input.availabilityNote === null
      ? undefined
      : formatLine(notifications[locale].availability, locale, {
          candidateName: input.candidateName,
          note: input.availabilityNote,
        });
  return assemble(
    {
      subject: notifications[locale].staff.interview_cancelled.subject,
      body: notifications[locale].cancelled.staff,
    },
    staffLandingPathOf("interview_cancelled", options),
    locale,
    options,
    { startsAt: input.startsAt, candidateName: input.candidateName },
    detail,
  );
}

/**
 * Render one candidate mail with the start-time line: the response nudge, whose deadline is the
 * slot's start, and the reminder. The caller formats the current start in the recipient's time
 * zone. Staff mails use `staffInterviewStartMail`.
 */
export function interviewSlotNudgeMail(
  kind: "interview_slot_response_nudge" | "interview_reminder",
  startsAt: string,
  options: NotificationMailOptions = {},
): NotificationMailContent {
  const locale = options.locale ?? DEFAULT_LOCALE;
  const detail = formatLine(notifications[locale].start, locale, { startsAt });
  return assemble(
    notifications[locale].candidate[kind],
    landingPathOf(kind, options),
    locale,
    options,
    {},
    detail,
  );
}

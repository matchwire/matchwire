import {
  agreements,
  type AnyDb,
  buildInterviewSlotIcs,
  getCandidacyAgreementThreadId,
  hasOpenProposalTerms,
  getCandidacyJobId,
  getCandidacyTransitionFacts,
  getInterviewSlotCalendarFacts,
  INTERVIEW_SLOT_ICS_FILENAME,
  type InterviewSlotCalendarFacts,
  interviewSlotIcsUid,
  interests,
  isEmailSuppressed,
  loadEmailDeliveryAttempt,
  maskEmailAddresses,
  notificationDeliveries,
  persons,
  recordEmailAttemptOutcome,
  resolveNotificationEmailRecipient,
  resolvePersonByToken,
  toInterestEvent,
  withTransaction,
} from "@matchwire/db";
import {
  type DeliverEmailPayload,
  externalNotificationSettingFor,
  type InterestEvent,
  isProposalOpen,
  isStaffNotificationRecipientKind,
  publicWebOrigin,
  resolveInterestState,
  UUID_PATTERN,
} from "@matchwire/schema";
import { and, eq, gte, isNull, lte, sql } from "drizzle-orm";
import { createTransport, type Transporter } from "nodemailer";
import { MESSAGE_DIGEST_LOOKBACK_HOURS } from "./message-digest";
import {
  isCandidateNotificationMailKind,
  resolveNotificationLanding,
} from "./notification-landing";
import {
  addedNotificationMail,
  type CandidacyStageExternalArm,
  candidacyStageChangedMail,
  EXTERNAL_STAGE_ARMS,
  formatInterviewStartTime,
  interviewReminderMail,
  interviewCancelledMail,
  interviewScheduleConfirmedMail,
  interviewSlotEventReservation,
  interviewSlotIcsContent,
  interviewSlotNudgeMail,
  messageDigestMail,
  proposalMail,
  type NotificationMailContent,
  notificationMailFor,
  resolveNotificationLocale,
  staffInterviewCancelledMail,
  staffInterviewStartMail,
  staffMessageDigestMail,
  staffNotificationMailFor,
} from "./notification-mail-catalog";
import { preferenceSkipReason } from "./notification-preference-recheck";
import {
  isSlotTimedKind,
  readEligibleSlotStart,
  slotSkipReason,
} from "./notification-slot-eligibility";

const HOUR_MS = 60 * 60 * 1000;

/**
 * The `notifications:deliver_email` task body makes one SMTP attempt
 * for one `email_deliveries` row. Every DB read/write goes through the
 * `@matchwire/db` choke points; this module owns only
 * resolve → render → send → classify.
 *
 * Render-at-send (ADR-0068): the recipient's address is re-resolved and the
 * body re-rendered AT dispatch time — an erased or credential-stripped
 * recipient is a fail-closed PERMANENT skip (recorded, never thrown), and
 * nothing personal ever rode the queue.
 *
 * Outcome contract (the ADR-0106 band):
 * - transport accepted            → `succeeded` (delivered_at set).
 * - connection/timeout/4xx SMTP   → transient: recorded, then the task
 *   THROWS so Graphile's exponential backoff retries — unless this was the
 *   LAST attempt, which converts to permanent.
 * - 5xx SMTP refusal (bad address …) → PERMANENT fast-fail: recorded, no
 *   throw. There is no auto-disable breaker: no registration exists to
 *   disable — a dead recipient is absorbed by `participates` and this skip.
 */

export interface DeliverEmailEnv {
  MW_SMTP_URL?: string;
  MW_SMTP_FROM?: string;
  MW_PUBLIC_WEB_URL?: string;
}

/**
 * One iCalendar attachment in nodemailer's `icalEvent` shape: the
 * transport serves it as `Content-Type: text/calendar; method=<method>`, so
 * `method` MUST equal the ICS body's METHOD property (fixed by test).
 */
export interface MailIcalEvent {
  method: "PUBLISH" | "REQUEST" | "CANCEL";
  filename: string;
  content: string;
}

/**
 * Split an RFC 5322-style From value ("Name <addr>", optionally quoted) into
 * its display name and address; a bare address carries no name. The invite's
 * ORGANIZER reuses this instead of a dedicated env var: organizer = SMTP
 * sender is what clients check for both invitation rendering and spam
 * posture, and one source cannot drift.
 */
export function parseMailFrom(from: string): { address: string; name: string | null } {
  const match = from.match(/^(.*)<([^<>]+)>\s*$/);
  if (match === null || match[2] === undefined) {
    return { address: from.trim(), name: null };
  }
  const name = (match[1] ?? "")
    .trim()
    .replace(/^"(.*)"$/s, "$1")
    .trim();
  return { address: match[2].trim(), name: name === "" ? null : name };
}

/**
 * The injectable send seam: tests inject a fake; production wraps nodemailer.
 * It resolves to whatever the transport reported for the accepted mail —
 * nodemailer's result in production, nothing from a seam that has none.
 */
export type SendNotificationMail = (mail: {
  from: string;
  to: string;
  subject: string;
  text: string;
  /** Lightweight HTML part derived from `text` — the mail goes out multipart. */
  html?: string;
  /** Optional confirmation/cancellation ICS — absent on every other mail. */
  icalEvent?: MailIcalEvent;
}) => Promise<unknown>;

/**
 * SMTP timeout defaults, keyed by nodemailer's option names. Nodemailer's
 * own defaults leave a hung connection open for up to 10 minutes — long
 * enough to stall a worker slot; the transient-retry path should own the
 * waiting instead.
 */
export const SMTP_TIMEOUT_DEFAULTS_MS = {
  connectionTimeout: 10_000,
  greetingTimeout: 10_000,
  socketTimeout: 15_000,
  dnsTimeout: 10_000,
} as const;

/**
 * Append the timeout defaults as URL query parameters. The URL is the only
 * reliable carrier: `createTransport({ url, ...options })` silently drops
 * every option next to `url`, while `parseConnectionUrl` maps query
 * parameters onto transport options with nodemailer's own auth/TLS
 * interpretation. An operator-supplied parameter of the same name wins.
 */
export function withSmtpTimeouts(url: string): string {
  const parsed = new URL(url);
  for (const [option, ms] of Object.entries(SMTP_TIMEOUT_DEFAULTS_MS)) {
    if (!parsed.searchParams.has(option)) parsed.searchParams.set(option, String(ms));
  }
  return parsed.toString();
}

let cachedTransporter: Transporter | undefined;
let cachedUrl: string | undefined;

function transporterFor(url: string): Transporter {
  const urlWithTimeouts = withSmtpTimeouts(url);
  if (cachedTransporter === undefined || cachedUrl !== urlWithTimeouts) {
    cachedTransporter = createTransport(urlWithTimeouts);
    cachedUrl = urlWithTimeouts;
  }
  return cachedTransporter;
}

const defaultSend =
  (env: DeliverEmailEnv): SendNotificationMail =>
  async (mail) => {
    // Callers only reach this behind the env guard below.
    const url = env.MW_SMTP_URL as string;
    return await transporterFor(url).sendMail(mail);
  };

/**
 * A non-empty string field of the transport's result, or `undefined`. Never
 * throws: by the time there is a result the mail is accepted, and a throw
 * before the success is recorded would make Graphile send it again.
 */
function receiptField(info: unknown, field: "messageId" | "response"): string | undefined {
  try {
    if (typeof info !== "object" || info === null) return undefined;
    const value = (info as Record<string, unknown>)[field];
    return typeof value === "string" && value !== "" ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Injectable seams + the Graphile attempt counters (helpers.job). */
export interface DeliverEmailDeps {
  send?: SendNotificationMail;
  env?: DeliverEmailEnv;
  /** Current attempt number (1-based) — `helpers.job.attempts`. */
  attempt: number;
  /** The job's retry budget — `helpers.job.max_attempts`. */
  maxAttempts: number;
  /**
   * Visibility seam for a send attempt that ends PERMANENT (5xx refusal, or
   * the last transient attempt): the host process wires it to its error
   * tracker. Pre-send skips (config, recipient resolution) never fire it —
   * only failures of an actual SMTP attempt. This package stays
   * tracker-agnostic; the seam carries the raw error plus the delivery id.
   */
  onSendFailure?: (error: unknown, emailDeliveryId: string) => void;
}

/** An SMTP 5xx response code is a definitive refusal — permanent (RFC 5321). */
function isPermanentSmtpError(error: unknown): boolean {
  const code = (error as { responseCode?: unknown }).responseCode;
  return typeof code === "number" && code >= 500 && code < 600;
}

/**
 * Only attach a calendar event for a supported slot status. Staff cancellations share the
 * first two key segments. A missing or malformed key must never prevent email delivery.
 */
function slotIcsKeyOf(
  dedupeKey: string | null,
): { slotId: string; status: "confirmed" | "cancelled" } | null {
  const [slotId, status] = dedupeKey?.split(":") ?? [];
  if (
    slotId === undefined ||
    !UUID_PATTERN.test(slotId) ||
    (status !== "confirmed" && status !== "cancelled")
  )
    return null;
  return { slotId, status };
}

/** The send-time slot facts an eligible `interview_schedule_updated` / `interview_cancelled` mail attaches. */
interface CalendarAttachmentFacts {
  facts: InterviewSlotCalendarFacts;
  status: "confirmed" | "cancelled";
}

export async function deliverEmail(
  db: AnyDb,
  payload: DeliverEmailPayload,
  deps: DeliverEmailDeps,
): Promise<void> {
  const env = deps.env ?? process.env;
  const send = deps.send ?? defaultSend(env);

  const attempt = await loadEmailDeliveryAttempt(db, payload.emailDeliveryId);
  // Row gone, or already delivered: idempotent no-op.
  if (attempt === null || attempt.delivery.deliveredAt !== null) return;

  // Config re-check at execution time: SMTP unset since enqueue is a
  // fail-closed permanent skip (never a crash-retry loop against nothing).
  const from = env.MW_SMTP_FROM;
  const isSmtpUnconfigured = !env.MW_SMTP_URL || from === undefined || from === "";
  if (isSmtpUnconfigured) {
    await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
      kind: "permanent",
      error: "smtp not configured at send time",
    });
    return;
  }
  const kind = attempt.event.kind;
  // The vocabulary gate consults the preference ROW — a folded kind obeys
  // its carrying row, and an added kind its own entry.
  const setting = externalNotificationSettingFor(kind);
  if (setting === null) {
    // `participates` and the digest gate the catalog, so this is a row whose
    // module is no longer loaded — fail closed rather than invent a mail.
    await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
      kind: "permanent",
      error: `kind ${kind} has no mail catalog entry`,
    });
    return;
  }

  // Render-at-send: re-resolve the recipient NOW (realm-aware).
  // Erased person, revoked sign-in, or un-verified address ⇒ fail-closed
  // permanent skip, no throw.
  const {
    recipient,
    preferenceSkip,
    messageCount,
    proposalCount,
    reminderStartsAt,
    calendar,
    staffCancel,
    landingPath,
    stageArm,
  } = await withTransaction(db, async (tx) => {
    const none = {
      preferenceSkip: null as string | null,
      messageCount: 0,
      proposalCount: 1,
      reminderStartsAt: null as Date | null,
      calendar: null as CalendarAttachmentFacts | null,
      // The company's copy of a candidate's cancellation: the organization
      // scope's facts (folded candidate name, start, the candidate's words).
      staffCancel: null as InterviewSlotCalendarFacts | null,
      stageArm: null as CandidacyStageExternalArm | null,
      // Placeholder: every branch that renders content overrides this via
      // landingOf; the branches that keep it always end in a skip.
      landingPath: "/",
    };
    const resolved = await resolveNotificationEmailRecipient(
      tx,
      attempt.event.organizationId,
      kind,
      attempt.event.recipientToken,
    );
    if (resolved === null) {
      return { recipient: resolved, ...none };
    }
    const off = await preferenceSkipReason(tx, resolved.personId, setting, "email");
    if (off !== null) {
      return { recipient: resolved, ...none, preferenceSkip: off };
    }
    // Direct landing (ADR-0147): resolved inside the send transaction so
    // the bounded lookups ride it; failures fall to the kind's static
    // fallback on the recipient realm's own shell — a link is always a
    // valid path.
    const landingOf = (digestThreadRef?: string | null) =>
      resolveNotificationLanding(
        {
          kind,
          realm: resolved.realm,
          subjectKind: attempt.event.subjectKind,
          subjectRef: attempt.event.subjectRef,
          ...(digestThreadRef !== undefined && { digestThreadRef }),
        },
        {
          candidacyJobId: (candidacyId) =>
            getCandidacyJobId(tx, attempt.event.organizationId, candidacyId),
          candidacyAgreementThreadId: (candidacyId) =>
            getCandidacyAgreementThreadId(tx, attempt.event.organizationId, candidacyId),
          personIdByToken: async (subjectToken) =>
            (await resolvePersonByToken(tx, attempt.event.organizationId, subjectToken))
              ?.personId ?? null,
          hasOpenProposalTerms: (organizationId) =>
            hasOpenProposalTerms(tx, {
              organizationId,
              personToken: attempt.event.recipientToken,
            }),
        },
      );
    if (kind === "interview_schedule_updated" || kind === "interview_cancelled") {
      const key = slotIcsKeyOf(attempt.event.dedupeKey);
      if (resolved.realm === "staff") {
        // The company's copy of the candidate's cancellation
        // (`<slotId>:cancelled:staff`): the organization scope — the
        // event's own organization is the slot's — hands the folded
        // candidate name, the start and the candidate's words. Nothing
        // attaches: the company's calendar is not the candidate's invitation.
        // A slot that no longer reads as the candidate's cancellation sends
        // the plain staff mail. So does an address that is another
        // organization's seat of the same person: the candidate's facts are
        // this organization's to read, not that mailbox's.
        const facts =
          key === null
            ? null
            : await getInterviewSlotCalendarFacts(
                tx,
                { organizationId: attempt.event.organizationId },
                key.slotId,
              );
        return {
          recipient: resolved,
          ...none,
          staffCancel:
            facts !== null &&
            facts.slot.cancelledBy === "candidate" &&
            resolved.seatOrganizationId === attempt.event.organizationId
              ? facts
              : null,
          landingPath: await landingOf(),
        };
      }
      // Render-at-send re-read: the attachment reflects the
      // slot's CURRENT state. A slot that left the dedupe key's state —
      // or never carried a confirmation (`confirmedAt` NULL: propose→
      // cancel, sweep cancels) — sends the plain mail, no attachment,
      // never a skip. The recipient reads as the slot's own candidate
      // (person scope): the dedupe key's slot ref alone is not a viewer, so
      // a recipient who is not that candidate gets the same plain mail.
      const facts =
        key === null
          ? null
          : await getInterviewSlotCalendarFacts(tx, { personId: resolved.personId }, key.slotId);
      const calendarFacts: CalendarAttachmentFacts | null =
        key !== null &&
        facts !== null &&
        facts.slot.status === key.status &&
        facts.slot.confirmedAt !== null
          ? { facts, status: key.status }
          : null;
      return {
        recipient: resolved,
        ...none,
        calendar: calendarFacts,
        landingPath: await landingOf(),
      };
    }
    if (kind === "candidacy_stage_changed") {
      // Arm re-read (ADR-0147): the dedupe key IS the transition id — the
      // copy speaks the arm's own language, never a generic "moved
      // forward". A transition that no longer resolves, or resolves to an
      // announcement arm (data drift — the fire point never emails those),
      // is a fail-closed permanent skip below.
      const facts = await getCandidacyTransitionFacts(
        tx,
        attempt.event.organizationId,
        attempt.event.dedupeKey ?? "",
      );
      const arm =
        facts === null
          ? null
          : (EXTERNAL_STAGE_ARMS.find((candidate) => candidate === facts.toState) ?? null);
      return { recipient: resolved, ...none, stageArm: arm, landingPath: await landingOf() };
    }
    if (kind === "proposal_received") {
      // Re-count the proposal's jobs at send time: the proposal's rows share
      // one instant (`proposeJobs`), so the delivery's own instant selects
      // exactly that batch, so the message distinguishes one proposal from several without naming anyone.
      return {
        recipient: resolved,
        ...none,
        proposalCount: await countProposalJobs(tx, attempt.event),
        landingPath: await landingOf(),
      };
    }
    if (kind === "message_received") {
      // Re-tally the digest window's message events at send time; a single
      // distinct thread lands the digest on that thread's room.
      const since = new Date(Date.now() - MESSAGE_DIGEST_LOOKBACK_HOURS * HOUR_MS);
      const [row] = await tx
        .select({
          tally: sql<number>`count(*)::int`,
          threadCount: sql<number>`count(distinct ${notificationDeliveries.subjectRef})::int`,
          soleThreadRef: sql<string | null>`min(${notificationDeliveries.subjectRef}::text)`,
        })
        .from(notificationDeliveries)
        .where(
          and(
            eq(notificationDeliveries.recipientToken, attempt.event.recipientToken),
            eq(notificationDeliveries.kind, "message_received"),
            eq(notificationDeliveries.channel, "in_app"),
            gte(notificationDeliveries.occurredAt, since),
          ),
        );
      const digestThreadRef = row !== undefined && row.threadCount === 1 ? row.soleThreadRef : null;
      return {
        recipient: resolved,
        ...none,
        messageCount: row?.tally ?? 1,
        landingPath: await landingOf(digestThreadRef),
      };
    }
    if (isSlotTimedKind(kind)) {
      // The shared send-time slot re-read: null when the slot left the state
      // this notification is about, and the mail is skipped below.
      return {
        recipient: resolved,
        ...none,
        reminderStartsAt: await readEligibleSlotStart(tx, kind, attempt.event.dedupeKey),
        landingPath: await landingOf(),
      };
    }
    return { recipient: resolved, ...none, landingPath: await landingOf() };
  });
  if (recipient === null) {
    await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
      kind: "permanent",
      error: "recipient no longer resolves to a verified sign-in address for this kind",
    });
    return;
  }
  if (preferenceSkip !== null) {
    await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
      kind: "permanent",
      error: preferenceSkip,
    });
    return;
  }
  // Suppression re-check at send time (ADR-0124): a bounce/complaint that
  // landed between enqueue and dispatch makes this a fail-closed permanent
  // skip — the erased-recipient pattern, recorded, never thrown.
  if (await isEmailSuppressed(db, recipient.email)) {
    await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
      kind: "permanent",
      error: "recipient address is on the email suppression ledger",
    });
    return;
  }

  const webUrl = env.MW_PUBLIC_WEB_URL;
  const locale = resolveNotificationLocale(recipient.locale);
  const mailOptions = { locale, ...(webUrl && { webUrl }), landingPath };
  let content: NotificationMailContent;
  let icalEvent: MailIcalEvent | undefined;
  if (typeof setting !== "string") {
    content = addedNotificationMail(setting, mailOptions);
  } else if (recipient.realm === "staff") {
    // The staff voice: its own catalog and landings; the shared
    // send-time facts (digest tally, slot start) were read above,
    // realm-neutrally.
    if (!isStaffNotificationRecipientKind(kind)) {
      // Structurally unreachable (the resolver answers staff only for
      // staff-vocabulary kinds) — fail closed, no invented mail.
      await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
        kind: "permanent",
        error: `kind ${kind} has no staff mail catalog entry`,
      });
      return;
    }
    if (kind === "message_received") {
      content = staffMessageDigestMail(Math.max(messageCount, 1), mailOptions);
    } else if (kind === "interview_reminder" || kind === "interview_slot_confirmation_nudge") {
      if (reminderStartsAt === null) {
        await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
          kind: "permanent",
          error: slotSkipReason(kind),
        });
        return;
      }
      content = staffInterviewStartMail(
        kind,
        formatInterviewStartTime(reminderStartsAt, recipient.timeZone, locale),
        mailOptions,
      );
    } else if (kind === "interview_cancelled" && staffCancel !== null) {
      // The candidate cancelled: the fact with the start in the recipient's
      // zone, the candidate's folded name, and the candidate's own words
      // when there are any (product canon §3 8 — no reason).
      content = staffInterviewCancelledMail(
        {
          startsAt: formatInterviewStartTime(staffCancel.slot.startsAt, recipient.timeZone, locale),
          candidateName: staffCancel.candidateName,
          availabilityNote: staffCancel.slot.candidateAvailabilityNote,
        },
        mailOptions,
      );
    } else {
      content = staffNotificationMailFor(kind, mailOptions);
    }
  } else if (kind === "candidacy_stage_changed") {
    if (stageArm === null) {
      // Fail closed: no invented mail for an unresolvable or announcement-arm
      // transition (the fire point never enqueues announcement arms).
      await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
        kind: "permanent",
        error: "transition for candidacy_stage_changed is unresolvable or not an external arm",
      });
      return;
    }
    content = candidacyStageChangedMail(stageArm, mailOptions);
  } else if (kind === "message_received") {
    content = messageDigestMail(Math.max(messageCount, 1), mailOptions);
  } else if (kind === "proposal_received") {
    content = proposalMail(proposalCount, mailOptions);
  } else if (
    (kind === "interview_schedule_updated" || kind === "interview_cancelled") &&
    calendar !== null
  ) {
    // The confirmed/cancelled schedule mail carries the slot's
    // ICS — as a real iMIP invitation (METHOD:REQUEST) whose ATTENDEE is
    // this delivery's own recipient, so clients render an invitation card
    // and auto-add the event. The candidate's room link rides in
    // DESCRIPTION + URL when a public web URL is configured; the CANCEL
    // object shares the confirmation's UID and ORGANIZER so an import
    // retracts it.
    const { facts, status } = calendar;
    const confirmed = status === "confirmed";
    // The candidate's room: the job's engagement, or the agreement's chat
    // when the seat names no job (ADR-0229).
    const roomPath =
      facts.jobId !== null
        ? `/engagements/${facts.jobId}`
        : facts.threadId !== null
          ? `/conversations/${facts.threadId}`
          : null;
    const origin = publicWebOrigin(webUrl);
    const roomUrl = origin === undefined || roomPath === null ? null : origin + roomPath;
    // The resolved day-of contact rides the confirmation only (ADR-0217):
    // the cancel object retracts an event, it names nobody to call.
    const dayOfContact = confirmed ? facts.dayOfContact : null;
    const ics = interviewSlotIcsContent(
      { jobTitle: facts.jobTitle, organizationName: facts.organizationName },
      { locale, url: roomUrl, dayOfContact, status },
    );
    const organizer = parseMailFrom(from);
    icalEvent = {
      method: confirmed ? "REQUEST" : "CANCEL",
      filename: INTERVIEW_SLOT_ICS_FILENAME,
      content: buildInterviewSlotIcs({
        slotId: facts.slot.id,
        startsAt: facts.slot.startsAt,
        endsAt: facts.slot.endsAt,
        summary: ics.summary,
        description: ics.description,
        url: roomUrl,
        method: confirmed ? "request" : "cancel",
        invite: {
          organizerEmail: organizer.address,
          organizerName: organizer.name,
          attendeeEmail: recipient.email,
        },
        // The eligibility gate guarantees confirmedAt; a confirmed
        // interview's cancellation stamps cancelledAt (the instant the
        // record and the notification share), and updatedAt backs the rows
        // written before that record existed.
        dtstamp: confirmed
          ? (facts.slot.confirmedAt ?? facts.slot.updatedAt)
          : (facts.slot.cancelledAt ?? facts.slot.updatedAt),
      }),
    };
    // The HTML part carries the reservation as JSON-LD, gated by the same
    // calendar facts as the attachment — never one without the other.
    const scheduleMailOptions = {
      ...mailOptions,
      jsonLd: interviewSlotEventReservation({
        status,
        reservationNumber: interviewSlotIcsUid(facts.slot.id),
        underName: facts.candidateName,
        eventName: ics.summary,
        startsAt: facts.slot.startsAt,
        endsAt: facts.slot.endsAt,
        url: roomUrl,
      }),
    };
    content =
      kind === "interview_cancelled"
        ? // The company cancelled: the fact with the start in the
          // recipient's zone and the company's name, and where the next
          // schedule comes from (product canon §3 8).
          interviewCancelledMail(
            {
              startsAt: formatInterviewStartTime(facts.slot.startsAt, recipient.timeZone, locale),
              organizationName: facts.organizationName,
            },
            scheduleMailOptions,
          )
        : confirmed
          ? interviewScheduleConfirmedMail(
              formatInterviewStartTime(facts.slot.startsAt, recipient.timeZone, locale),
              { ...scheduleMailOptions, dayOfContact },
            )
          : notificationMailFor(kind, scheduleMailOptions);
  } else if (kind === "interview_reminder" || kind === "interview_slot_response_nudge") {
    if (reminderStartsAt === null) {
      await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
        kind: "permanent",
        error: slotSkipReason(kind),
      });
      return;
    }
    const startsAt = formatInterviewStartTime(reminderStartsAt, recipient.timeZone, locale);
    content =
      kind === "interview_reminder"
        ? interviewReminderMail(startsAt, mailOptions)
        : interviewSlotNudgeMail(kind, startsAt, mailOptions);
  } else if (isCandidateNotificationMailKind(kind)) {
    content = notificationMailFor(kind, mailOptions);
  } else {
    // Structurally unreachable (the resolver answers candidate only for
    // candidate-catalog kinds) — fail closed, no invented mail.
    await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
      kind: "permanent",
      error: `kind ${kind} has no candidate mail catalog entry`,
    });
    return;
  }

  let receipt: unknown;
  try {
    receipt = await send({
      from,
      to: recipient.email,
      subject: content.subject,
      text: content.text,
      html: content.html,
      ...(icalEvent !== undefined && { icalEvent }),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "smtp send failed";
    const transient = !isPermanentSmtpError(error);
    if (transient && deps.attempt < deps.maxAttempts) {
      // Record, then THROW: Graphile's exponential backoff owns the retry
      // schedule (never a hand-rolled scheduler — ADR-0106). What is thrown
      // reaches the queue row and the worker's output, so its text follows the
      // rule of the delivery row: the server's words, every address masked.
      await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
        kind: "transient",
        error: message,
      });
      throw new Error(`transient email delivery failure: ${maskEmailAddresses(message)}`);
    }
    // Permanent SMTP refusal, or the retry budget is exhausted: recorded,
    // job completes (Graphile never retries a permanent failure).
    await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
      kind: "permanent",
      error: message,
    });
    try {
      deps.onSendFailure?.(error, payload.emailDeliveryId);
    } catch {
      // A throwing observer must not resurrect a recorded-permanent job into
      // Graphile's retry loop (a re-run would re-send the mail).
    }
    return;
  }

  await recordEmailAttemptOutcome(db, payload.emailDeliveryId, {
    kind: "succeeded",
    messageId: receiptField(receipt, "messageId"),
    response: receiptField(receipt, "response"),
  });
}

/**
 * The number of jobs one proposal left AWAITING the person's answer: the
 * pairs whose employer side says `offered` at the delivery's own instant
 * (`proposeJobs` stamps its whole batch with one `occurredAt`; the
 * historical `interested` spelling on the employer direction counts the
 * same) and which the SAME fold the writer uses (`isProposalOpen`, over the
 * pair's events up to that instant) reads as open — a job the person had
 * already said interested to completed mutual on the spot and rides
 * `mutual_interest` instead (the fire condition: offered AND not mutual) —
 * plus the terms row when the proposal carried terms independent of any
 * job posting: the pair's proposal-born agreement record at or
 * before the delivery's instant, still awaiting its answer (0 or 1; the
 * row is re-armed in place on a re-proposal, so its `recorded_at` is the
 * latest proposal's). The copy counts rows, jobs and terms alike.
 * At least 1.
 */
export async function countProposalJobs(
  tx: AnyDb,
  event: { organizationId: string; recipientToken: string; occurredAt: Date },
): Promise<number> {
  const rows = await tx
    .select()
    .from(interests)
    .where(
      and(
        eq(interests.organizationId, event.organizationId),
        eq(interests.personToken, event.recipientToken),
        lte(interests.occurredAt, event.occurredAt),
      ),
    );
  const byJob = new Map<string, InterestEvent[]>();
  for (const row of rows) {
    byJob.set(row.jobId, [...(byJob.get(row.jobId) ?? []), toInterestEvent(row)]);
  }
  let count = 0;
  for (const events of byJob.values()) {
    const state = resolveInterestState(events);
    const offer = state.jobToPerson.strong;
    const isAwaitingAnswer =
      offer !== undefined &&
      offer.kind === "offered" &&
      offer.occurredAt.getTime() === event.occurredAt.getTime() &&
      isProposalOpen(state);
    if (isAwaitingAnswer) {
      count += 1;
    }
  }
  const [terms] = await tx
    .select({ id: agreements.id })
    .from(agreements)
    .innerJoin(persons, eq(persons.id, agreements.personId))
    .where(
      and(
        eq(agreements.organizationId, event.organizationId),
        eq(persons.subjectToken, event.recipientToken),
        eq(agreements.origin, "proposal"),
        isNull(agreements.answer),
        lte(agreements.recordedAt, event.occurredAt),
      ),
    )
    .limit(1);
  if (terms !== undefined) count += 1;
  return Math.max(count, 1);
}

import { isoDatetimeSchema } from "./iso-datetime";
import { z } from "zod";
import { writtenBy } from "./text-author";
import { isFilled, isRecord } from "./api-scope";
import type { CandidacyState } from "./candidacy";
import type { VisibilityLevel } from "./disclosure";
import type { InterviewSlotStatus } from "./interview-slot";
import { SUPPORTED_LOCALES, type SupportedLocale } from "./locale";
import {
  type AddedNotificationSettingsRow,
  checkedNotificationKindSend,
  type NotificationKindSend,
} from "./notification-kind-send";
import {
  putNotificationKindAdditions,
  readNotificationKindAdditions,
  type StoredNotificationKindAddition,
} from "./notification-kind-store";
import type { OrgMemberRole } from "./org-membership";
import { schemaVersionV5Schema } from "./version";

/**
 * Delivery records persist these names. Extend the vocabulary without reusing a stored
 * value. Publish through the shared writer so it checks each recipient's disclosure and
 * records delivery without personal data.
 */

/** The core notification kinds — the ones every edition has. */
export const CORE_NOTIFICATION_KINDS = [
  "new_candidate",
  "profile_view",
  "recommendation",
  "message_received",
  "proposal_received",
  "mutual_interest",
  "interview_schedule_updated",
  "candidacy_stage_changed",
  "job_published",
  "webhook_endpoint_disabled",
  "evaluation_requested",
  "evaluation_reminder",
  "candidacy_advance_pending",
  "interview_slot_responded",
  "counter_request_received",
  "counter_request_resolved",
  "interview_completed",
  "interview_result_recorded",
  "interview_reminder",
  "interview_debrief_reminder",
  "interview_slot_response_nudge",
  "interview_slot_confirmation_nudge",
  "material_disclosure_opened",
  "material_request_received",
  "material_request_answered",
  "material_request_resolved",
  "agreement_recorded",
  "agreement_answered",
  "proposal_requested",
  "interview_cancelled",
] as const;
export type CoreNotificationKind = (typeof CORE_NOTIFICATION_KINDS)[number];

// Each sentence describes the event at the time of the notice. A kind alone
// cannot tell us which side received it or what has happened since.
const CORE_NOTIFICATION_KIND_MEANINGS: Readonly<Record<CoreNotificationKind, string>> = {
  new_candidate: "A candidate applied for a job.",
  profile_view: "A company viewed the candidate's profile.",
  recommendation: "A candidate was recommended to the company.",
  message_received: "A new message arrived in the chat.",
  proposal_received:
    "The company proposed one or more jobs, terms independent of a job posting, or both.",
  mutual_interest: "Mutual interest opened a chat or changed its topic.",
  interview_schedule_updated: "The interview schedule changed.",
  candidacy_stage_changed: "The stage of selection changed.",
  job_published: "The company published a job.",
  webhook_endpoint_disabled: "The webhook endpoint was disabled automatically.",
  evaluation_requested: "An evaluator was asked to assess the candidate.",
  evaluation_reminder: "An evaluator had yet to submit a requested assessment.",
  candidacy_advance_pending: "The company had a selection decision to make.",
  interview_slot_responded: "The candidate answered a proposed interview time.",
  counter_request_received: "A request to discuss terms arrived.",
  counter_request_resolved: "A request to discuss terms was resolved.",
  interview_completed: "The scheduled end of the interview passed.",
  interview_result_recorded: "A positive interview decision was recorded.",
  interview_reminder: "A confirmed interview was approaching.",
  interview_debrief_reminder:
    "The candidate had yet to decide whether to continue after the interview.",
  interview_slot_response_nudge:
    "The candidate had yet to answer a proposed interview time that was approaching.",
  interview_slot_confirmation_nudge:
    "The company had yet to confirm an interview time the candidate accepted.",
  material_disclosure_opened:
    "The candidate's sharing settings gave the company access to documents.",
  material_request_received: "A sharing request awaited the candidate's reply.",
  material_request_answered: "The candidate's settings already allowed the requested access.",
  material_request_resolved: "The candidate answered a sharing request.",
  agreement_recorded: "The company recorded an agreement on terms independent of a job posting.",
  agreement_answered: "The candidate chose to proceed with the agreed terms.",
  proposal_requested: "The candidate asked the company to propose another job.",
  interview_cancelled: "A confirmed interview was cancelled.",
};

const CORE_NOTIFICATION_KIND_DESCRIPTION =
  "What happened. message_received, proposal_requested and agreement_answered concern the chat. For proposal_received and agreement_recorded, check Decisions for outstanding answers. mutual_interest opens the chat or changes its topic. candidacy_stage_changed and candidacy_advance_pending concern selection. interview_schedule_updated, interview_slot_responded, interview_slot_response_nudge, interview_slot_confirmation_nudge, interview_reminder and interview_cancelled concern scheduling. interview_completed, interview_debrief_reminder and interview_result_recorded concern the outcome. evaluation_requested and evaluation_reminder concern an evaluation. material_disclosure_opened, material_request_received, material_request_answered and material_request_resolved concern sharing. job_published marks publication. webhook_endpoint_disabled means delivery stopped. Use the subject to check current details where your role allows it.";

/**
 * The kinds a loaded module adds, as a type: empty in the core, so
 * {@link NotificationKind} is exactly the core kinds there. A module that
 * adds a kind at boot declares it here by declaration merging
 * (`declare module "@matchwire/schema" { interface NotificationKindExtensions { its_kind: true } }`),
 * and only that module's own program sees the wider type.
 */
// biome-ignore lint/suspicious/noEmptyInterface: the merge target has to be an interface, and it is empty until a module merges into it.
export interface NotificationKindExtensions {}

/** `notification_deliveries.kind` — a core kind, or one a loaded module added. */
export type NotificationKind =
  | CoreNotificationKind
  | Extract<keyof NotificationKindExtensions, string>;

function isCoreNotificationKind(kind: string): kind is CoreNotificationKind {
  return (CORE_NOTIFICATION_KINDS as readonly string[]).includes(kind);
}

/** One enum description with each addition's own sentence after the core text. */
function describedWithAdditions(
  core: string,
  additions: readonly (readonly [name: string, description: string])[],
): string {
  return additions.reduce((text, [name, description]) => `${text} "${name}": ${description}`, core);
}

/**
 * The core kinds alone, as a validator — what a candidate-side contract
 * embeds, so that nothing a module adds can reach it.
 */
export const coreNotificationKindSchema = z
  .enum(CORE_NOTIFICATION_KINDS)
  .describe(CORE_NOTIFICATION_KIND_DESCRIPTION);

/** Every notification kind of this process: the core ones, then the added ones in the order they were added. */
export function notificationKinds(): readonly NotificationKind[] {
  return [
    ...CORE_NOTIFICATION_KINDS,
    ...readNotificationKindAdditions().map(({ kind }) => kind as NotificationKind),
  ];
}

/**
 * `notification_deliveries.kind` — the validator over every kind of this
 * process. It resolves the list on its first use and keeps it, which is why
 * the additions are fixed from the first read on.
 */
export const notificationKindSchema: z.ZodType<NotificationKind, NotificationKind> = z.lazy(() =>
  z.enum(notificationKinds() as [NotificationKind, ...NotificationKind[]]).describe(
    describedWithAdditions(
      CORE_NOTIFICATION_KIND_DESCRIPTION,
      readNotificationKindAdditions().map(({ kind, description }) => [kind, description]),
    ),
  ),
);

/**
 * `notification_deliveries.channel` — grown additively behind the same
 * {@link NotificationChannel} interface: `in_app`, `webhook`, `email`,
 * `push`, `person_webhook`, and `sms`. Remaining external channels such as
 * Slack stay reserved additive values.
 */
export const notificationChannelSchema = z
  .enum(["in_app", "webhook", "email", "push", "person_webhook", "sms"])
  .describe(
    "Delivery channel. in_app is the inbox, webhook a company endpoint, person_webhook a personal endpoint, email the verified sign-in address, push a registered browser and sms the verified phone number for interview reminders.",
  );
export type NotificationChannelName = z.infer<typeof notificationChannelSchema>;

/**
 * The person-facing external channels — the columns of the
 * kind×channel preference matrix. `in_app` is deliberately absent (the row
 * IS the inbox item — never an opt-out) and so are `webhook` (organization
 * egress config, ADR-0106, not a personal preference) and `person_webhook`
 * (machine egress the person configures per ENDPOINT via its kinds filter —
 * subscription config, never a kind×channel preference row). `sms` is a
 * column of the matrix, but only {@link NOTIFICATION_SMS_KINDS} rows carry a
 * live switch — every other row's cell is inert.
 */
export const NOTIFICATION_EXTERNAL_CHANNELS = ["email", "push", "sms"] as const;
export type NotificationExternalChannel = (typeof NOTIFICATION_EXTERNAL_CHANNELS)[number];

/**
 * The closed work-classification vocabulary (ADR-0147): four WORK classes —
 * what the receiving human must now do — plus `announcement`, the non-work
 * class that never rides a human channel (email/push). `info_needed` has no
 * member yet; it is the reserved seat for future missing-information kinds
 * (brief/profile gaps), so the vocabulary is settled before its first use.
 */
export const NOTIFICATION_WORK_CLASSES = [
  "decision_needed",
  "exception",
  "deadline",
  "info_needed",
  "announcement",
] as const;
export type NotificationWorkClass = (typeof NOTIFICATION_WORK_CLASSES)[number];

/**
 * The exhaustive core-kind→work-class canon (ADR-0147). Most kinds carry ONE
 * class; the two kinds whose meaning splits per sub-event map each arm —
 * `interview_schedule_updated` by slot status and `candidacy_stage_changed`
 * by target state — because only the fire point knows the arm
 * (`participates` sees the kind alone). Machine channels (webhook, in_app,
 * MCP reads) carry every class; the classification governs email/push only.
 */
export const NOTIFICATION_WORK_CLASS: Readonly<
  Omit<
    Record<CoreNotificationKind, NotificationWorkClass>,
    "interview_schedule_updated" | "candidacy_stage_changed"
  > & {
    interview_schedule_updated: Readonly<Record<InterviewSlotStatus, NotificationWorkClass>>;
    candidacy_stage_changed: Readonly<Record<CandidacyState, NotificationWorkClass>>;
  }
> = {
  // An application called for a decision on proceeding. No one issues this event now.
  new_candidate: "decision_needed",
  // Dormant surface; the viewed-you fact asks nothing of the receiver.
  profile_view: "announcement",
  recommendation: "decision_needed",
  message_received: "decision_needed",
  proposal_received: "decision_needed",
  mutual_interest: "decision_needed",
  interview_schedule_updated: {
    // A proposed slot asks for a response; a cancellation forces
    // rescheduling; a confirmation carries the start time — the reminder
    // chain's anchor, hence the deadline class, never an announcement.
    proposed: "decision_needed",
    confirmed: "deadline",
    cancelled: "exception",
  },
  candidacy_stage_changed: {
    // Only the offer asks a decision of the candidate, and only the decline
    // ends the run as an exception; every other target state is progress or
    // the receipt of the candidate's own action.
    applied: "announcement",
    screening_passed: "announcement",
    interviewing: "announcement",
    offered: "decision_needed",
    accepted: "announcement",
    converted: "announcement",
    withdrawn: "announcement",
    declined: "exception",
  },
  job_published: "announcement",
  webhook_endpoint_disabled: "exception",
  evaluation_requested: "decision_needed",
  // The agent's collection reminder re-pins an evaluation the evaluator
  // already owes — the interview_reminder family's deadline posture, not a
  // fresh decision seat.
  evaluation_reminder: "deadline",
  candidacy_advance_pending: "decision_needed",
  interview_slot_responded: "decision_needed",
  counter_request_received: "decision_needed",
  counter_request_resolved: "decision_needed",
  interview_completed: "decision_needed",
  // The counterpart's positive input is progress; the receiver's own
  // decision arrives separately as interview_completed.
  interview_result_recorded: "announcement",
  interview_reminder: "deadline",
  // The debrief re-ask re-pins a continue decision the candidate already
  // holds — the evaluation_reminder posture: a deadline, never a fresh
  // decision seat.
  interview_debrief_reminder: "deadline",
  interview_slot_response_nudge: "deadline",
  interview_slot_confirmation_nudge: "deadline",
  // A confirmed interview cancelled by the other side forces rescheduling —
  // the schedule kind's `cancelled` arm's exception posture, as its own kind
  // so the copy can say what happened (a proposed slot's withdrawal keeps
  // riding the schedule kind).
  interview_cancelled: "exception",
  // The milestone auto-open is the system executing the candidate's own
  // standing policy — a receipt, not a decision seat (ADR-0159).
  material_disclosure_opened: "announcement",
  // An open material request IS a decision seat (the home decision card);
  // the other two are receipts — the policy answering for the candidate,
  // and the employer learning the outcome on the room surface (ADR-0163).
  material_request_received: "decision_needed",
  material_request_answered: "announcement",
  material_request_resolved: "announcement",
  // The agreement pair (ADR-0229): the record is the candidate's decision
  // seat; the answer is the company's next move (the slot proposal), the
  // mutual_interest posture.
  agreement_recorded: "decision_needed",
  agreement_answered: "decision_needed",
  // A proposal request (ADR-0231): the candidate asked for another job from
  // the chat, and the company's judgement is whether to propose — work,
  // not a receipt, though it opens no decision seat (the room and the inbox
  // row carry it).
  proposal_requested: "decision_needed",
};

/**
 * Every work class a kind can carry — one for plain kinds, per arm otherwise.
 * An added kind carries the one class it was added with.
 */
export function notificationWorkClassesOf(
  kind: NotificationKind,
): readonly NotificationWorkClass[] {
  const name: string = kind;
  if (!isCoreNotificationKind(name)) return [addedNotificationKind(name).workClass];
  const assignment = NOTIFICATION_WORK_CLASS[name];
  if (typeof assignment === "string") return [assignment];
  return [...new Set(Object.values(assignment))];
}

/**
 * True when at least one arm of the kind is WORK (non-announcement) — the
 * gate for the human channels: a kind with no work arm never belongs in
 * {@link NOTIFICATION_PREFERENCE_KINDS}.
 */
export function notificationKindHasWorkArm(kind: NotificationKind): boolean {
  return notificationWorkClassesOf(kind).some((workClass) => workClass !== "announcement");
}

/**
 * The kinds that ride external channels — the rows of the
 * preference matrix. A CORE kind absent from this list never reaches email/push
 * (`participates` refuses before any row is written). A kind a loaded module
 * added is never in it and says in its own `send` how it goes out. Adding an employer or
 * staff kind requires explicit inclusion here, and every member must carry
 * at least one WORK arm in {@link NOTIFICATION_WORK_CLASS} — an
 * announcement-only kind (e.g. `interview_result_recorded`) stays off the
 * human channels (ADR-0147).
 */
export const NOTIFICATION_PREFERENCE_KINDS = [
  "proposal_received",
  "mutual_interest",
  "interview_schedule_updated",
  "candidacy_stage_changed",
  "message_received",
  "interview_completed",
  "interview_reminder",
  "interview_slot_response_nudge",
  "candidacy_advance_pending",
  "evaluation_requested",
  "agreement_recorded",
  "agreement_answered",
  "proposal_requested",
] as const satisfies readonly NotificationKind[];
export type NotificationPreferenceKind = (typeof NOTIFICATION_PREFERENCE_KINDS)[number];

/**
 * Group related notifications so one setting covers the entire exchange.
 * Staff use `interview_schedule_updated` for slot replies, confirmations,
 * cancellations and confirmation reminders. Cancellations use that setting
 * for candidates too. Candidates control `interview_slot_response_nudge`
 * separately.
 *
 * Muting `evaluation_requested` or `interview_completed` on email or push
 * also mutes its reminders on that channel. In-app reminders still
 * appear in the inbox.
 */
export const NOTIFICATION_PREFERENCE_KIND_FOLDS = {
  interview_slot_responded: "interview_schedule_updated",
  interview_slot_confirmation_nudge: "interview_schedule_updated",
  interview_cancelled: "interview_schedule_updated",
  evaluation_reminder: "evaluation_requested",
  interview_debrief_reminder: "interview_completed",
} as const satisfies Partial<Record<NotificationKind, NotificationPreferenceKind>>;
export type NotificationPreferenceFoldedKind = keyof typeof NOTIFICATION_PREFERENCE_KIND_FOLDS;

/**
 * The TOTAL kind→preference-row mapping of the core kinds (ADR-0147: the
 * static gate's unit is the ROW): folded kinds map to their carrying row,
 * every other kind to itself. What decides email and push is asked of
 * {@link externalNotificationSettingFor}, which goes through THIS — never the
 * raw kind — so a folded kind obeys its row's switch on email and
 * push alike.
 */
export function notificationPreferenceKindFor(kind: NotificationKind): NotificationKind {
  const folds: Partial<Record<NotificationKind, NotificationPreferenceKind>> =
    NOTIFICATION_PREFERENCE_KIND_FOLDS;
  // An own-key read: a kind is a caller's string, and a bare index would answer
  // for a name every object inherits.
  return Object.hasOwn(folds, kind) ? (folds[kind] ?? kind) : kind;
}

/**
 * The candidate-realm settings surface. This is deliberately narrower than
 * the delivery preference vocabulary: the staff-facing rows
 * (`candidacy_advance_pending`, `evaluation_requested`, …) reach only
 * hiring-side readers. A candidate must
 * never be offered a switch that cannot change a notification they receive.
 */
export const CANDIDATE_NOTIFICATION_PREFERENCE_KINDS = [
  "proposal_received",
  "mutual_interest",
  "interview_schedule_updated",
  "candidacy_stage_changed",
  "interview_completed",
  "interview_reminder",
  "interview_slot_response_nudge",
  "message_received",
  "agreement_recorded",
] as const satisfies readonly NotificationPreferenceKind[];
export type CandidateNotificationPreferenceKind =
  (typeof CANDIDATE_NOTIFICATION_PREFERENCE_KINDS)[number];

/**
 * Resolve the recipient's realm before choosing an email address. That lets every
 * preference row participate without blanket exclusions. Keep the list explicit so a
 * future channel restriction has to change the coverage test (ADR-0164).
 */
export const NOTIFICATION_EMAIL_EXCLUDED_KINDS =
  [] as const satisfies readonly NotificationPreferenceKind[];

/** Whether the email channel refuses `kind` regardless of preference. */
export function isEmailExcludedNotificationKind(kind: NotificationPreferenceKind): boolean {
  return (NOTIFICATION_EMAIL_EXCLUDED_KINDS as readonly NotificationPreferenceKind[]).includes(
    kind,
  );
}

/**
 * The preference rows the SMS channel serves — the ONE canon every SMS gate
 * reads (`participates`, the send-time re-check, the settings surface's
 * live-toggle rows, and the save door). Deliberately an identity, not a
 * derivation: SMS is a scarce, interruptive channel, so a kind
 * joins this list by decision — a vocabulary widening never opens it.
 * Today: only the confirmed-interview reminder's 1h (same-day) window.
 */
export const NOTIFICATION_SMS_KINDS = [
  "interview_reminder",
] as const satisfies readonly NotificationPreferenceKind[];
export type NotificationSmsKind = (typeof NOTIFICATION_SMS_KINDS)[number];

/** Whether the (row) preference kind carries a live SMS switch. */
export function isSmsNotificationKind(
  kind: NotificationPreferenceKind,
): kind is NotificationSmsKind {
  return (NOTIFICATION_SMS_KINDS as readonly NotificationPreferenceKind[]).includes(kind);
}

/**
 * The kind×channel default matrix, represented as pure data. `notification_preferences` rows are EXPLICIT
 * OVERRIDES of these defaults only (absence = this value), so a default change takes effect without a migration
 * while explicit user choices stay untouched. Email and push default ON to support return visits.
 * `message_received` is ON but delivered as the
 * 15-minute digest roll-up, never immediate fan-out. The `sms` column
 * defaults ON only where the row carries a live switch
 * ({@link NOTIFICATION_SMS_KINDS}); every other row's `sms` is `false` and
 * inert — no channel reads it and no surface offers it.
 */
export const NOTIFICATION_PREFERENCE_DEFAULTS: Readonly<
  Record<NotificationPreferenceKind, Readonly<Record<NotificationExternalChannel, boolean>>>
> = {
  proposal_received: { email: true, push: true, sms: false },
  mutual_interest: { email: true, push: true, sms: false },
  interview_schedule_updated: { email: true, push: true, sms: false },
  candidacy_stage_changed: { email: true, push: true, sms: false },
  message_received: { email: true, push: true, sms: false },
  interview_completed: { email: true, push: true, sms: false },
  interview_reminder: { email: true, push: true, sms: true },
  interview_slot_response_nudge: { email: true, push: true, sms: false },
  candidacy_advance_pending: { email: true, push: true, sms: false },
  evaluation_requested: { email: true, push: true, sms: false },
  agreement_recorded: { email: true, push: true, sms: false },
  agreement_answered: { email: true, push: true, sms: false },
  proposal_requested: { email: true, push: true, sms: false },
};

export function isNotificationPreferenceKind(
  kind: NotificationKind,
): kind is NotificationPreferenceKind {
  return (NOTIFICATION_PREFERENCE_KINDS as readonly NotificationKind[]).includes(kind);
}

/**
 * What decides whether one person receives `kind` by email or push: the core
 * preference row that carries it, or how a loaded module said its own kind
 * goes out. `null` is a kind that goes out by neither, including one this
 * process does not know.
 */
export function externalNotificationSettingFor(
  kind: NotificationKind,
): NotificationPreferenceKind | NotificationKindSend | null {
  const row = notificationPreferenceKindFor(kind);
  return isNotificationPreferenceKind(row) ? row : (addedNotificationKindSend(kind) ?? null);
}

/** How a kind a loaded module added goes out by email and push; `undefined` when it does not. */
export function addedNotificationKindSend(
  kind: NotificationKind,
): NotificationKindSend | undefined {
  return readNotificationKindAdditions().find((addition) => addition.kind === kind)?.send;
}

/** The settings lines the added kinds brought with them, each once, in the order they were added. */
export function addedNotificationSettingsRows(): readonly AddedNotificationSettingsRow[] {
  const rows = new Map<string, AddedNotificationSettingsRow>();
  for (const { send } of readNotificationKindAdditions()) {
    const row = send?.control.settingsRow;
    if (row !== undefined && !rows.has(row.key)) rows.set(row.key, row);
  }
  return [...rows.values()];
}

/**
 * The added lines ONE staff member's settings carry, below the core rows of
 * {@link staffNotificationPreferenceRowsFor}. The screen and the save both
 * ask this function. An evaluator has none.
 */
export function addedStaffNotificationSettingsRowsFor(input: {
  role: OrgMemberRole;
}): readonly AddedNotificationSettingsRow[] {
  return input.role === "evaluator" ? [] : addedNotificationSettingsRows();
}

/**
 * The staff-realm settings surface, in the mock canon's row order.
 * Narrower than the delivery vocabulary the same way the candidate list is:
 * the candidate-only rows stay off, and the
 * folded slot kinds ({@link NOTIFICATION_PREFERENCE_KIND_FOLDS}) ride the
 * `interview_schedule_updated` row instead of appearing themselves.
 */
export const STAFF_NOTIFICATION_PREFERENCE_KINDS = [
  "mutual_interest",
  "interview_schedule_updated",
  "interview_reminder",
  "interview_completed",
  "candidacy_advance_pending",
  "evaluation_requested",
  "message_received",
  "proposal_requested",
  "agreement_answered",
] as const satisfies readonly NotificationPreferenceKind[];
export type StaffNotificationPreferenceKind = (typeof STAFF_NOTIFICATION_PREFERENCE_KINDS)[number];

export function isStaffNotificationPreferenceKind(
  kind: NotificationKind,
): kind is StaffNotificationPreferenceKind {
  return (STAFF_NOTIFICATION_PREFERENCE_KINDS as readonly NotificationKind[]).includes(kind);
}

/**
 * The rows ONE staff member's settings face carries — the single pure
 * function the loader (render) and the action (refusal) both consult, so
 * the UI and the server cannot hold different truths (the ADR-0091
 * posture). P14: a switch for a kind this person cannot receive is never
 * shown — an evaluator sees only the evaluation row.
 */
export function staffNotificationPreferenceRowsFor(input: {
  role: OrgMemberRole;
}): readonly StaffNotificationPreferenceKind[] {
  if (input.role === "evaluator") return ["evaluation_requested"];
  return STAFF_NOTIFICATION_PREFERENCE_KINDS;
}

/**
 * Kinds whose external delivery may address a STAFF recipient: the staff
 * rows plus the folded slot kinds riding them. The realm-aware email
 * resolver and the push copy/landing selection read this vocabulary — a
 * kind outside it never resolves a staff identity.
 */
export const STAFF_NOTIFICATION_RECIPIENT_KINDS = [
  ...STAFF_NOTIFICATION_PREFERENCE_KINDS,
  "interview_slot_responded",
  "interview_slot_confirmation_nudge",
  "evaluation_reminder",
  "interview_cancelled",
] as const satisfies readonly NotificationKind[];
export type StaffNotificationRecipientKind = (typeof STAFF_NOTIFICATION_RECIPIENT_KINDS)[number];

export function isStaffNotificationRecipientKind(
  kind: NotificationKind,
): kind is StaffNotificationRecipientKind {
  return (STAFF_NOTIFICATION_RECIPIENT_KINDS as readonly NotificationKind[]).includes(kind);
}

/**
 * The two sides a notification can be addressed to. `candidate` is the person
 * whom the record is about, addressed as that person. `staff` is a member of
 * the organization that the notification belongs to, addressed as staff: an
 * owner of the job, the assigned staff member, an evaluator or the staff
 * member who acted.
 */
export const NOTIFICATION_ADDRESSEES = ["candidate", "staff"] as const;
export type NotificationAddressee = (typeof NOTIFICATION_ADDRESSEES)[number];

/** Which realm's sign-in identity satisfied (or should satisfy) a resolution. */
export type NotificationRecipientRealm = NotificationAddressee;

/**
 * DORMANT kinds whose ONLY realm retired with their fire point. A staff-facing
 * kind that left the staff vocabulary must not fall into the legacy
 * candidate-only resolution below: it never had a candidate recipient, and the
 * candidate-receivable set is a SUBSCRIPTION set (person webhooks) — the one
 * place a retired member must not enter. Such a kind resolves no realm at all.
 * `counter_request_resolved` is not here, because its recipient was the
 * candidate. `counter_request_received` is not here either: it went to the
 * company's side, but it still resolves to the candidate realm, and a person's
 * webhook can still name it.
 */
export const REALMLESS_NOTIFICATION_KINDS = [
  // The application door's fan-out to the job's staff retired.
  "new_candidate",
] as const satisfies readonly NotificationKind[];

/**
 * The folded kinds a CANDIDATE may receive — the candidate side's
 * rows-plus-folds, stated explicitly because the realm derivation below
 * otherwise reads a folded kind's staff membership as "staff only":
 * `interview_debrief_reminder` rides the candidate's `interview_completed`
 * row, and `interview_cancelled` rides the `interview_schedule_updated` row
 * on both sides (the company's cancellation reaches the candidate; the
 * candidate's reaches the owners).
 */
export const CANDIDATE_NOTIFICATION_FOLDED_KINDS = [
  "interview_debrief_reminder",
  "interview_cancelled",
] as const satisfies readonly NotificationPreferenceFoldedKind[];

/**
 * The realm(s) whose sign-in identity may satisfy one kind's external
 * delivery. The side that a notification states narrows them to one
 * (`notificationSidesFor` in `@matchwire/db`); what follows decides alone only
 * for a row that states none. Resolution order is candidate→staff (existing recipients keep
 * byte-identical behavior; staff resolution is a pure addition): a kind in
 * NEITHER settings vocabulary keeps
 * the legacy candidate-only resolution — unless its spec carries
 * `recipientRealm: "staff"` (every kind a loaded module adds), which
 * resolves staff-only like a staff row — while a staff-only kind never
 * consults the candidate leg, so a dual-realm person receiving one falls
 * correctly to their staff identity — unless the kind is a candidate-side
 * fold too ({@link CANDIDATE_NOTIFICATION_FOLDED_KINDS}), which both realms
 * answer. A {@link REALMLESS_NOTIFICATION_KINDS} member answers neither
 * realm.
 */
export function notificationRecipientRealmsFor(kind: NotificationKind): {
  candidate: boolean;
  staff: boolean;
} {
  if ((REALMLESS_NOTIFICATION_KINDS as readonly NotificationKind[]).includes(kind)) {
    return { candidate: false, staff: false };
  }
  const staff =
    isStaffNotificationRecipientKind(kind) || notificationKindSpec(kind).recipientRealm === "staff";
  const candidate =
    !staff ||
    (CANDIDATE_NOTIFICATION_PREFERENCE_KINDS as readonly NotificationKind[]).includes(kind) ||
    (CANDIDATE_NOTIFICATION_FOLDED_KINDS as readonly NotificationKind[]).includes(kind);
  return { candidate, staff };
}

/**
 * `notification_deliveries.subject_kind` — what the notification is ABOUT. A profile-view notification's
 * subject is the viewing ORGANIZATION (never the individual viewer in Stage1); `candidacy_stage_changed`'s is
 * the candidacy ref; `message_received`'s is the thread; `agreement_recorded`'s is the agreement record
 * (ADR-0229). The same vocabulary names a thread's subject (`threads.subject_kind`, the copy of the chat's
 * current topic), so a topic kind and a notification subject kind are one word.
 */
export const CORE_NOTIFICATION_SUBJECT_KINDS = [
  "person",
  "job",
  "organization",
  "candidacy",
  "thread",
  "webhook_endpoint",
  "agreement",
] as const;
export type CoreNotificationSubjectKind = (typeof CORE_NOTIFICATION_SUBJECT_KINDS)[number];

const CORE_NOTIFICATION_SUBJECT_KIND_DESCRIPTION =
  'What the notice concerns. person refers to a candidate, job to a posting, organization to a company, "candidacy" to a selection, thread to a chat, webhook_endpoint to a webhook and agreement to terms agreed independently of a job.';

/**
 * The subject kinds a loaded module adds with its kinds, as a type — the
 * {@link NotificationKindExtensions} arrangement for the subject vocabulary.
 */
// biome-ignore lint/suspicious/noEmptyInterface: the merge target has to be an interface, and it is empty until a module merges into it.
export interface NotificationSubjectKindExtensions {}

/** `notification_deliveries.subject_kind` — a core subject kind, or one a loaded module added. */
export type NotificationSubjectKind =
  | CoreNotificationSubjectKind
  | Extract<keyof NotificationSubjectKindExtensions, string>;

function isCoreNotificationSubjectKind(kind: string): kind is CoreNotificationSubjectKind {
  return (CORE_NOTIFICATION_SUBJECT_KINDS as readonly string[]).includes(kind);
}

/**
 * The core subject kinds alone, as a validator — the vocabulary a chat's
 * topic and a candidate-side contract share. A subject kind a module adds
 * names something of that module's own, which a chat is never about.
 */
export const coreNotificationSubjectKindSchema = z
  .enum(CORE_NOTIFICATION_SUBJECT_KINDS)
  .describe(CORE_NOTIFICATION_SUBJECT_KIND_DESCRIPTION);

/** The subject kinds the added kinds brought with them, each once, with its own sentence. */
function addedNotificationSubjectKinds(): readonly (readonly [
  name: string,
  description: string,
])[] {
  const added = new Map<string, string>();
  for (const { subjectKind, subjectDescription } of readNotificationKindAdditions()) {
    if (subjectDescription !== undefined && !added.has(subjectKind)) {
      added.set(subjectKind, subjectDescription);
    }
  }
  return [...added];
}

/** Every notification subject kind of this process: the core ones, then the added ones. */
export function notificationSubjectKinds(): readonly NotificationSubjectKind[] {
  return [
    ...CORE_NOTIFICATION_SUBJECT_KINDS,
    ...addedNotificationSubjectKinds().map(([name]) => name as NotificationSubjectKind),
  ];
}

/** The validator over every subject kind of this process; resolved once, like {@link notificationKindSchema}. */
export const notificationSubjectKindSchema: z.ZodType<
  NotificationSubjectKind,
  NotificationSubjectKind
> = z.lazy(() =>
  z
    .enum(notificationSubjectKinds() as [NotificationSubjectKind, ...NotificationSubjectKind[]])
    .describe(
      describedWithAdditions(
        CORE_NOTIFICATION_SUBJECT_KIND_DESCRIPTION,
        addedNotificationSubjectKinds(),
      ),
    ),
);

/** A kind whose subject is person data: delivery must pass the disclosure gate. */
export interface GatedNotificationDisclosure {
  gated: true;
  /** The visibility level the recipient organization must hold to be notified. */
  minimumLevel: VisibilityLevel;
}

/** A kind whose subject discloses no person data — no gate consultation. */
export interface UngatedNotificationDisclosure {
  gated: false;
}

/** Per-kind spec: the subject kind(s) and the disclosure posture. */
export interface NotificationKindSpec {
  subjectKind: NotificationSubjectKind;
  /**
   * Only the primary axis may identify a person because it determines the disclosure
   * check. Requests tied to agreed terms may use the agreement in place of a job
   * (ADR-0229).
   */
  additionalSubjectKinds?: readonly Exclude<NotificationSubjectKind, "person">[];
  /**
   * A PERSON-subject kind whose event is nonetheless about one job: the fire
   * point holds the job and hands it over as `subject.jobId`, so the event
   * resolves to a job axis (ADR-0187) even though the row's subject is the
   * person. Only meaningful on `subjectKind: "person"` — a job or candidacy
   * subject resolves its job from the subject itself, and a thread subject's
   * event carries the job of the period its line was written in, the same
   * way, without a flag on the kind.
   */
  jobScoped?: true;
  /**
   * An ORGANIZATION-subject kind whose event is nonetheless about one seat —
   * a job, or a record of agreed terms: the fire point holds the seat and
   * hands it over as `subject.seat`, and an event of the kind without one is
   * refused. The seat is what a staff read of the delivery log judges the row
   * by (ADR-0149); it is never the job axis (ADR-0187) — the row's `job_id`
   * stays empty, so the kind still reaches no job webhook. Only meaningful on
   * `subjectKind: "organization"`.
   */
  seatScoped?: true;
  /**
   * A module may send staff an in-app notification without a settings row. Mark that
   * recipient realm in {@link notificationKindSpec} so delivery does not fall back to a
   * candidate address or allow personal webhook subscriptions. Keep these kinds out of
   * the staff mail and push catalog: one that goes out brings its own words in `send`.
   */
  recipientRealm?: "staff";
  /**
   * A kind whose fire point retired, so no new row of it is ever written
   * again. The vocabulary member and the reading of already-delivered rows
   * stay (ADR-0068: capture vocabulary is additive-only), the delivery
   * vocabulary ({@link jobScopedNotificationKinds}) keeps it, and the
   * subscription offer ({@link subscribableJobScopedNotificationKinds}) drops
   * it, so a new webhook can no longer pick an event that never comes. A kind
   * a loaded module adds never carries it ({@link notificationKindSpec}).
   */
  dormant?: true;
  disclosure: GatedNotificationDisclosure | UngatedNotificationDisclosure;
}

/**
 * The exhaustive core-kind→spec mapping, expressed as plain data and pure
 * functions: adding a kind to {@link CORE_NOTIFICATION_KINDS} without a mapping
 * here fails typecheck. Person-subject kinds are gated at `anonymous` or
 * higher — a organization that may not see the person at `anonymous` is never
 * notified about them; deny-by-default leaves no trace. Not published by the
 * package: a reader outside this file asks {@link notificationKindSpec}, which
 * answers for the added kinds as well.
 */
export const NOTIFICATION_KIND_MAP: Readonly<Record<CoreNotificationKind, NotificationKindSpec>> = {
  new_candidate: {
    // Dormant: the application door that fanned it out retired — the record
    // opens on the employer's own proposal, so no "application arrived" event
    // exists; it also left the preference rows.
    subjectKind: "person",
    dormant: true,
    disclosure: { gated: true, minimumLevel: "anonymous" },
  },
  profile_view: {
    subjectKind: "organization",
    disclosure: { gated: false },
  },
  recommendation: {
    // Dormant: its fire point belongs to the recommendation MCP, which does
    // not publish it.
    subjectKind: "person",
    dormant: true,
    disclosure: { gated: true, minimumLevel: "anonymous" },
  },
  message_received: {
    // The delivery row carries no person data (subject = the thread); the
    // message body renders at read time behind the participant check.
    subjectKind: "thread",
    disclosure: { gated: false },
  },
  proposal_received: {
    // A company proposed one or several of its published jobs to the person
    // (product canon §3 4.): ONE delivery per proposal, whose subject is the
    // proposing ORGANIZATION: one delivery may carry several jobs (each the
    // pair's match card) and the terms row (the company's one seat,
    // `/decisions/proposal/<organizationId>`), so it names no single job. No
    // person data crosses, and job webhooks never carry it. The fire point
    // hands over the ONE seat the delivery's key points at (`subject.seat`):
    // the first job awaiting an answer, or the terms record when the terms
    // wait alone.
    subjectKind: "organization",
    seatScoped: true,
    disclosure: { gated: false },
  },
  mutual_interest: {
    // The subject person is the candidate of
    // the mutual pair, so the candidate recipient is intra-organization-allowed and
    // a future cross-organization employer-side recipient is gated with zero new
    // gating code. The pair's job is the event's job axis (subject.jobId).
    subjectKind: "person",
    jobScoped: true,
    disclosure: { gated: true, minimumLevel: "anonymous" },
  },
  interview_schedule_updated: {
    // A slot was proposed / confirmed /
    // cancelled on the candidate's own candidacy — the subject is the
    // candidacy ref, no person data crosses; the detail renders at read time.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  candidacy_stage_changed: {
    // The candidate's own candidacy moved
    // stage — subject is the candidacy, no person data crosses; the detail
    // renders at read time behind the existing candidacy read faces.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  job_published: {
    // A posting went live: subject is the job — public-by-intent
    // content, no person data. Recipient is the publishing actor.
    subjectKind: "job",
    disclosure: { gated: false },
  },
  webhook_endpoint_disabled: {
    // The auto-disable breaker tripped: subject is the endpoint config,
    // recipient its registering actor — no person data. Published to in_app
    // ONLY (a dead webhook cannot carry its own alert). A job's endpoint
    // hands its job over as the seat (`subject.seat`); a person's own
    // endpoint has none, so the kind is not seat-scoped.
    subjectKind: "webhook_endpoint",
    disclosure: { gated: false },
  },
  evaluation_requested: {
    // Tells a same-organization staff member they
    // were asked to evaluate candidates against a job — the subject is the
    // job, so no person data crosses; the candidate set renders at read time
    // behind the request-detail visibility check. A request about an
    // interview on the agreed terms names the record instead (ADR-0229).
    subjectKind: "job",
    additionalSubjectKinds: ["agreement"],
    disclosure: { gated: false },
  },
  evaluation_reminder: {
    // The agent's collection reminder for a still-unsubmitted evaluation
    // request — evaluation_requested-shaped: same-organization staff
    // recipient, subject is the job, so no person data crosses; the
    // request set renders at read time behind the request-detail
    // visibility check. Rides email/push FOLDED onto the
    // `evaluation_requested` preference row
    // (NOTIFICATION_PREFERENCE_KIND_FOLDS). The agreed-terms
    // request names the record instead of a job (ADR-0229).
    subjectKind: "job",
    additionalSubjectKinds: ["agreement"],
    disclosure: { gated: false },
  },
  candidacy_advance_pending: {
    // Both periodic scans use `seatStaffAddressees` to notify the job's
    // owners or the staff who receive notices for the agreement. The queue
    // requires an assigned job owner, so a selection on agreed terms can
    // trigger this notice without appearing in anyone's queue.
    // Only the candidacy reference travels as the subject. Readers load
    // details at read time. Staff preferences govern email and push.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  interview_slot_responded: {
    // The candidate responded to a proposed interview slot. Acceptance and decline both matter; inability to
    // attend after confirmation is especially important. Recipients are the job's owners (decision parity with the
    // schedule arm), subject is the candidacy ref. Rides
    // email/push FOLDED onto the `interview_schedule_updated` preference row
    // (NOTIFICATION_PREFERENCE_KIND_FOLDS) — one schedule switch,
    // never a double ring.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  interview_cancelled: {
    // A CONFIRMED interview was cancelled (product canon §3 8: recorded with
    // who and when, reaching the other party as that fact, no reason asked).
    // The company's cancellation goes to the candidate (dedupe
    // `<slotId>:cancelled`); the candidate's goes to the seat's owners
    // (`<slotId>:cancelled:staff`, the schedule arm's forward set). Subject
    // is the candidacy ref — the `interview_schedule_updated` posture, whose
    // preference row it also rides on both sides
    // (NOTIFICATION_PREFERENCE_KIND_FOLDS); no person data crosses, the
    // start, the side and the candidate's words render at send time.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  counter_request_received: {
    // Dormant: the terms-consultation lane retired with its screens and tools
    // (ADR-0135); it also left the staff preference rows.
    subjectKind: "job",
    dormant: true,
    disclosure: { gated: false },
  },
  counter_request_resolved: {
    // Dormant: the candidate-side twin of the above.
    subjectKind: "job",
    dormant: true,
    disclosure: { gated: false },
  },
  interview_completed: {
    // After the slot's effective end, notify the candidate and the seat's owners. This
    // also prompts the candidate to decide whether to continue. Send only the candidacy
    // reference and resolve addresses in each recipient's realm.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  interview_result_recorded: {
    // The counterpart recorded a POSITIVE interview result (candidate
    // continue / employer passed). Negative inputs never fire this
    // kind (ADR-0084 suppresses negative notifications: withdraw/declined ride only the existing
    // terminal transition surfaces). Subject is the candidacy ref.
    // Announcement class (ADR-0147): in_app + webhook only — the receiver's
    // own decision arrives separately as interview_completed.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  interview_reminder: {
    // Before the interview, notify the candidate, owners and interviewers once per slot,
    // window and recipient, even when roles overlap. Resolve addresses by realm and
    // render the current start time when sending or displaying the notice.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  interview_debrief_reminder: {
    // The debrief re-ask: the candidate's continue decision is
    // still unanswered after the interview's effective end — the periodic
    // scan re-pins the CANDIDATE only (the hiring side already carries
    // `candidacy_advance_pending` and the evaluation reminders over the
    // same moment), at most twice per seat slot (ordinal dedupe over the
    // slot's fold columns). Subject is the candidacy ref — the
    // `interview_completed` posture, whose preference row it also rides
    // (NOTIFICATION_PREFERENCE_KIND_FOLDS); no person data crosses.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  interview_slot_response_nudge: {
    // An unresponded proposed slot is nearing its start — the
    // periodic nudge scan re-pins the candidate's response decision, once per
    // slot×window (the dedupe ledger). Subject is the candidacy ref — no
    // person data crosses; the start time renders at send time (email) or
    // read time.
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  interview_slot_confirmation_nudge: {
    // As an accepted slot approaches, remind owners to confirm. Interviewer
    // assignments alone do not trigger this reminder. Like the response
    // reminder, it concerns the candidacy. Email and push use
    // `interview_schedule_updated` and the owner's staff sign-in (ADR-0164).
    subjectKind: "candidacy",
    disclosure: { gated: false },
  },
  material_disclosure_opened: {
    // A selection milestone auto-opened the candidate's material(s) to an
    // organization (ADR-0159) — recipient is the candidate, subject is the
    // ORGANIZATION that gained access (the profile_view posture): no person
    // data crosses, and which materials opened renders at read time on the
    // candidate's own faces (the shelf and /privacy). Announcement class
    // (ADR-0147): in_app + webhook only — the open executes the candidate's
    // own standing policy; explicit grants never fire it. The fire point
    // hands over the seat of the milestone that opened them (`subject.seat`).
    subjectKind: "organization",
    seatScoped: true,
    disclosure: { gated: false },
  },
  material_request_received: {
    // A material request awaits the candidate's answer (ADR-0163) —
    // recipient is the candidate, subject is the SEAT the ask rides — the
    // job, or the agreed terms (ADR-0229): no person data crosses, the
    // request detail renders at read time on the candidate's own decision
    // surface.
    subjectKind: "job",
    additionalSubjectKinds: ["agreement"],
    disclosure: { gated: false },
  },
  material_request_answered: {
    // An adhoc ask arrived where the candidate's record already opens a
    // material to the asker — the "leave a notification, ask
    // nothing" receipt (principle 3): same axes as material_request_received,
    // candidate recipient, seat subject.
    subjectKind: "job",
    additionalSubjectKinds: ["agreement"],
    disclosure: { gated: false },
  },
  material_request_resolved: {
    // The candidate shared or declined — employer-side receipt; the outcome
    // itself renders on the room's request list, seat subject as above.
    subjectKind: "job",
    additionalSubjectKinds: ["agreement"],
    disclosure: { gated: false },
  },
  agreement_recorded: {
    // A company recorded that terms were agreed independently of any job
    // posting (product canon §3 6., ADR-0229): ONE delivery per record, whose
    // subject is the agreement record itself — the person's decision seat
    // (`/decisions/agreement/<agreementId>`). The record carries no terms and
    // no person data; it belongs to no job, so job webhooks never carry it.
    subjectKind: "agreement",
    disclosure: { gated: false },
  },
  agreement_answered: {
    // The candidate answered "proceed with this agreement": the chat's topic
    // became the agreed terms. Employer side; the subject is the pair's chat
    // (the `message_received` posture — the one subject whose landing is the
    // thread room). The answer is a line of the agreed-terms period, so its
    // event carries no job: the delivery carries `job_id = NULL` and reaches
    // no job webhook.
    subjectKind: "thread",
    disclosure: { gated: false },
  },
  proposal_requested: {
    // The candidate asked the company, from the pair's open chat, to propose
    // another job (product canon §3 6., ADR-0231). Employer side; the subject
    // is the pair's chat, the `agreement_answered` posture: the request is
    // a move on the pair, not on a job, so its event carries a job only when
    // the period the request was written in is on one (a request written on
    // agreed terms carries `job_id = NULL`).
    // The request closes with the company's next proposal — no answer row.
    subjectKind: "thread",
    disclosure: { gated: false },
  },
};

/**
 * One notification kind a loaded module adds beside the core ones — plain
 * data, handed to {@link installNotificationKinds} once at boot.
 *
 * What an added kind can be is narrower than what a core kind can be, and the
 * entry has no field to widen it: its recipient is always the organization's
 * staff, its subject is never a person, and it passes no disclosure gate
 * because it carries nothing the gate guards. So it never reaches a
 * candidate or a candidate's own webhook endpoint. It rides the in-app log,
 * a job's webhook when its subject belongs to a job, and email and push only
 * when its entry has {@link send}.
 */
export interface NotificationKindAddition {
  /** The kind's name: lowercase letters, digits and `_`, starting with a letter; never a core kind's name. */
  readonly kind: string;
  /** What the receiving staff member must now do — one of {@link NOTIFICATION_WORK_CLASSES}. */
  readonly workClass: NotificationWorkClass;
  /**
   * What the kind is about: a core subject kind other than `person`, or a
   * subject kind of the module's own, named like a kind. A subject kind of
   * the module's own belongs to no job.
   */
  readonly subjectKind: string;
  /** One English sentence for the machine-readable contracts, appended to the kind enum's description. */
  readonly description: string;
  /** The same for a subject kind of the module's own: required with one, refused with a core one. */
  readonly subjectDescription?: string;
  /** The kind's name for a person to read, in every language the product speaks: each of them, and no other. */
  readonly displayName: Readonly<Record<SupportedLocale, string>>;
  /** How it goes out by email and push. Without it, it goes out by neither. */
  readonly send?: NotificationKindSend;
}

const ADDITION_NAME_FORM = /^[a-z][a-z0-9_]*$/;
const ADDITION_FIELDS = [
  "kind",
  "workClass",
  "subjectKind",
  "description",
  "subjectDescription",
  "displayName",
  "send",
];

/** Check one entry and return it in the stored shape, or throw naming the entry. */
function checkedNotificationKindAddition(
  entry: unknown,
  index: number,
  taken: ReadonlySet<string>,
  subjectDescriptions: ReadonlyMap<string, string>,
  settingsLabels: ReadonlyMap<string, AddedNotificationSettingsRow["label"]>,
): StoredNotificationKindAddition {
  const named = isRecord(entry) && typeof entry.kind === "string" ? ` ("${entry.kind}")` : "";
  const refuse = (reason: string): never => {
    throw new Error(`Notification kind addition #${index}${named}: ${reason}`);
  };
  if (!isRecord(entry)) return refuse("an entry is an object.");
  const { kind, workClass, subjectKind, description, subjectDescription, displayName, send } =
    entry;
  const unknownField = Object.keys(entry).find((field) => !ADDITION_FIELDS.includes(field));
  if (unknownField !== undefined) {
    return refuse(
      `"${unknownField}" is not a field of an entry. An added kind is always addressed to staff, is never about a person and passes no disclosure gate; an entry cannot say otherwise.`,
    );
  }
  if (typeof kind !== "string" || !ADDITION_NAME_FORM.test(kind)) {
    return refuse("kind is lowercase letters, digits and _, starting with a letter.");
  }
  if (isCoreNotificationKind(kind)) return refuse("kind is the name of a core kind.");
  if (kind in Object.prototype) {
    return refuse("kind is a name every object already has, which a lookup by kind would mistake.");
  }
  if (taken.has(kind)) return refuse("kind appears twice in the bundle.");
  if (
    typeof workClass !== "string" ||
    !(NOTIFICATION_WORK_CLASSES as readonly string[]).includes(workClass)
  ) {
    return refuse(`workClass is one of ${NOTIFICATION_WORK_CLASSES.join(", ")}.`);
  }
  if (typeof subjectKind !== "string" || !ADDITION_NAME_FORM.test(subjectKind)) {
    return refuse("subjectKind is lowercase letters, digits and _, starting with a letter.");
  }
  if (subjectKind === "person") {
    return refuse("subjectKind is person. An added kind is never about a person.");
  }
  if (subjectKind in Object.prototype) {
    return refuse("subjectKind is a name every object already has.");
  }
  if (!isFilled(description)) return refuse("description is one sentence, not empty.");
  const ownSubject = !isCoreNotificationSubjectKind(subjectKind);
  if (ownSubject && !isFilled(subjectDescription)) {
    return refuse(
      `subjectKind "${subjectKind}" is not a core subject kind, so the entry needs a subjectDescription.`,
    );
  }
  if (!ownSubject && subjectDescription !== undefined) {
    return refuse(
      `subjectKind "${subjectKind}" is a core subject kind, which already has its description.`,
    );
  }
  const told = subjectDescriptions.get(subjectKind);
  if (ownSubject && told !== undefined && told !== subjectDescription) {
    return refuse(
      `subjectKind "${subjectKind}" has a different subjectDescription in another entry.`,
    );
  }
  if (!isRecord(displayName)) return refuse("displayName is an object keyed by locale.");
  const strayLocale = Object.keys(displayName).find(
    (locale) => !(SUPPORTED_LOCALES as readonly string[]).includes(locale),
  );
  if (strayLocale !== undefined) {
    return refuse(`displayName has "${strayLocale}", which is not a language the product speaks.`);
  }
  const names: Record<string, string> = {};
  for (const locale of SUPPORTED_LOCALES) {
    const name = displayName[locale];
    if (!isFilled(name)) return refuse(`displayName has no name for "${locale}".`);
    names[locale] = name;
  }
  return {
    kind,
    workClass,
    subjectKind,
    description,
    ...(ownSubject && typeof subjectDescription === "string" ? { subjectDescription } : {}),
    displayName: names,
    ...(send === undefined
      ? {}
      : {
          send: checkedNotificationKindSend(send, {
            workClass,
            isCoreKind: isCoreNotificationKind,
            labels: settingsLabels,
            refuse,
          }),
        }),
  };
}

/**
 * Add notification kinds beside the core ones — the one way in, meant to be
 * called once per process, at its boot, before anything reads the vocabulary
 * (the entries are a loaded module's bundle; an empty array is a process with
 * the core kinds only).
 * Every entry is checked before any is kept, so a bundle with one bad entry
 * adds nothing, and the error names the entry.
 *
 * The additions are fixed from the first read of the composed vocabulary on:
 * calling this again with the same entries changes nothing, and with
 * different ones it throws. A process that never calls it — a script, a
 * test, a browser — has the core kinds, and refuses an added kind like any
 * unknown one.
 */
export function installNotificationKinds(entries: readonly unknown[]): void {
  if (!Array.isArray(entries)) {
    throw new Error("Notification kind additions are an array of entries.");
  }
  const taken = new Set<string>();
  const subjectDescriptions = new Map<string, string>();
  const settingsLabels = new Map<string, AddedNotificationSettingsRow["label"]>();
  const additions = entries.map((entry, index) => {
    const addition = checkedNotificationKindAddition(
      entry,
      index,
      taken,
      subjectDescriptions,
      settingsLabels,
    );
    const settingsRow = addition.send?.control.settingsRow;
    if (settingsRow !== undefined) settingsLabels.set(settingsRow.key, settingsRow.label);
    taken.add(addition.kind);
    if (addition.subjectDescription !== undefined) {
      subjectDescriptions.set(addition.subjectKind, addition.subjectDescription);
    }
    return addition;
  });
  putNotificationKindAdditions(additions);
}

/** The added kind of that name, with its fields typed as the checks left them. */
function addedNotificationKind(kind: string): {
  workClass: NotificationWorkClass;
  subjectKind: NotificationSubjectKind;
  displayName: NotificationKindAddition["displayName"];
} {
  const addition = readNotificationKindAdditions().find((entry) => entry.kind === kind);
  if (addition === undefined) {
    throw new RangeError(`"${kind}" is not a notification kind of this process.`);
  }
  return {
    workClass: addition.workClass as NotificationWorkClass,
    subjectKind: addition.subjectKind as NotificationSubjectKind,
    displayName: addition.displayName as NotificationKindAddition["displayName"],
  };
}

/** Describe a delivery using only the vocabulary registered in this process. */
export function notificationKindMeaning(kind: NotificationKind): string {
  const name: string = kind;
  if (isCoreNotificationKind(name)) return CORE_NOTIFICATION_KIND_MEANINGS[name];
  return `The notice reported ‘${addedNotificationKind(name).displayName.en}’.`;
}

/**
 * One kind's spec — the read every consumer outside this file goes through.
 * A core kind answers from the core mapping; an added kind's spec is derived
 * from its entry and has one shape: staff recipient, its declared subject, no
 * disclosure gate.
 */
export function notificationKindSpec(kind: NotificationKind): NotificationKindSpec {
  const name: string = kind;
  if (isCoreNotificationKind(name)) return NOTIFICATION_KIND_MAP[name];
  return {
    subjectKind: addedNotificationKind(name).subjectKind,
    recipientRealm: "staff",
    disclosure: { gated: false },
  };
}

/**
 * The added kinds' names for a person to read, in one language, keyed by
 * kind. The core kinds are not here: their names live in the web app's own
 * catalog.
 */
export function addedNotificationKindDisplayNames(
  locale: SupportedLocale,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    readNotificationKindAdditions().flatMap(({ kind, displayName }) => {
      const name = displayName[locale];
      return name === undefined ? [] : [[kind, name]];
    }),
  );
}

function belongsToOneJob(spec: NotificationKindSpec): boolean {
  const subjects: readonly NotificationSubjectKind[] = [
    spec.subjectKind,
    ...(spec.additionalSubjectKinds ?? []),
  ];
  return (
    subjects.some(
      (subject) => subject === "job" || subject === "candidacy" || subject === "thread",
    ) ||
    (spec.subjectKind === "person" && spec.jobScoped === true)
  );
}

/**
 * The kinds whose events belong to ONE job (ADR-0187) — the only kinds a job
 * webhook endpoint can ever receive, DERIVED from the kind specs rather than
 * listed: a job or candidacy subject resolves its job from the subject, and
 * a thread subject's event or a job-scoped person kind's carries it as
 * `subject.jobId`. Organization and
 * endpoint subjects belong to no job and never reach a webhook,
 * and neither does a subject kind a module added. Order follows
 * {@link notificationKinds} so the derived set is stable.
 */
export function jobScopedNotificationKinds(): readonly NotificationKind[] {
  return notificationKinds().filter((kind) => belongsToOneJob(notificationKindSpec(kind)));
}

export function isJobScopedNotificationKind(kind: NotificationKind): boolean {
  return jobScopedNotificationKinds().includes(kind);
}

/**
 * True for a kind whose fire point retired ({@link NotificationKindSpec.dormant}):
 * already-delivered rows of it still read, no new row is ever written. An
 * added kind is never dormant — a module that retires a kind removes it.
 */
export function isDormantNotificationKind(kind: NotificationKind): boolean {
  return notificationKindSpec(kind).dormant === true;
}

/**
 * The kinds a NEW job webhook subscription may name: the job-scoped kinds
 * ({@link jobScopedNotificationKinds}, the delivery vocabulary and the
 * reading of stored filters, which keep every member) minus the dormant ones,
 * in the same order. The offer and the input gate read this; the delivery
 * channel and a stored row's inspection keep reading the full set, so an
 * endpoint saved with a dormant kind stays readable and the kind merely
 * leaves the picker.
 */
export function subscribableJobScopedNotificationKinds(): readonly NotificationKind[] {
  return jobScopedNotificationKinds().filter((kind) => !isDormantNotificationKind(kind));
}

/**
 * The kinds whose external delivery may address a CANDIDATE recipient — the
 * only kinds a person-axis webhook endpoint can ever subscribe to. DERIVED
 * from the realm eligibility rather than listed (the
 * {@link jobScopedNotificationKinds} shape): a new candidate-receivable
 * kind joins automatically, a staff-only kind never appears. The set may be
 * generous — the delivery fan-out's recipient pin (only the person's OWN
 * events reach their endpoints) is the final filter, so an over-wide
 * subscription subscribes to nothing extra. Order follows the kind enum so
 * the derived set is stable. Derived from the CORE kinds on purpose: an added
 * kind is always addressed to staff, so nothing a module adds can enter it.
 */
export const CANDIDATE_NOTIFICATION_RECIPIENT_KINDS: readonly NotificationKind[] =
  CORE_NOTIFICATION_KINDS.filter((kind) => notificationRecipientRealmsFor(kind).candidate);

/**
 * The axes of the seat an event may name (`subject.seat`): a job, or a
 * record of agreed terms (ADR-0229).
 */
const NOTIFICATION_SEAT_KINDS = ["job", "agreement"] as const;

/**
 * The subject kinds whose events may name a seat: the organization, and an
 * endpoint — a job's endpoint is the job's, as visible as the job
 * (ADR-0187), while a person's own endpoint belongs to no job and names none.
 */
const SEAT_CARRYING_SUBJECT_KINDS: readonly string[] = [
  "organization",
  "webhook_endpoint",
] satisfies readonly CoreNotificationSubjectKind[];

/**
 * The kinds whose events must name their seat
 * ({@link NotificationKindSpec.seatScoped}), in {@link notificationKinds}
 * order. A row of one of these kinds that names no seat was written before
 * the kinds carried one.
 */
export function seatScopedNotificationKinds(): readonly NotificationKind[] {
  return notificationKinds().filter((kind) => notificationKindSpec(kind).seatScoped === true);
}

/** The subject block of a {@link notificationEventSchema} event. */
export const notificationSubjectSchema = z
  .strictObject({
    kind: notificationSubjectKindSchema,
    ref: z
      .uuid()
      .describe(
        "For a person, use the candidate reference. Otherwise use the ID of the posting, company, selection, chat, webhook or agreement that triggered the notification.",
      ),
    ownerOrganizationId: z
      .uuid()
      .optional()
      .describe("Company ID for checking access. Required only for a person. Omit otherwise."),
    jobId: z
      .uuid()
      .optional()
      .describe(
        "Job ID for a job-specific notice about a person or the job discussed in a chat at the time of the message. Omit for other subjects or a chat without a job.",
      ),
    seat: z
      .strictObject({
        kind: z
          .enum(NOTIFICATION_SEAT_KINDS)
          .describe("job for a posting or agreement for terms independent of a posting."),
        ref: z.uuid().describe("ID of the job or agreement associated with the notice."),
      })
      .optional()
      .describe(
        "Job or agreement that determines staff access. Only for company and webhook subjects. Required for proposal_received and material_disclosure_opened. Omit for personal webhooks. This setting does not route webhooks.",
      ),
  })
  .describe("The subject of a notification: what it is about, by opaque reference only.");

/**
 * The strict, versioned input contract of the notification seam — everything
 * `publishNotification` accepts. PII-free by construction: humans appear only
 * as opaque `subject_token` uuids, never names/emails/person FKs; content is
 * rendered at read time through the disclosure gate, never stored.
 */
export const notificationEventSchema = z
  .strictObject({
    schemaVersion: schemaVersionV5Schema,
    kind: notificationKindSchema,
    organizationId: z
      .uuid()
      .describe("Company ID for this event, even when the candidate is the recipient."),
    recipientToken: z
      .uuid()
      .describe("Recipient reference. Use the recipient token, never a person ID."),
    addressedTo: z
      .enum(NOTIFICATION_ADDRESSEES)
      .describe(
        "Recipient role for this notice. candidate means the person concerned, staff a member of the company.",
      ),
    subject: notificationSubjectSchema,
    dedupeKey: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Idempotency key: a delivery with the same (recipient, kind, channel, dedupeKey) is published at most once, service-globally — safe for job retries.",
      ),
    occurredAt: z.date().describe("When the triggering event happened."),
  })
  .superRefine((event, ctx) => {
    if (
      event.addressedTo === "candidate" &&
      notificationKindSpec(event.kind).recipientRealm === "staff"
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["addressedTo"],
        message: `kind "${event.kind}" is addressed to staff only`,
      });
    }
    if (event.subject.kind === "person" && event.subject.ownerOrganizationId == null) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "ownerOrganizationId"],
        message: "person subjects require ownerOrganizationId (the disclosure gate needs it)",
      });
    }
    if (event.subject.kind !== "person" && event.subject.ownerOrganizationId != null) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "ownerOrganizationId"],
        message: "only person subjects carry ownerOrganizationId",
      });
    }
    if (
      event.subject.kind !== "person" &&
      event.subject.kind !== "thread" &&
      event.subject.jobId != null
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "jobId"],
        message:
          "only person and thread subjects carry jobId (other subjects resolve their job from the ref)",
      });
    }
    if (!SEAT_CARRYING_SUBJECT_KINDS.includes(event.subject.kind) && event.subject.seat != null) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "seat"],
        message: "only organization and webhook_endpoint subjects carry seat",
      });
    }
    if (event.subject.seat == null && notificationKindSpec(event.kind).seatScoped === true) {
      ctx.addIssue({
        code: "custom",
        path: ["subject", "seat"],
        message: `kind "${event.kind}" requires subject.seat (the job or agreement the event is about)`,
      });
    }
  })
  .describe(
    "Notification event. Use references only. The reader's current access determines which details appear.",
  );
export type NotificationEvent = z.infer<typeof notificationEventSchema>;

/**
 * A persisted delivery row, as handed to a channel (camelCase mirror of a
 * `notification_deliveries` row). Deliberately has NO payload/body — the
 * absence is the lock: rows stay PII-free and survive erasure as unlinkable
 * pseudonymous events (ADR-0064); readers render content through the gate.
 */
export interface NotificationDeliveryRecord {
  id: string;
  /** The organization the notification belongs to (the employer side of the event). */
  organizationId: string;
  /**
   * The job the event belongs to, resolved once at publish (ADR-0187), or
   * `null` for an event that belongs to no job — the webhook channel's axis.
   */
  jobId: string | null;
  /** The recipient's opaque subject_token. */
  recipientToken: string;
  /**
   * The side the publisher addressed the notification to; `null` or absent on
   * a row published before the side was recorded.
   */
  addressedTo?: NotificationAddressee | null;
  kind: NotificationKind;
  channel: NotificationChannelName;
  subjectKind: NotificationSubjectKind;
  subjectRef: string;
  dedupeKey?: string | null;
  occurredAt: Date;
}

/**
 * Each row of `list_notification_deliveries` explains its kind without
 * adding a message body or a recipient token (ADR-0068).
 * A person's connection sees only that person's candidate rows, while a company
 * connection reads its organization's rows, including those addressed to
 * candidates, so the row names the role of the recipient and never who the
 * recipient is. Content is re-fetched through the authenticated read faces,
 * so the disclosure gate stays impossible to bypass.
 */
export const notificationDeliveryEntrySchema = z
  .strictObject({
    id: z.uuid().describe("ID of this notification delivery."),
    kind: notificationKindSchema.describe(
      "Stable key for filtering notifications. See kindMeaning for the event.",
    ),
    // unbounded-string: the server uses only fixed text or a display name from a registered module (ADR-0153).
    kindMeaning: writtenBy("matchwire", z.string().regex(/\S/)).describe(
      "What happened at the time of the notice, in English.",
    ),
    channel: notificationChannelSchema,
    addressedTo: z
      .enum(NOTIFICATION_ADDRESSEES)
      .nullable()
      .describe(
        "Intended recipient. candidate means the person concerned. staff means a member of the company, such as an owner, assignee or evaluator. Null means the recipient's role is unknown.",
      ),
    subjectKind: notificationSubjectKindSchema,
    subjectRef: writtenBy("matchwire", z.string()).describe(
      "Reference for the subjectKind above. The person reference is a token, distinct from a person ID. Read current details with the appropriate account.",
    ),
    dedupeKey: writtenBy("matchwire", z.string())
      .nullable()
      .describe("Key used to prevent duplicate deliveries, null if none."),
    occurredAt: isoDatetimeSchema().describe("When the triggering event happened (ISO 8601, UTC)."),
  })
  .describe(
    "Delivery details without message content. Read the subject separately with your current permissions.",
  );
export type NotificationDeliveryEntryOutput = z.infer<typeof notificationDeliveryEntrySchema>;

/**
 * The channel abstraction (type-only — mechanisms are reversible, only the
 * format is locked). `publishNotification` writes the delivery row FIRST,
 * then calls `deliver`: a channel failure surfaces to the caller but never
 * unwrites the row (row-first, at-least-once). Every channel that
 * {@link notificationChannelSchema} names implements this interface.
 */
export interface NotificationChannel {
  name: NotificationChannelName;
  /**
   * OPTIONAL participation predicate: consulted by
   * `publishNotification` BEFORE any delivery row is written — a channel
   * that answers `false` for this event gets NO row (the webhook channel
   * answers per job×kind endpoint match, so a job without an endpoint accrues
   * no dead capture rows). `db` is the caller's database handle (opaque
   * here — the schema package is db-free; implementations narrow it), so
   * the check rides the caller's transaction.
   */
  participates?(delivery: NotificationEvent, db: unknown): Promise<boolean>;
  /**
   * Dispatch one committed delivery row. `db` is the caller's database
   * handle (opaque — see {@link participates}): a channel that writes its
   * own operational rows (webhook fan-out) uses it so the write rides the
   * caller's transaction when the publish itself does.
   */
  deliver(delivery: NotificationDeliveryRecord, db: unknown): Promise<void>;
}

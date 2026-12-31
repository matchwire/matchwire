import {
  type AgreementRefusalReason,
  AgreementRefusedError,
  cancelInterviewSlot,
  ConfirmedSlotConflictError,
  confirmInterviewSlot,
  countEmployerThreadsByStatus,
  type EmployerThreadDetail,
  type EmployerThreadEntry,
  type EmployerThreadInterviewSlot,
  type EmployerThreadStatusCounts,
  type EmployerThreadWorkstate,
  getDb,
  getEmployerThread,
  InterestPairNotMutualError,
  InterviewSlotContactInvalidError,
  InterviewSlotDateOrderError,
  InterviewSlotInPastError,
  InterviewSlotDeclinedError,
  InterviewSlotNotFoundError,
  InterviewStartedError,
  InvalidInterviewSlotTransitionError,
  isEmployerThreadMine,
  isInterviewDone,
  isInterviewStarted,
  listEmployerThreadsPage,
  MessagingRefusedError,
  postMessage,
  proposeConversationInterviewSlot,
  readEmployerThreadRecord,
  recordAgreement,
  saveThreadWorkstate,
  staffInboxViewer,
  CandidacyRefusedError,
  ConversationEngagementNotFoundError,
  type ThreadWorkstateRefusalReason,
  ThreadWorkstateRefusedError,
  type ProposeConversationInterviewSlotInput,
} from "@matchwire/db";
import {
  type DisclosureContext,
  type JobContact,
  type MessageOrigin,
  POST_MESSAGE_INPUT_VERSION,
  type ThreadParticipantRole,
  type ThreadWorkStatus,
} from "@matchwire/schema";
import { presignPersonAvatarUrls } from "./avatar.server";
import { DEFAULT_MESSAGE_TAB, MESSAGE_TABS, type MessageTab } from "./components/message-labels";
import { clampPage, pageCountOf } from "./lib/page-param";
import { getStaffTimeZone } from "./staff-availability.server";
import { readRecordAsStaff } from "./staff-record-visibility.server";

/**
 * Server-side employer message-inbox data access (ADR-0077): React
 * Router loaders/actions call the `@matchwire/db` read model and the
 * existing choke points directly. Replies go through `postMessage` (the
 * single message writer, ADR-0069 — sender is ALWAYS the session person,
 * never impersonated) and status/assignment through `saveThreadWorkstate`
 * (the single `thread_workstates` writer) — this module adds no write path.
 */

/** Why a reply/workstate action was refused — web-tier vocabulary over the typed errors. */
export type MessageActionRefusalReason =
  | ThreadWorkstateRefusalReason
  /**
   * The session person is neither assigned staff (owner or interviewer) of the
   * chat's routing job nor an admin who can see it — the company's voice
   * (`threadEmployerVoiceSql`). On a chat that never had a job topic:
   * neither the agreement's recorder nor an admin.
   */
  | "not_thread_staff"
  /** Retired emitter for the employer side; the candidate side's own vocabulary. */
  | "not_participant"
  /**
   * The session person IS a participant, but holds the thread's CANDIDATE seat
   * — an employer-side write from that seat would forge the counterpart's voice. Surfaced
   * distinctly rather than folded into `not_participant`:
   * the finer reason is accurate for a legitimate operator and discloses only
   * what this thread's own detail view already shows.
   */
  | "not_employer_participant"
  /** The sharing-end clock closed this room — a read-only record. */
  | "thread_closed";

const MESSAGE_INBOX_PAGE_SIZE = 50;

/**
 * The team workstate as the inbox renders it: the db row plus the assignee's
 * chip URL — a presigned display raster (`presignPersonAvatarUrls`, so
 * another member's client-produced original is never behind it) or null for
 * the initials chip. Unassigned threads carry null too; the row's
 * `assigneeName` stays the chip's only gate.
 */
export interface InboxWorkstate extends EmployerThreadWorkstate {
  assigneeAvatarUrl: string | null;
}

type InboxThreadEntry = Omit<EmployerThreadEntry, "workstate"> & {
  workstate: InboxWorkstate;
};

/**
 * One slot row of the thread page, plus two serve-time judgements over the
 * shared predicates: `done` (INTERVIEW_DONE, `isInterviewDone`, ends_at-based)
 * keys the page's verdict hands on the ONE predicate the verdict verb refuses
 * by, and `started` (INTERVIEW_STARTED, `isInterviewStarted`) drops
 * the cancel hand for one sentence on the ONE predicate the cancel choke
 * refuses by. The page reads no clock of its own.
 */
type InboxThreadInterviewSlot = EmployerThreadInterviewSlot & {
  done: boolean;
  started: boolean;
};

export type InboxThreadDetail = Omit<EmployerThreadDetail, "workstate" | "interviewSlots"> & {
  workstate: InboxWorkstate;
  interviewSlots: InboxThreadInterviewSlot[];
};

/** One numbered page of the inbox: the rows, and what the range line and the pager read. */
export interface InboxThreadsPage {
  entries: InboxThreadEntry[];
  /** 1-based, after clamping into the selected tab's page count. */
  page: number;
  /** The selected tab's count — the same value its pill shows. */
  total: number;
  pageSize: number;
}

/** One batch presign over a surface's assignees, folded back onto each row's workstate. */
async function withAssigneeAvatars<Row extends { workstate: EmployerThreadWorkstate }>(
  rows: readonly Row[],
): Promise<(Omit<Row, "workstate"> & { workstate: InboxWorkstate })[]> {
  const avatarUrls = await presignPersonAvatarUrls(
    rows.flatMap((row) =>
      row.workstate.assigneePersonId === null ? [] : [row.workstate.assigneePersonId],
    ),
  );
  return rows.map((row) => ({
    ...row,
    workstate: {
      ...row.workstate,
      assigneeAvatarUrl:
        row.workstate.assigneePersonId === null
          ? null
          : (avatarUrls.get(row.workstate.assigneePersonId) ?? null),
    },
  }));
}

/**
 * One inbox page (latest activity first) plus the zero-filled tab counts.
 * The counts are read first: the selected tab's count is the list's total, so
 * the page is clamped before the one page read (`rawPage` that is not a
 * number or below 1 is the first page, past the end the last). The count and
 * the page are two reads — a thread leaving between them can return an empty
 * last page, which the face draws as its empty state.
 */
export async function loadMessageInbox(
  context: DisclosureContext,
  input: {
    /** The URL's `?page=` value, unread. */
    rawPage: string | null;
    status?: ThreadWorkStatus;
    /** "Assigned to you" filter: threads assigned to this person plus threads awaiting their reply. */
    minePersonId?: string;
    /** The session person — the mine pill count AND the ADR-0149 visibility axis. */
    viewerPersonId: string;
  },
): Promise<{ page: InboxThreadsPage; counts: EmployerThreadStatusCounts }> {
  const db = getDb();
  const counts = await countEmployerThreadsByStatus(
    db,
    context,
    staffInboxViewer(input.viewerPersonId),
  );
  const total =
    input.minePersonId !== undefined
      ? counts.mine
      : input.status !== undefined
        ? counts[input.status]
        : counts.total;
  const page = clampPage(input.rawPage, pageCountOf(total, MESSAGE_INBOX_PAGE_SIZE));
  const { entries } = await listEmployerThreadsPage(db, context, {
    viewer: staffInboxViewer(input.viewerPersonId),
    limit: MESSAGE_INBOX_PAGE_SIZE,
    offset: (page - 1) * MESSAGE_INBOX_PAGE_SIZE,
    ...(input.status !== undefined && { status: input.status }),
    ...(input.minePersonId !== undefined && { minePersonId: input.minePersonId }),
  });
  return {
    page: {
      entries: await withAssigneeAvatars(entries),
      page,
      total,
      pageSize: MESSAGE_INBOX_PAGE_SIZE,
    },
    counts,
  };
}

/**
 * Deep-link tab resolution: a pure fold the `/messages` loader unit-tests in isolation. An explicit valid
 * `?tab` ALWAYS wins (resolution only fills the default in). Without one, `threadMine` decides: `null` means no
 * thread is selected (the plain `/messages` default stays "assigned to you"), `true` keeps the mine pill,
 * `false` lands on "all" — a VISIBLE selected thread must be findable in the list's tab, never silently missing
 * from it. A thread the viewer cannot see is equally absent from
 * every tab, so it falls to "all" and the child pane 404s: ADR-0149's not-found-equivalent, not a broken promise.
 */
export function resolveInboxTab(tabParam: string | null, threadMine: boolean | null): MessageTab {
  if ((MESSAGE_TABS as readonly string[]).includes(tabParam ?? "")) {
    return tabParam as MessageTab;
  }
  if (threadMine === null) return DEFAULT_MESSAGE_TAB;
  return threadMine ? "mine" : "all";
}

/**
 * Is this thread in the viewer's "assigned to you" set? The deep-link tab resolver probes one EXISTS over the
 * SAME `minePredicate` the page and the pill use (`isEmployerThreadMine`), inside the SAME organization +
 * ADR-0149 job-visibility scope the list, the counts, and the detail read in. A nonexistent, cross-organization,
 * malformed, or invisible-job thread is one indistinguishable `false`.
 */
export async function isThreadMine(
  context: DisclosureContext,
  threadId: string,
  personId: string,
): Promise<boolean> {
  return await isEmployerThreadMine(getDb(), context, threadId, staffInboxViewer(personId));
}

/**
 * One thread with its messages, for a viewer who reads its CURRENT topic; `null` = one indistinguishable
 * not-found. The read every write on a thread checks first, and the one behind the faces that act on it
 * (the decision card's reply detail): a chat the viewer only holds a record of is `null` here.
 */
export async function loadMessageThread(
  context: DisclosureContext,
  viewerPersonId: string,
  threadId: string,
): Promise<InboxThreadDetail | null> {
  const detail = await getEmployerThread(
    getDb(),
    context,
    staffInboxViewer(viewerPersonId),
    threadId,
  );
  return detail === null ? null : await toInboxThreadDetail(detail);
}

/**
 * The thread page's read: every thread the inbox lists opens here, cut to the periods the viewer reads
 * (ADR-0149). `readsCurrentTopic: false` is a chat read as a record — the page draws the exchange and no
 * hand. A separate shape from {@link loadMessageThread} on purpose: a write's check cannot be handed this
 * one by mistake.
 */
export async function loadMessageThreadRecord(
  context: DisclosureContext,
  viewerPersonId: string,
  threadId: string,
): Promise<{ detail: InboxThreadDetail; readsCurrentTopic: boolean } | null> {
  const record = await readEmployerThreadRecord(
    getDb(),
    context,
    staffInboxViewer(viewerPersonId),
    threadId,
  );
  if (record === null) return null;
  const detail = await toInboxThreadDetail(record.thread);
  return detail === null ? null : { detail, readsCurrentTopic: record.readsCurrentTopic };
}

async function toInboxThreadDetail(
  detail: EmployerThreadDetail,
): Promise<InboxThreadDetail | null> {
  const [resolved] = await withAssigneeAvatars([detail]);
  if (resolved === undefined) return null;
  return {
    ...resolved,
    interviewSlots: resolved.interviewSlots.map((slot) => ({
      ...slot,
      done: isInterviewDone(slot),
      started: isInterviewStarted(slot),
    })),
  };
}

/** How many of the thread's latest messages the decision chat window shows — a server constant, never a query input. */
export const THREAD_WINDOW_SIZE = 3;

/** One window message: the thread page's serialized row minus the sender's person id. */
interface ThreadWindowMessage {
  id: string;
  origin: MessageOrigin;
  body: string;
  /** ISO instant. */
  createdAt: string;
  senderName: string | null;
  senderRole: ThreadParticipantRole | null;
}

/** The reply card's chat window: the thread's identity facets and its latest {@link THREAD_WINDOW_SIZE} messages, oldest first. */
export interface MessageThreadWindow {
  threadId: string;
  candidateName: string | null;
  candidatePersonId: string | null;
  messageCount: number;
  /** The viewer's saved zone; null = the display layer falls back to the device zone. */
  timeZone: string | null;
  messages: ThreadWindowMessage[];
}

/**
 * The SAME organization-scoped read the thread page makes, cut to the tail:
 * no counter requests, no avatars, no slots — the window is for replying
 * while looking at the latest exchange, not for reading the thread.
 * `null` = one indistinguishable not-found (other organization, missing,
 * malformed id, or an assignee-only job this viewer cannot see).
 */
export async function loadMessageThreadWindow(
  context: DisclosureContext,
  viewerPersonId: string,
  threadId: string,
): Promise<MessageThreadWindow | null> {
  const [detail, timeZone] = await Promise.all([
    getEmployerThread(getDb(), context, staffInboxViewer(viewerPersonId), threadId),
    getStaffTimeZone(viewerPersonId),
  ]);
  if (detail === null) return null;
  return {
    threadId: detail.threadId,
    candidateName: detail.candidateName,
    candidatePersonId: detail.candidatePersonId,
    messageCount: detail.messageCount,
    timeZone,
    messages: detail.messages.slice(-THREAD_WINDOW_SIZE).map((message) => ({
      id: message.id,
      origin: message.origin,
      body: message.body,
      createdAt: message.createdAt.toISOString(),
      senderName: message.senderName,
      senderRole: message.senderRole,
    })),
  };
}

export type MessageActionResult = { ok: true } | { refused: MessageActionRefusalReason };

/**
 * Post a plain-text reply as the session person. The seam validates
 * participanthood — a non-participant is refused typed with zero writes —
 * and notifies the candidate via the existing `message_received` path with
 * the existing dedupe.
 */
export async function replyToThread(
  context: DisclosureContext,
  input: { personId: string; threadId: string; body: string },
): Promise<MessageActionResult> {
  const db = getDb();
  // The sender doubles as the ADR-0149 visibility subject — the same staff
  // person, asked about twice. It is not what proves they may write here.
  const detail = await getEmployerThread(
    db,
    context,
    staffInboxViewer(input.personId),
    input.threadId,
  );
  if (detail === null) {
    return { refused: "thread_not_found" };
  }
  try {
    await postMessage(
      db,
      {
        schemaVersion: POST_MESSAGE_INPUT_VERSION,
        threadId: input.threadId,
        senderPersonId: input.personId,
        body: input.body,
      },
      // The employer inbox: this surface speaks for the organization's staff.
      // The thread read above is organization-scoped, NOT participant-scoped,
      // so the seam is what proves the session person holds the employer seat.
      "employer",
    );
  } catch (error) {
    // The seam refuses a sender outside the company's voice (not the job's
    // staff, not an admin who can see it), and a participant seated
    // on the CANDIDATE side, with zero writes either way. Surface the typed
    // refusals as form errors, never a 500 — a legitimate operator deserves
    // the accurate reason. Any other reason is unreachable here and rethrows.
    if (
      error instanceof MessagingRefusedError &&
      (error.reason === "not_thread_staff" ||
        error.reason === "not_participant" ||
        error.reason === "not_employer_participant" ||
        error.reason === "thread_closed")
    ) {
      return { refused: error.reason };
    }
    throw error;
  }
  return { ok: true };
}

/**
 * Why a room slot action was refused — stable codes over the DB seam's typed
 * errors; every refusal writes nothing.
 */
type ConversationSlotActionRefusalReason =
  | "conversation_engagement_not_found"
  | "pair_not_mutual"
  | "candidate_withdrawn"
  | "not_accepting"
  | "agreement_not_available"
  | "slot_date_order"
  | "slot_in_past"
  | "slot_contact_invalid"
  | "slot_not_found"
  | "confirmed_slot_conflict"
  | "invalid_slot_transition"
  | "slot_declined"
  /** The confirmed slot's start has passed — nobody changes or cancels it now. */
  | "interview_started";

export type ConversationSlotActionResult =
  | {
      ok: true;
      /** The cancel's answer: true when a CONFIRMED interview was cancelled (the terminal report), false for a proposed slot's withdrawal. */
      interview?: boolean;
    }
  | { refused: ConversationSlotActionRefusalReason };

/**
 * Propose a candidate interview slot on the thread's pair, referring to the chat's topic —
 * the job, or the agreed terms (ADR-0229) — through the ONE conversation-room
 * choke point (`proposeConversationInterviewSlot` — the entrance of the
 * selection record: engagement, MUTUAL fold or the proceed answer, seat state,
 * and date order all re-checked there; the web tier adds no second gate,
 * ADR-0077). `personId` and `topic` are the thread's own, resolved
 * SERVER-SIDE by the action, never form values.
 */
export async function proposeConversationSlotForThread(
  context: DisclosureContext,
  input: {
    topic: ProposeConversationInterviewSlotInput["topic"];
    personId: string;
    startsAt: Date;
    endsAt?: Date;
    contact?: JobContact;
  },
): Promise<ConversationSlotActionResult> {
  try {
    await proposeConversationInterviewSlot(getDb(), context, input);
    return { ok: true };
  } catch (error) {
    if (error instanceof ConversationEngagementNotFoundError) {
      return { refused: "conversation_engagement_not_found" };
    }
    // The fold, or the candidate's unrenewed withdrawal — the seam's own discriminator.
    if (error instanceof InterestPairNotMutualError) return { refused: error.reason };
    // The opening core's seat refusals: the seat is not open, or the agreed
    // terms are not this person's proceed.
    if (error instanceof CandidacyRefusedError && error.reason === "not_accepting") {
      return { refused: "not_accepting" };
    }
    if (error instanceof CandidacyRefusedError && error.reason === "agreement_not_available") {
      return { refused: "agreement_not_available" };
    }
    if (error instanceof InterviewSlotDateOrderError) return { refused: "slot_date_order" };
    if (error instanceof InterviewSlotInPastError) return { refused: "slot_in_past" };
    if (error instanceof InterviewSlotContactInvalidError) {
      return { refused: "slot_contact_invalid" };
    }
    throw error;
  }
}

/** The record-agreement action's outcome — the seam's typed refusal as a stable code. */
export type AgreementActionResult =
  | { ok: true; agreementId: string }
  | { refused: AgreementRefusalReason };

/**
 * The company's record of agreed terms independent of a job on one of its chats
 * (ADR-0229) — straight through the agreement seam, which is
 * the ONE writer of `agreements`: the actor is ALWAYS the session person
 * (never impersonated), the seam re-checks the chat (open, this
 * organization's, the actor its employer participant) and the pair's state
 * (no record awaiting an answer, the topic not already the agreement) and
 * writes nothing on refusal. No terms, no message — the fact only.
 */
export async function recordAgreementForThread(
  context: DisclosureContext,
  input: { actorPersonId: string; threadId: string },
): Promise<AgreementActionResult> {
  try {
    const result = await recordAgreement(getDb(), context, input);
    return { ok: true, agreementId: result.agreementId };
  } catch (error) {
    if (error instanceof AgreementRefusedError) return { refused: error.reason };
    throw error;
  }
}

/** Map the parent-agnostic confirm/cancel seam's typed refusals to stable codes. */
function conversationSlotRefusal(error: unknown): ConversationSlotActionResult {
  if (error instanceof InterviewSlotNotFoundError) return { refused: "slot_not_found" };
  if (error instanceof ConfirmedSlotConflictError) return { refused: "confirmed_slot_conflict" };
  if (error instanceof InvalidInterviewSlotTransitionError) {
    return { refused: "invalid_slot_transition" };
  }
  if (error instanceof InterviewSlotDeclinedError) return { refused: "slot_declined" };
  if (error instanceof InterviewStartedError) return { refused: "interview_started" };
  throw error;
}

/**
 * Confirm a proposed slot from the room (`actorPersonId` = the session
 * person, recorded for the decision-log read — the pipeline confirm's
 * posture). The parent-agnostic seam enforces the slot machine, the declined
 * mutuality gate, and one-confirmed-per-parent. The slot's record is read as
 * that person first (`readRecordAsStaff`, ADR-0149): a slot on a job they
 * cannot see is the slot nothing holds.
 */
export async function confirmConversationSlot(
  context: DisclosureContext,
  input: { slotId: string; actorPersonId: string },
): Promise<ConversationSlotActionResult> {
  if ((await readRecordAsStaff(context, input.actorPersonId, input)) === null) {
    return { refused: "slot_not_found" };
  }
  try {
    await confirmInterviewSlot(getDb(), context, input);
    return { ok: true };
  } catch (error) {
    return conversationSlotRefusal(error);
  }
}

/**
 * Cancel a slot from the room — proposed, or confirmed before its start;
 * nothing leaves cancelled. `actorPersonId` = the session person, recorded
 * as who cancelled when the slot was a confirmed interview (the confirm's
 * posture; a proposed slot's withdrawal records nobody) — and the person
 * the slot's record is read as before the write, as the confirm's is.
 */
export async function cancelConversationSlot(
  context: DisclosureContext,
  input: { slotId: string; actorPersonId: string },
): Promise<ConversationSlotActionResult> {
  if ((await readRecordAsStaff(context, input.actorPersonId, input)) === null) {
    return { refused: "slot_not_found" };
  }
  try {
    const cancelled = await cancelInterviewSlot(getDb(), context, input);
    return { ok: true, interview: cancelled.confirmedAt !== null };
  } catch (error) {
    return conversationSlotRefusal(error);
  }
}

/**
 * Check staff visibility again on write. Restrict assignment controls to the session
 * person or no assignee even though the database supports other members.
 */
export async function saveWorkstate(
  context: DisclosureContext,
  input: {
    threadId: string;
    viewerPersonId: string;
    status?: ThreadWorkStatus;
    assigneePersonId?: string | null;
  },
): Promise<MessageActionResult> {
  try {
    await saveThreadWorkstate(
      getDb(),
      context,
      {
        threadId: input.threadId,
        patch: {
          ...(input.status !== undefined && { status: input.status }),
          ...(input.assigneePersonId !== undefined && {
            assigneePersonId: input.assigneePersonId,
          }),
        },
      },
      staffInboxViewer(input.viewerPersonId),
    );
  } catch (error) {
    if (error instanceof ThreadWorkstateRefusedError) {
      return { refused: error.reason };
    }
    throw error;
  }
  return { ok: true };
}

import {
  type EmployerCandidacyDetail,
  getCandidacyForEmployer,
  getDb,
  getInterviewSlotCalendarFacts,
  getInterviewSlotParent,
  type InterviewSlotCalendarFacts,
  staffRecordViewer,
} from "@matchwire/db";
import type { DisclosureContext } from "@matchwire/schema";

/** How a staff write names the selection record it is about to change. */
export type StaffRecordRef = { candidacyId: string } | { slotId: string };

/**
 * The one read every staff-side web write passes before it writes
 * (ADR-0149): the selection record a reference names, as the SESSION's staff
 * member may see it. A slot resolves to the record it hangs off first, and
 * the record is then read through `getCandidacyForEmployer`, which composes
 * the job's staff visibility itself — so the judgment stays that one
 * predicate, and how the caller named the record never changes who may
 * operate it. `null` is one answer for a reference nothing holds, a record
 * of another organization, a record on a job this staff member cannot see,
 * and a record on an agreed-terms seat that does not exist for them — the
 * seat is its chat's readers' and its own staff's (ADR-0229).
 *
 * The read and the write that follows are two transactions: an assignment
 * removed between them is not seen by the write.
 */
export async function readRecordAsStaff(
  context: DisclosureContext,
  staffPersonId: string,
  ref: StaffRecordRef,
): Promise<EmployerCandidacyDetail | null> {
  const db = getDb();
  let candidacyId: string;
  if ("slotId" in ref) {
    const parent = await getInterviewSlotParent(db, staffRecordViewer(context), ref.slotId);
    if (parent === null) return null;
    candidacyId = parent.candidacyId;
  } else {
    candidacyId = ref.candidacyId;
  }
  return await getCandidacyForEmployer(
    db,
    context,
    { side: "staff", personId: staffPersonId },
    candidacyId,
  );
}

/** One slot's calendar facts as a staff member reads them. */
export interface StaffInterviewSlotCalendarFacts {
  /** The facts; `threadId` is the seat's chat only when this staff member can read it. */
  facts: InterviewSlotCalendarFacts;
  /**
   * The slot hangs off an agreed-terms seat whose chat this staff member
   * cannot read: they are on the seat's staff, the interview is theirs, and
   * the room it would link to is not.
   */
  roomWithheld: boolean;
}

/**
 * The calendar facts of one interview slot as the SESSION's staff member may
 * read them (ADR-0149): the slot's selection record is read as that person
 * first, and the facts follow only when it reads. `null` is the same one
 * answer {@link readRecordAsStaff} gives. The seat's chat is named as the
 * record named it for that person — a chat they cannot read is not named.
 */
export async function loadInterviewSlotCalendarFactsAsStaff(
  context: DisclosureContext,
  staffPersonId: string,
  slotId: string,
): Promise<StaffInterviewSlotCalendarFacts | null> {
  const record = await readRecordAsStaff(context, staffPersonId, { slotId });
  if (record === null) return null;
  const facts = await getInterviewSlotCalendarFacts(getDb(), context, slotId);
  if (facts === null) return null;
  return {
    facts: { ...facts, threadId: record.threadId },
    roomWithheld: facts.threadId !== null && record.threadId === null,
  };
}

import type { Interval } from "@matchwire/schema";
import { and, eq, gt, gte, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { agreementSeatStaffSql } from "./job-visibility";
import {
  agreements,
  candidacies,
  interviewSlots,
  jobStaffAssignments,
  requisitions,
} from "./schema";
import type { RequisitionSeat } from "./seat";
import { seatStaffAddressees } from "./seat-staff";
import type { AnyDb, Transaction } from "./transaction";

type InterviewTime = { startsAt: Date; endsAt: Date | null };

// At Date precision a point occupies just one millisecond.
const end = (time: InterviewTime) => time.endsAt?.getTime() ?? time.startsAt.getTime() + 1;

export function conflicts(a: InterviewTime, b: InterviewTime): boolean {
  return a.startsAt.getTime() < end(b) && b.startsAt.getTime() < end(a);
}

/** Remove each booking before rounding inward to complete minutes for the proposal form. */
export function freeMinutes(common: Interval[], busy: InterviewTime[]): Interval[] {
  const minute = 60_000;
  const free: Interval[] = [];
  function offer(start: number, finish: number) {
    const startsAt = new Date(Math.ceil(start / minute) * minute);
    const endsAt = new Date(Math.floor(finish / minute) * minute);
    if (startsAt < endsAt) free.push({ startsAt, endsAt });
  }
  const sorted = [...busy].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  for (const interval of common) {
    let start = interval.startsAt.getTime();
    for (const booking of sorted) {
      if (booking.startsAt >= interval.endsAt) break;
      offer(start, booking.startsAt.getTime());
      start = Math.max(start, end(booking));
    }
    offer(start, interval.endsAt.getTime());
  }
  return free;
}

/** The interviewer calendar also includes owners on agreed terms (ADR-0229). */
export async function attendingStaff(db: AnyDb, organizationId: string, seat: RequisitionSeat) {
  const people = await seatStaffAddressees(db, organizationId, seat, "interviewer");
  if (seat.kind === "agreement")
    people.push(...(await seatStaffAddressees(db, organizationId, seat, "owner")));
  return people.map((person) => person.personId);
}

/** Always take these after the proposal row and before reading bookings in a new statement. */
export async function lockInterviewParticipants(tx: Transaction, ids: string[]) {
  for (const id of [...new Set(ids)].sort()) {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`interview:${id}`}, 42))`);
  }
}

/**
 * A candidate is busy across companies. Staff are busy on their company's
 * interviews, including jobs the person scheduling this interview cannot see.
 * Resolve the target seat before calling. Only times leave this module.
 */
export async function confirmedTimes(
  db: AnyDb,
  candidateId: string,
  window: InterviewTime,
  staff?: { organizationId: string; personIds: string[] },
): Promise<InterviewTime[]> {
  const { startsAt, endsAt } = interviewSlots;
  const during = and(
    eq(interviewSlots.status, "confirmed"),
    lt(startsAt, new Date(end(window))),
    or(gt(endsAt, window.startsAt), and(isNull(endsAt), gte(startsAt, window.startsAt))),
  );
  const times = await db
    .select({ startsAt, endsAt })
    .from(interviewSlots)
    .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
    .where(and(during, eq(candidacies.personId, candidateId)));
  if (!staff?.personIds.length) return times;
  const { organizationId, personIds } = staff;
  const assigned = db
    .select({ jobId: jobStaffAssignments.jobId })
    .from(jobStaffAssignments)
    .where(
      and(
        eq(jobStaffAssignments.organizationId, organizationId),
        eq(jobStaffAssignments.role, "interviewer"),
        inArray(jobStaffAssignments.personId, personIds),
      ),
    );
  // Resolve all agreement attendees in the same statement as the job bookings.
  const attended = db
    .select({ id: agreements.id })
    .from(agreements)
    .where(
      and(
        eq(agreements.organizationId, organizationId),
        sql`EXISTS (
          SELECT 1 FROM unnest(${sql.param(personIds)}::uuid[]) AS attendee(person_id)
          WHERE ${agreementSeatStaffSql(organizationId, sql`attendee.person_id`)}
        )`,
      ),
    );
  const rows = await db
    .select({ startsAt, endsAt })
    .from(interviewSlots)
    .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
    .innerJoin(requisitions, eq(requisitions.id, candidacies.requisitionId))
    .where(
      and(
        during,
        eq(interviewSlots.organizationId, organizationId),
        or(inArray(requisitions.jobId, assigned), inArray(requisitions.agreementId, attended)),
      ),
    );
  return [...times, ...rows];
}

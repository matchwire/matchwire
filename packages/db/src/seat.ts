import type { Requisition } from "./schema";

/**
 * The seat's axis — a job or the agreed terms (ADR-0229) — as ONE reading
 * shared by the seat row (`requisitions`) and every table that carries the
 * same either-or: the capture tables and the request ledgers whose
 * `<table>_seat_check` CHECK (num_nonnulls = 1) mirrors
 * `requisitions_seat_check`. Its own module because both the seat's writers
 * (`candidacies.ts`) and the ledgers' publishers (`evaluation-requests.ts`,
 * `material-requests.ts`) read it, and the ledgers are imported by the
 * writers — the helpers live below both.
 */
export type RequisitionSeat =
  | { kind: "job"; jobId: string }
  | { kind: "agreement"; agreementId: string };

/** A row carrying the seat's two columns — `requisitions`, or any table with a `<table>_seat_check`. */
export type SeatRow = Pick<Requisition, "jobId" | "agreementId">;

/** Read a seat row's axis; the CHECK makes exactly one branch reachable. */
export function seatOf(row: SeatRow): RequisitionSeat {
  if (row.jobId !== null) return { kind: "job", jobId: row.jobId };
  if (row.agreementId !== null) {
    return { kind: "agreement", agreementId: row.agreementId };
  }
  throw new Error("the row names neither a job nor an agreement");
}

/** The seat's job when it has one — the job-keyed readers' one nullable read. */
export function seatJobId(seat: RequisitionSeat): string | null {
  return seat.kind === "job" ? seat.jobId : null;
}

/**
 * The seat's two columns as the capture tables and the request ledgers carry
 * them — exactly one non-null, which their `<table>_seat_check` enforces.
 * The ONE writer-side home of the either-or (`seatOf` is its reader-side
 * twin): every insert into the four capture tables and the two request
 * ledgers that carry the axis spreads this, never re-derives it.
 */
export function seatColumns(seat: RequisitionSeat): {
  jobId: string | null;
  agreementId: string | null;
} {
  return seat.kind === "job"
    ? { jobId: seat.jobId, agreementId: null }
    : { jobId: null, agreementId: seat.agreementId };
}

/**
 * What a notification about a seat-keyed ledger row is about: the job, or
 * the agreed terms (the `agreement` subject kind, whose landing is the
 * record's chat) — so a publisher never spells a job ref it does not have.
 */
export function seatNotificationSubject(seat: RequisitionSeat): {
  kind: "job" | "agreement";
  ref: string;
} {
  return seat.kind === "job"
    ? { kind: "job", ref: seat.jobId }
    : { kind: "agreement", ref: seat.agreementId };
}

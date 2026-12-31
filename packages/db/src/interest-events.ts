import type { InterestEvent, InterestKind } from "@matchwire/schema";
import type { Interest } from "./schema";

/**
 * Whether the person said `interested` in the job again after `instant`. A
 * selection that the person withdrew from reopens only then (product canon
 * §8): the slot proposal refuses until it, and the company's chat offers no
 * proposal until it. `rows` are one pair's.
 */
export function interestRenewedAfter(rows: readonly Interest[], instant: Date): boolean {
  return rows.some(
    (row) =>
      row.direction === "person_to_job" &&
      row.kind === "interested" &&
      row.occurredAt.getTime() > instant.getTime(),
  );
}

/**
 * camelCase `interests` row → the pure fold's event shape. Shared by the
 * interests writer, the conversation-inbox and the decision-queue read models
 * so every surface folds pair state through the same `resolveInterestState`
 * adapter — never a second fold. Its own module so the read models can import
 * it without pulling the writer (and its eligibility import) into a cycle.
 */
export function toInterestEvent(row: Interest): InterestEvent {
  return {
    id: row.id,
    direction: row.direction,
    kind: row.kind as InterestKind,
    personToken: row.personToken,
    jobId: row.jobId,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

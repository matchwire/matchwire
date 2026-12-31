import { type SQL, sql } from "drizzle-orm";
import { candidacyTransitions, interviewSlots } from "./schema";

/**
 * Whether the `candidacies` row in scope was opened only to be ended: a side
 * ended the selection before the company proposed an interview, so
 * `endSelection` opened the record and ended it in one transaction. No
 * selection took place on such a record, so a surface that tells the start of
 * a selection leaves its start out and keeps the end.
 *
 * The rows say it by themselves: no interview slot hangs off the record, and
 * its step from `applied` to an end carries the record's own `created_at`, the
 * start of the one transaction that wrote both. The missing slot alone does
 * not say it, because a record of the retired application path can have ended
 * without one.
 *
 * The query names `candidacies` without an alias. The two columns are spelled
 * out, because drizzle drops the table's name from a column in a select over
 * one table, and the bare name would bind inside the subqueries.
 */
export function openedOnlyToBeEndedSql(): SQL<boolean> {
  const record = sql.raw('"candidacies"."id"');
  const recordCreatedAt = sql.raw('"candidacies"."created_at"');
  return sql<boolean>`(
    NOT EXISTS (SELECT 1 FROM ${interviewSlots} mw_slot WHERE mw_slot.candidacy_id = ${record})
    AND EXISTS (
      SELECT 1 FROM ${candidacyTransitions} mw_end
      WHERE mw_end.candidacy_id = ${record}
        AND mw_end.from_state = 'applied'
        AND mw_end.to_state IN ('declined', 'withdrawn')
        AND mw_end.created_at = ${recordCreatedAt}
    )
  )`;
}

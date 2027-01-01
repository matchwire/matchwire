import { eq, sql } from "drizzle-orm";
import {
  candidacies,
  candidacyTransitions,
  erasedSelectionCounts,
  interviewConfirmations,
  requisitions,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * Call under the person lock. Keep opening times and keys only until the
 * caller has deleted the records. A confirmation or transition can have
 * committed while we waited for the locks, so read history after the sweep.
 */
export async function lockSelectionOpenings(tx: Transaction, personId: string) {
  const openings = await tx
    .select({
      id: candidacies.id,
      org: candidacies.organizationId,
      seat: candidacies.requisitionId,
      opened: candidacies.appliedAt,
    })
    .from(candidacies)
    .where(eq(candidacies.personId, personId))
    .orderBy(candidacies.id)
    .for("update");

  return async () => {
    if (openings.length === 0) return;
    // A transition preserves both counts. A confirmation alone preserves
    // only the job count. Neither needs a new record of the selection.
    const now = new Date().toISOString();
    await tx.execute(sql`
      with missing as (
        select org, seat, opened + interval '720 hours' as deadline,
               c.candidacy_ref is null as missing_from_funnel
        from jsonb_to_recordset(${JSON.stringify(openings)}::jsonb)
          as o(id uuid, org uuid, seat uuid, opened timestamptz)
        left join ${interviewConfirmations} c on c.organization_id = org and c.candidacy_ref = o.id
        where not exists (
          select 1 from ${candidacyTransitions} t where t.organization_id = org and t.candidacy_id = o.id
        )
      )
      insert into ${erasedSelectionCounts} as stored
        (organization_id, requisition_id, activity_count, funnel_count, deadlines, created_at)
      select org, seat, count(*), count(*) filter (where missing_from_funnel),
             coalesce(array_agg(deadline order by deadline) filter (where deadline >= ${now}), '{}'),
             r.created_at
      from missing join ${requisitions} r on r.organization_id = org and r.id = seat
      group by org, seat, r.created_at order by org, seat
      on conflict (organization_id, requisition_id) do update set
        activity_count = stored.activity_count + excluded.activity_count,
        funnel_count = stored.funnel_count + excluded.funnel_count,
        deadlines = array(
          select d from unnest(stored.deadlines || excluded.deadlines) d
          where d >= ${now} order by d
        )
    `);
  };
}

/** Read the locked arrays in the same key order as erasure. The first
 * deadline is the earliest, so a retry skips every row already cleaned. */
export async function pruneSelectionDeadlines(db: AnyDb): Promise<void> {
  const now = new Date().toISOString();
  await withTransaction(db, async (tx) => {
    await tx.execute(sql`
      insert into ${erasedSelectionCounts}
        (organization_id, requisition_id, activity_count, funnel_count, deadlines, created_at)
      select organization_id, requisition_id, activity_count, funnel_count,
             array(select d from unnest(deadlines) d where d >= ${now} order by d), created_at
      from ${erasedSelectionCounts}
      where deadlines[1] < ${now}
      order by organization_id, requisition_id for update
      on conflict (organization_id, requisition_id) do update set deadlines = excluded.deadlines
    `);
  });
}

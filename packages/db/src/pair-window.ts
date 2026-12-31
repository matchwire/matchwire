import { type SQL, sql } from "drizzle-orm";

/** The daily scan advances by one limit per budget day. Other callers start at the first pair. */
export interface PairWindow {
  limit: number;
  dailyOffset?: number;
}

/**
 * Move the prefix before the starting position to the end, keeping the
 * original order within each part. Count and number only distinct eligible
 * pairs in the same statement, before LIMIT. A full set needs no rotation.
 */
export function pairWindowOrder(order: SQL, { limit, dailyOffset }: PairWindow): SQL {
  if (dailyOffset === undefined) return order;
  const count = sql`count(*) OVER ()`;
  const start = sql`((${dailyOffset}::bigint % ${count}) + ${count}) % ${count}`;
  return sql`CASE WHEN ${count} > ${limit}
    AND row_number() OVER (ORDER BY ${order}) <= ${start}
    THEN 1 ELSE 0 END, ${order}`;
}

/** For pairs whose eligibility depends on a fold in memory. */
export function pairWindow<T>(pairs: T[], { limit, dailyOffset }: PairWindow): T[] {
  if (dailyOffset === undefined || pairs.length <= limit) return pairs.slice(0, limit);
  const start = ((dailyOffset % pairs.length) + pairs.length) % pairs.length;
  const end = start + limit;
  return end <= pairs.length
    ? pairs.slice(start, end)
    : pairs.slice(start).concat(pairs.slice(0, end - pairs.length));
}

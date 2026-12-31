/**
 * Shared Postgres error predicates are the one place that knows how
 * a constraint violation surfaces through the pg driver and Drizzle's error
 * wrapping (the violation may sit anywhere in the `cause` chain, and some
 * wrappers only preserve the constraint name in the message). Callers
 * translate a `true` into their OWN typed refusal; nothing here throws.
 */

export function isUniqueViolation(error: unknown, constraint: string): boolean {
  for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
    const pg = cursor as Error & { code?: string; constraint?: string };
    if (
      (pg.code === "23505" && pg.constraint === constraint) ||
      cursor.message.includes(constraint)
    )
      return true;
  }
  return false;
}

/**
 * True when the error (anywhere in its `cause` chain) is a lock wait that
 * Postgres ended for us: `lock_not_available` (55P03, the session's or the
 * statement's `lock_timeout` ran out) or `deadlock_detected` (40P01, the
 * detector chose this side as the victim). A caller that set a short
 * `lock_timeout` on purpose translates a `true` into "yield to the other
 * writer"; every other error is not a contention and passes through.
 */
export function isLockContention(error: unknown): boolean {
  for (let cursor = error; cursor instanceof Error; cursor = cursor.cause as Error) {
    const code = (cursor as Error & { code?: string }).code;
    if (code === "55P03" || code === "40P01") return true;
  }
  return false;
}

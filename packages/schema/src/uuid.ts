/**
 * Shared UUID shape guards and the id comparison — THE canonical definitions.
 * Refusal paths test caller-supplied ids against these BEFORE querying or
 * parsing, so garbage input stays indistinguishable from nonexistent /
 * cross-organization rows (no existence oracle) without a round-trip, a PG cast
 * error, or a raw ZodError. One definition per variant, repo-wide — never
 * re-declare a UUID regex per module.
 *
 * They live in `@matchwire/schema` (not `@matchwire/db`) because route
 * modules keep their module-scope constants in the client bundle, and db is
 * server-only; schema is importable from web, db, mcp, and backend alike.
 */

/**
 * Relaxed UUID shape: any hex in the version/variant nibbles.
 *
 * Use in front of PG `uuid`-column queries and session/id plumbing, where
 * any well-shaped hex is a harmless not-found and stricter nibble checks
 * would add nothing.
 */
export const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Strict, RFC 9562-shaped UUID: version nibble `[1-8]`, variant nibble
 * `[89ab]`.
 *
 * Use in front of `z.uuid()` parses: the gate must be at least as strict as
 * the parse it fronts, or a UUID-shaped id with a bad version nibble would
 * still surface a raw ZodError 500.
 */
export const STRICT_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Whether a caller-supplied id names the row's id. Postgres reads a uuid in
 * either case and hands it back in lower case, so a caller's spelling that
 * passed a query can still differ from the row's as a string; a JavaScript
 * comparison between the two goes through here, never `===`.
 */
export function sameUuid(rowId: string | null, callerId: string): boolean {
  return rowId !== null && rowId.toLowerCase() === callerId.toLowerCase();
}

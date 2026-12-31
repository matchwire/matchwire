/**
 * Shared identifier hygiene for the `@matchwire/db` choke points: the UUID
 * shape guard and the id comparison. Refusal paths test caller-supplied ids
 * against the guard BEFORE querying, so garbage input stays indistinguishable
 * from nonexistent / cross-organization rows (no existence oracle) without a
 * round-trip or a PG cast error; a JavaScript comparison between a caller's
 * id and a row's goes through `sameUuid`.
 *
 * Both definitions are canonical in `@matchwire/schema`
 * (`packages/schema/src/uuid.ts`, importable from client bundles too);
 * this module re-exports them for db-internal use — never re-declare either
 * per module.
 */
export { sameUuid, UUID_PATTERN } from "@matchwire/schema";

import { createHash } from "node:crypto";
import { InvalidCursorError } from "@matchwire/db";
import { writtenBy } from "@matchwire/schema";
import { z } from "zod";

/**
 * The MCP list-tool pagination convention (ADR-0073): every
 * `list_`-prefixed read tool returns at most one bounded page — `limit`
 * 1..{@link LIST_LIMIT_MAX} (default {@link DEFAULT_LIST_LIMIT}), an opaque
 * `cursor` in, `nextCursor` out (`null` = final page). The Zod fragments
 * below are the single source of the wire shape; the db-paged tools hand
 * `cursor` to their keyset seam, while the legacy full-scan reads
 * (ADR-0100's "legacy" posture — no db pushdown yet) slice in memory through
 * {@link pageFromArray} with the IDENTICAL wire contract, so a later
 * per-surface db pushdown changes nothing an agent sees.
 *
 * `registerProductTool` binds every cursor to the call that issued it
 * ({@link listCursorCall}, {@link bindListCursor}, {@link unbindListCursor}):
 * a handler issues and receives its own token, and the client only ever holds
 * the bound one.
 *
 * A malformed or vanished cursor throws `@matchwire/db`'s
 * `InvalidCursorError`; `registerProductTool` maps it centrally to the
 * stable `refused`/`invalid_cursor` envelope — tools never catch it
 * themselves.
 */

/** The single default page size used when `limit` is omitted. */
export const DEFAULT_LIST_LIMIT = 20;

/** Hard page cap — `limit` above this refuses at input validation. */
export const LIST_LIMIT_MAX = 50;

/** Shared optional `limit` input; requiring it would break the wire contract. */
export const listLimitInput = z
  .number()
  .int()
  .min(1)
  .max(LIST_LIMIT_MAX)
  .optional()
  .describe(`Page size, 1..${LIST_LIMIT_MAX} (default ${DEFAULT_LIST_LIMIT}).`);

/** Shared `cursor` input fragment (optional, opaque). */
export const listCursorInput = z
  .string()
  .min(1)
  .optional()
  .describe("Opaque continuation token — the previous page's nextCursor. Omit for the first page.");

/** Shared `nextCursor` output fragment (additive — never required input). */
export const nextCursorOutput = writtenBy("matchwire", z.string())
  .nullable()
  .describe("Pass as the next call's cursor to continue; null on the final page.");

/**
 * Public wording for consumers outside this package. The core tools rely on
 * the cursor field above for continuation instructions.
 */
export const PAGINATION_SENTENCE =
  "Paginated by keyset cursor: pass the returned nextCursor as the next call's cursor to " +
  "continue; null nextCursor = the final page.";

export const LAST_PAGE_SENTENCE = "A null nextCursor marks the last page.";

/** Input for {@link pageFromArray}. */
export interface PageFromArrayInput<T> {
  /** Page size; omitted = {@link DEFAULT_LIST_LIMIT}. The tool boundary caps it at 1..50. */
  limit?: number | undefined;
  /** The previous page's `nextCursor`; omitted = first page. */
  cursor?: string | undefined;
  /**
   * Unique, stable key per item — MUST include the item's id (a non-unique
   * key would resume at the wrong anchor). The key is what the opaque token
   * carries; it never needs to be ordered.
   */
  cursorKey: (item: T) => string;
}

/** One page + its continuation, {@link pageFromArray}'s result. */
export interface ArrayPage<T> {
  items: T[];
  /** `null` on the final page. */
  nextCursor: string | null;
}

/** Token = base64url(JSON) of the anchor key — opaque and copy-paste safe. */
function encodeAnchor(key: string): string {
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

/**
 * Decode strictly: anything that is not this module's token shape refuses.
 * `Buffer.from(…, "base64url")` skips characters outside the alphabet, so the
 * decoded key must encode back to the very string that came in.
 */
function decodeAnchor(cursor: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== "string" || parsed.length === 0 || encodeAnchor(parsed) !== cursor) {
    throw new InvalidCursorError();
  }
  return parsed;
}

/** The input keys that are not part of a list call: the place and the page size. */
const PAGE_KEYS: ReadonlySet<string> = new Set(["cursor", "limit"]);

/** Length of the digest in a bound cursor: 15 bytes, 20 base64url characters. */
const DIGEST_BYTES = 15;
const DIGEST_LENGTH = 20;

/** One spelling of a value: object keys sorted, array order kept. `JSON.stringify` drops absent values. */
function inOneOrder(value: unknown): unknown {
  if (typeof value === "bigint") return `${value}n`;
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(inOneOrder);
  if (value instanceof Date) return value.toJSON();
  const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return Object.fromEntries(entries.map(([key, entry]) => [key, inOneOrder(entry)]));
}

/** Who a list was read for, as the tool context names them. */
export interface ListCursorCaller {
  viewerToken: string;
  organizationId?: string | undefined;
  personId: string | null;
}

/**
 * What a list call is, as one string: the tool, the input as its handler
 * receives it without `cursor` and `limit`, and the caller. Two calls with
 * the same string read the same list, so a cursor of one resumes the other.
 */
export function listCursorCall(
  toolName: string,
  input: Readonly<Record<string, unknown>>,
  caller: ListCursorCaller,
): string {
  const filters = Object.fromEntries(Object.entries(input).filter(([key]) => !PAGE_KEYS.has(key)));
  return JSON.stringify([
    toolName,
    inOneOrder(filters),
    [caller.viewerToken, caller.organizationId ?? null, caller.personId],
  ]);
}

/**
 * The cursor a client holds: a digest, a dot and the handler's own cursor.
 * The digest is a plain SHA-256 over the call and the handler's cursor, with
 * no secret — it protects no data, because a cursor only says where the
 * caller's own list resumes.
 */
export function bindListCursor(call: string, handlerCursor: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([call, handlerCursor]), "utf8")
    .digest()
    .subarray(0, DIGEST_BYTES)
    .toString("base64url");
  return `${digest}.${handlerCursor}`;
}

/**
 * The handler's own cursor out of a bound one. Refuses with
 * {@link InvalidCursorError} unless binding the handler's part to this call
 * again gives the very string that came in — so a cursor of another tool, of
 * other arguments or of another caller refuses, and so does one with a
 * character added, dropped or changed.
 */
export function unbindListCursor(call: string, cursor: string): string {
  const handlerCursor = cursor.slice(DIGEST_LENGTH + 1);
  if (handlerCursor.length === 0 || bindListCursor(call, handlerCursor) !== cursor) {
    throw new InvalidCursorError();
  }
  return handlerCursor;
}

/**
 * The in-memory keyset slicer for legacy full-scan list reads:
 * items come from the existing db call in its documented ORDER BY, and this
 * cuts ONE page at the tool layer — the wire contract equals a db-paged
 * tool's, so each read can be pushed down later with zero surface change
 * (ADR-0100 follow-ups).
 *
 * Resume is anchor-EQUALITY (order-direction-agnostic — no per-tool
 * comparators): the token carries the last returned item's key, and the next
 * page starts strictly after the equality-located anchor. A malformed token
 * or a vanished anchor (the row was deleted between calls) throws
 * {@link InvalidCursorError} — "restart from the first page", the same
 * posture as the db keyset decoders.
 */
export function pageFromArray<T>(items: readonly T[], input: PageFromArrayInput<T>): ArrayPage<T> {
  const { cursor, cursorKey } = input;
  const limit = input.limit ?? DEFAULT_LIST_LIMIT;
  let start = 0;
  if (cursor !== undefined) {
    const anchor = decodeAnchor(cursor);
    const anchorIndex = items.findIndex((item) => cursorKey(item) === anchor);
    if (anchorIndex === -1) throw new InvalidCursorError();
    start = anchorIndex + 1;
  }
  const page = items.slice(start, start + limit);
  const last = page.at(-1);
  return {
    items: page,
    // The fetch-limit+1 equivalent over a fully materialized array: a next
    // page exists iff items remain past this one.
    nextCursor:
      start + limit < items.length && last !== undefined ? encodeAnchor(cursorKey(last)) : null,
  };
}

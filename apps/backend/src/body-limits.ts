/**
 * Request-body ceilings for the agent-core HTTP app (ADR-0052) — one per
 * transport posture, each named at its parser in `app.ts`.
 *
 * The values are IMMEDIATE, never derived from `IMPORT_PASTE_MAX_CHARS`. A
 * derivation would make the inversion this file exists to prevent
 * structurally impossible, but it would also let a raise of the product
 * ceiling push the transport buffer up unreviewed. An immediate value plus
 * the arithmetic floor in `body-limits.test.ts` means whoever raises the
 * paste ceiling has to look at this number and decide.
 */

/**
 * The ceiling of a JSON route that an EE module adds: the limit of the
 * parser that such a route gets as one of its own handlers, behind its
 * guard. No other parser takes it, and the app mounts none outside a route.
 * Byte-identical to body-parser's own default (`100 * 1024` — not
 * `100 * 1000`), so naming it changed no behavior. The number is CHOSEN
 * rather than inherited, which is what makes the floor below a comparison
 * between two decided values.
 */
export const REST_JSON_BODY_LIMIT_BYTES = 100 * 1024;

/**
 * The most bytes one UTF-16 code unit can occupy inside a JSON string body:
 * a C0 control character has no short escape, so it serializes as `\uXXXX`.
 * Taking 3 (the BMP CJK worst case) would leave the same defect standing for
 * a paste carrying control characters — the original mistake, which sized
 * the transport on ASCII, repeated one level shallower.
 */
export const JSON_STRING_MAX_BYTES_PER_CODE_UNIT = 6;

/**
 * Slack for everything around the pasted string: the JSON-RPC envelope, the
 * tool name, the sibling arguments. A real `register_material` `tools/call`
 * envelope measures ~160 bytes, so this is deliberate slack rather than a
 * fitted figure — `body-limits.test.ts` builds one and asserts it fits.
 */
export const MCP_ENVELOPE_HEADROOM_BYTES = 4096;

/**
 * The `/mcp` and `/mcp/org` ceiling — the first 128 KiB boundary above the
 * floor `IMPORT_PASTE_MAX_CHARS × JSON_STRING_MAX_BYTES_PER_CODE_UNIT +
 * MCP_ENVELOPE_HEADROOM_BYTES` (364,096). Smaller than the 1 MiB an
 * UNAUTHENTICATED caller already gets — at the Resend webhook's raw seat, and
 * at the most a bundle route may declare (`EDITION_RAW_BODY_MAX_BYTES`) — so
 * this raises no route above an existing seat.
 */
export const MCP_JSON_BODY_LIMIT_BYTES = 384 * 1024;

/**
 * The most a route an EE module adds may declare as its raw-body limit
 * (`rawBody.limit`, `edition-routes.ts`). A bundle route can be open to
 * unauthenticated callers, so this is the largest seat the core itself gives
 * one: the 1 MiB of the Resend webhook's raw seat. A module cannot buffer
 * more than the core does; raising it is an edit here, in review.
 */
export const EDITION_RAW_BODY_MAX_BYTES = 1024 * 1024;

/** Allow one maximum-size document plus the JSON-RPC envelope and file name. */
export const MATERIAL_ENVELOPE_BYTES = 16 * 1024;
export const MATERIAL_REQUEST_BYTES =
  4 * Math.ceil((10 * 1024 * 1024) / 3) + MATERIAL_ENVELOPE_BYTES;

import { z } from "zod";

/**
 * The machine-readable error envelope: every `isError` result from
 * `registerProductTool` carries `{ error: { code, reason?, details? } }` as
 * JSON in its LAST content block ({@link toolErrorEnvelopeOf}) so an external
 * agent decides its next action (terminal / re-read and retry / fix the
 * input) from the CODE, never by parsing the human-readable text in the first
 * block — which is prose for humans only, makes no stability promise, and
 * must not carry internal ticket numbers. Never `structuredContent`: an SDK
 * 1.x client that has listed the tools checks every result carrying it
 * against the tool's success `outputSchema`, `isError` included, and turns a
 * mismatch into a protocol error that hides the refusal. So this envelope is
 * independent of each tool's success contract and never rides on a success
 * result.
 *
 * The HTTP host in front of the tools writes the same envelope when it
 * refuses a request itself, with reasons of its own that
 * `./host-refusal-text.ts` lists ({@link hostRefusalBodySchema}).
 *
 * Contract: `code` is a CLOSED, additive-only vocabulary (never remove or
 * rename a member); `reason` slugs are additive-only too. The db-typed-error
 * → envelope mapping lives in `tool-error.ts` (`toolErrorPayloadFromDbError`,
 * the single table, ADR-0073), which re-exports everything here but the host
 * refusal body.
 *
 * This module imports zod and nothing else, on purpose: it is the package's
 * `./tool-error-envelope` subpath, the entrance a reader takes when it needs
 * the envelope's shape but not the server. The package root loads the whole
 * product graph (`@matchwire/rag` and what it carries), which the quality
 * CLIs under `apps/backend/src/testing` pay on every start; their standing
 * walk (`quality-cli-start-graph.test.ts`) pins that they take this entrance
 * and never the root (docs/decisions/0178).
 */

/**
 * The closed code vocabulary — retry semantics are the primary axis
 * (ADR-0073). ADDITIVE-ONLY: external agents branch on these strings.
 *
 * - `version_conflict` — optimistic-lock conflict; re-read, then retry.
 * - `not_found` — an input reference does not resolve in the caller's organization;
 *   fix the input (retrying is pointless).
 * - `refused` — a deliberate domain refusal, subdivided by `reason`;
 *   generally terminal (reason-dependent).
 * - `forbidden` — the credential may not make this call as it was asked
 *   (ADR-0105). The tools write six reasons, and what clears each differs:
 *   - `insufficient_scope` — a grant or a key that holds
 *     `details.requiredScope`.
 *   - `binding_required` — a credential bound to a person; the tool acts as
 *     its caller, and an unbound key acts as nobody.
 *   - `seat_restricted` — nothing in the call: the person holds the
 *     evaluator seat, which this tool does not admit.
 *   - `subject_not_member` — for an unbound key, a member of the
 *     organization as the named person; for a credential bound to a person
 *     who is not on the roster, nothing in the call.
 *   - `persona_mismatch` — the call without the person id, or with the
 *     bound person's own.
 *   - `realm_arm_mismatch` — the arguments of the caller's own side of the
 *     tool.
 *
 *   So no one rule of retry holds for the code: some reasons wait for
 *   another credential or seat, and the caller clears others by its own
 *   input. The host in front of the tools adds
 *   `unauthenticated` and `origin_not_allowed` under this code;
 *   `HOST_REFUSAL_REASONS` in `./host-refusal-text.ts` is its list.
 *   `details` carries only static vocabulary strings, never organization
 *   values.
 * - `unavailable` — a transient dependency failure (e.g. query embedding);
 *   retry later.
 * - `internal` — a server-side failure (`"<tool> failed"`); no retry
 *   guarantee, no detail disclosed.
 */
export const TOOL_ERROR_CODES = [
  "version_conflict",
  "not_found",
  "refused",
  "forbidden",
  "unavailable",
  "internal",
] as const;

export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

/**
 * The envelope schema, exported for tests and documentation (external agents
 * consume the wire shape, not this Zod object). `error` is nested under one
 * key so the envelope can never be mistaken for a success document (which is
 * always the outputSchema-parsed handler output — no `error` key).
 */
export const toolErrorEnvelopeSchema = z.object({
  error: z.object({
    code: z.enum(TOOL_ERROR_CODES),
    /** Subdivides the code: the db error's `reason` discriminator verbatim, or a fixed snake_case slug. Additive-only. */
    // unbounded-string: a server-chosen discriminator slug the mapping table writes, never caller input; the reader side parses a result already in memory.
    reason: z.string().optional(),
    /**
     * Structured fields, most of them passed through from the db typed error:
     * pointers the caller can follow with an existing read tool (such as
     * confirmedSlotId) and facts needed to correct the input (such as versions,
     * from/to, unmetItems, state). Never a cross-organization value or an
     * existence oracle.
     */
    // unbounded-string: the keys are the db typed error's own field names, never caller input.
    details: z.record(z.string(), z.unknown()).optional(),
  }),
});

export type ToolErrorEnvelope = z.infer<typeof toolErrorEnvelopeSchema>;

/**
 * The body of a refusal the HTTP host writes on the two MCP entrances: the
 * envelope above, unchanged, and beside it one sentence for a person or their
 * AI. Exactly these two members. `message` is prose with no stability
 * promise; a caller branches on `error.code` and `error.reason`.
 */
export const hostRefusalBodySchema = z.strictObject({
  error: toolErrorEnvelopeSchema.shape.error,
  // unbounded-string: a sentence the server renders from its own catalog, never caller input; the reader side parses a body already in memory.
  message: z.string().min(1),
});

/** The payload a refusal carries — becomes the envelope's `error` verbatim. */
export type ToolErrorPayload = ToolErrorEnvelope["error"];

/** Only the fields the reader below consults; anything else on a result passes through. */
const errorResultShape = z.object({
  isError: z.literal(true),
  content: z.array(
    z.object({
      // unbounded-string: read side only — the block is already in memory off the wire and nothing here stores it.
      type: z.string(),
      // unbounded-string: read side only — see `type`.
      text: z.string().optional(),
    }),
  ),
});

/**
 * Read the envelope back off a tool result: the LAST content block of an
 * `isError` result, parsed as JSON and checked against
 * {@link toolErrorEnvelopeSchema}. The block's own JSON comes back as sent —
 * nothing stripped — so a byte-for-byte comparison stays one. `undefined` for
 * a success, for an error the wrapper did not write (the SDK's
 * input-validation text), and for a block that is not the envelope — a caller
 * never has to guess which.
 */
export function toolErrorEnvelopeOf(result: unknown): ToolErrorEnvelope | undefined {
  const parsed = errorResultShape.safeParse(result);
  const text = parsed.success ? parsed.data.content.at(-1)?.text : undefined;
  if (text === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return undefined;
  }
  return toolErrorEnvelopeSchema.safeParse(json).success ? (json as ToolErrorEnvelope) : undefined;
}

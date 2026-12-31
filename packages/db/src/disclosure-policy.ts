import {
  type DisclosurePolicy,
  type DisclosurePolicyEvent,
  type DisclosureSubject,
  disclosurePolicyFor,
  disclosureSubjectSchema,
  resolveDisclosurePolicies,
  type SetDisclosurePolicyInput,
  setDisclosurePolicyInputSchema,
} from "@matchwire/schema";
import { eq } from "drizzle-orm";
import { personTokenInTx } from "./person-token";
import { disclosurePolicyRecords } from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * The person-level disclosure-policy choke (revised ADR-0200) — the
 * ONLY application writer of `disclosure_policy_records`. Mirrors the
 * `setMaterialDisclosurePolicy` posture with ONE deliberate difference: the
 * setter appends its row and writes NOTHING else — no reached-pair sweep, no
 * `consent_records` write, no `disclosure_events` receipt. Non-retroactivity
 * is structural: the policy answers requests and
 * milestones that arrive AFTER it, and the only writer of grants is the
 * milestone seam (`recordIdentityAutoOpen` in `consent.ts`) at the instant a
 * pair reaches a stage.
 *
 * - The verb Zod-parses its input BEFORE touching the DB; every refusal is
 *   the typed {@link DisclosurePolicyRefusedError} and writes NOTHING.
 * - actor = subject (`actorPersonId === personId`, ADR-0093 — the setting is
 *   the person's own act), refused `not_self` by pure string comparison
 *   before any DB access. The privacy page satisfies it from the session,
 *   and the person's agent satisfies it through the MCP persona binding
 *   (`set_disclosure_policy`) — the same argument shape, the same
 *   row (`docs/product-canon.md` §2).
 * - Every call appends — no dedupe: the latest-wins fold
 *   `resolveDisclosurePolicies` absorbs redundancy, and history-as-actions
 *   is the honest receipt. The /privacy record rail deliberately does NOT
 *   render this stream (the record is for sharing that
 *   actually happened).
 */

/** Why {@link setDisclosurePolicy} refused. Refusals write NOTHING. */
export type DisclosurePolicyRefusalReason = "not_self" | "person_not_found";

/** Stable, non-leaky refusal — safe to surface verbatim (the web form maps these). */
export class DisclosurePolicyRefusedError extends Error {
  override name = "DisclosurePolicyRefusedError";
  constructor(
    readonly reason: DisclosurePolicyRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<DisclosurePolicyRefusalReason, string> = {
  not_self: "a disclosure policy can only be changed by the person themself",
  person_not_found: "no such person",
};

function refuse(reason: DisclosurePolicyRefusalReason): never {
  throw new DisclosurePolicyRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

/** Shared mapper from a `disclosure_policy_records` row to the pure fold's event. */
export function toDisclosurePolicyEvent(
  row: typeof disclosurePolicyRecords.$inferSelect,
): DisclosurePolicyEvent {
  return {
    id: row.id,
    personToken: row.personToken,
    subject: row.subject,
    policy: row.policy,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

/** The appended row, echoed back. */
export interface DisclosurePolicyWriteResult {
  id: string;
  occurredAt: Date;
}

/**
 * Set the person's policy for one subject: append ONE `disclosure_policy_records`
 * row and nothing else. No reached-pair scan, no consent write — loosening a
 * policy opens nothing toward pairs that already passed the stage (they use
 * the request lane or the person's own explicit act instead).
 */
export async function setDisclosurePolicy(
  db: AnyDb,
  input: SetDisclosurePolicyInput,
): Promise<DisclosurePolicyWriteResult> {
  const parsed = setDisclosurePolicyInputSchema.parse(input);
  if (parsed.actorPersonId !== parsed.personId) refuse("not_self");
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, parsed.personId);
    if (personToken === null) refuse("person_not_found");
    const [row] = await tx
      .insert(disclosurePolicyRecords)
      .values({
        provenance: "provided",
        occurredAt: new Date(),
        personToken,
        subject: parsed.subject,
        policy: parsed.policy,
      })
      .returning();
    if (row === undefined) throw new Error("disclosure policy insert returned no row");
    return { id: row.id, occurredAt: row.occurredAt };
  });
}

/**
 * One person's whole policy stream, folded (the map carries only subjects
 * with rows — read it through `disclosurePolicyFor`, which applies the
 * defaults). The seam arms and loaders read this ONCE per transaction and
 * resolve their subjects from it.
 */
export async function foldDisclosurePolicies(
  tx: Transaction,
  personToken: string,
): Promise<ReadonlyMap<DisclosureSubject, DisclosurePolicy>> {
  const rows = await tx
    .select()
    .from(disclosurePolicyRecords)
    .where(eq(disclosurePolicyRecords.personToken, personToken));
  return resolveDisclosurePolicies(rows.map(toDisclosurePolicyEvent));
}

/**
 * The candidate-facing read: every subject's folded policy, defaults applied.
 * Oracle-free: nonexistent / garbage `personId` → `null`. A person reading
 * their own settings is a same-organization read — no `disclosure_events` row.
 */
export async function getDisclosurePoliciesForPerson(
  db: AnyDb,
  personId: string,
): Promise<Record<DisclosureSubject, DisclosurePolicy> | null> {
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, personId);
    if (personToken === null) return null;
    const state = await foldDisclosurePolicies(tx, personToken);
    return Object.fromEntries(
      disclosureSubjectSchema.options.map((subject) => [
        subject,
        disclosurePolicyFor(state, subject),
      ]),
    ) as Record<DisclosureSubject, DisclosurePolicy>;
  });
}

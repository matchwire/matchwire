import {
  type LegalAcceptanceEvent,
  type RecordLegalAcceptanceInput,
  recordLegalAcceptanceInputSchema,
} from "@matchwire/schema";
import { desc, eq } from "drizzle-orm";
import { personTokenInTx } from "./person-token";
import { legalAcceptances } from "./schema";
import { type AnyDb, withTransaction } from "./transaction";

/**
 * The legal-acceptance choke point — the ONLY application writer
 * of `legal_acceptances` (append-only capture, the `consent_records`
 * posture, ADR-0064/0067). Account-creation surfaces and the
 * revision-notice interstitial (ADR-0202 — entrances
 * `revision_consent` / `revision_notice`) call
 * {@link recordLegalAcceptance} after the person anchor exists; nothing else
 * inserts rows, and the acceptance ceremony is human-UI-only — no MCP tool
 * ever composes this verb (the governance wall pins the import).
 *
 * - Zod-parses its input BEFORE touching the DB; every refusal is the typed
 *   {@link LegalAcceptanceRefusedError} and writes NOTHING.
 * - Person resolution is oracle-free: garbage and nonexistent `personId` are
 *   indistinguishable (`person_not_found`), the consent.ts grammar.
 * - Every call appends — no dedupe: a re-acceptance is a new event, and the
 *   pure fold `latestAcceptedVersions` (`@matchwire/schema`) makes the
 *   newest row per document kind win.
 * - `occurred_at` is server-fixed; callers never supply time.
 * - One accepted DOCUMENT = one row: a single ceremony over two configured
 *   documents appends two rows sharing entrance/realm/instant.
 */

/** Why {@link recordLegalAcceptance} refused. Refusals write NOTHING. */
export type LegalAcceptanceRefusalReason =
  /** The person id resolves to no person (garbage / missing are indistinguishable — no existence oracle). */
  "person_not_found";

/** Stable, non-leaky refusal — safe to surface verbatim. */
export class LegalAcceptanceRefusedError extends Error {
  override name = "LegalAcceptanceRefusedError";
  constructor(
    readonly reason: LegalAcceptanceRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

function refuse(reason: LegalAcceptanceRefusalReason): never {
  throw new LegalAcceptanceRefusedError(reason, "no such person");
}

/** Shared mapper from a `legal_acceptances` row to the event: only what the pure fold needs. */
export function toLegalAcceptanceEvent(
  row: typeof legalAcceptances.$inferSelect,
): LegalAcceptanceEvent {
  return {
    id: row.id,
    personToken: row.personToken,
    documentKind: row.documentKind,
    documentVersion: row.documentVersion,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

/**
 * Append one acceptance ceremony: resolve the person, then ONE row per
 * accepted document, all sharing the same server-fixed instant. Returns the
 * appended rows as fold-ready events.
 */
export async function recordLegalAcceptance(
  db: AnyDb,
  input: RecordLegalAcceptanceInput,
): Promise<LegalAcceptanceEvent[]> {
  const parsed = recordLegalAcceptanceInputSchema.parse(input);
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, parsed.personId);
    if (personToken === null) refuse("person_not_found");
    const occurredAt = new Date();
    const rows = await tx
      .insert(legalAcceptances)
      .values(
        parsed.documents.map((doc) => ({
          provenance: "provided" as const,
          occurredAt,
          personToken,
          realm: parsed.realm,
          documentKind: doc.kind,
          documentVersion: doc.version,
          documentUrl: doc.url,
          entrance: parsed.entrance,
        })),
      )
      .returning();
    if (rows.length !== parsed.documents.length) {
      throw new Error("legal acceptance insert returned a short row set");
    }
    return rows.map(toLegalAcceptanceEvent);
  });
}

/**
 * One person's whole acceptance stream, newest-first (the fold's total
 * order, inverted), as the events that the fold needs. The demonstrable
 * receipt is the stored row: who (the person, via `persons.subject_token`
 * while they live), when, which document at which version and URL, and the
 * realm and entrance of the ceremony.
 * Same oracle-free posture as the writer: nonexistent / garbage `personId`
 * → `null`.
 */
export async function listLegalAcceptancesForPerson(
  db: AnyDb,
  personId: string,
): Promise<LegalAcceptanceEvent[] | null> {
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, personId);
    if (personToken === null) return null;
    const rows = await tx
      .select()
      .from(legalAcceptances)
      .where(eq(legalAcceptances.personToken, personToken))
      .orderBy(
        desc(legalAcceptances.occurredAt),
        desc(legalAcceptances.createdAt),
        desc(legalAcceptances.id),
      );
    return rows.map(toLegalAcceptanceEvent);
  });
}

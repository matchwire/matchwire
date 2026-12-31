import { companyNameCoreForm, companyNameKey, isCertainCompanyNameMatch } from "@matchwire/schema";
import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { UUID_PATTERN } from "./ids";
// A value import closing a runtime cycle with org.ts (which imports
// bindLateCertainMatches): both ends are function declarations consumed at
// call time only, the posture candidate-decisions ⇄ frame-consultation set.
import { listNearOrganizationsByName, resolveOrganizationsByName } from "./org";
import { listOrganizationKnownNames } from "./org-known-names";
import {
  type CandidateRefusal,
  type CandidateRefusalSuggestionDismissal,
  candidateRefusalSuggestionDismissals,
  candidateRefusals,
  organizations,
  persons,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

/**
 * This module (ADR-0137) contains the only
 * writers of `candidate_refusals` (registered in `CHOKE_WRITE_PROTECTION`).
 *
 * A refusal is the person's standing preference against one company. A row
 * BOUND to a registered org (`refused_org_id` set) gates the matching engine
 * in both directions: while active, the engine proposes neither that org's
 * jobs to the person nor the person to that org's jobs (the refusal is the
 * person's own knowledge). It composes into `matchEligibilitySql` (ADR-0136's
 * one seam) plus ONE more door (ADR-0137 revised): an active bound
 * row blocks the person's attempt to express interest (`recordInterestCore`,
 * `refused_organization` — the person removes the designation first). Pools
 * and threads stay ungated, and only the explicit designation reaches that
 * door — a name-only row and the derived current-employer exclusion
 * (ADR-0205) never do (ADR-0135: refusing matches is not refusing their own hand).
 * A NAME-ONLY row (`refused_org_id` NULL)
 * holds the person's words for a company no registration certainly matched;
 * it blocks nothing until it binds (ADR-0203 ruling 2),
 * and THIS module's certain match is the only silent binding, run at three
 * moments — the person's add, and an organization's registration or rename
 * ({@link bindLateCertainMatches}). Anything less certain is the
 * SUGGESTION LANE, also housed here: a name-only row's NEAR
 * registrations are derived at read time ({@link listCandidateRefusalSuggestions}
 * — never stored, so a registration, rename, or declared name that creates
 * nearness shows up on the next load and a stale suggestion cannot linger),
 * confirming binds the row as if the person picked the organization
 * ({@link confirmCandidateRefusalSuggestion} — no re-check of nearness), and
 * rejecting records the pair ({@link dismissCandidateRefusalSuggestion},
 * `candidate_refusal_suggestion_dismissals`) so that organization is never
 * suggested to them again on any row and the late certain match leaves the
 * pair alone; the person's own add-time certain match stays untouched by a
 * dismissal (their act, not the machine's).
 *
 * - **`company_name` is the person's own words**: on a pick, the official
 *   name the person chose at that moment; on a typed add, the typed name
 *   verbatim (trimmed). A bound row's LIVE official name is joined at read
 *   time ({@link listCandidateRefusals}) — the block and the live name follow
 *   the FK through renames, the words stay the person's.
 * - **The write regime is asymmetric by direction** (ADR-0137
 *   revision): ADD is open to the person's own screen AND their agent — the
 *   candidate-realm, subject-bound `add_refusal` writes through
 *   {@link addCandidateRefusal}, a monotone narrowing the person can undo at
 *   any time. REVOKE widens the person's match exposure and stays
 *   HUMAN-UI-ONLY (the ADR-0093/0117 discipline): no MCP tool wraps it. The
 *   person's own READ is not
 *   walled: `list_refusals` (candidate realm, subject-bound) lists
 *   the active rows over {@link listCandidateRefusals} — the same seam the
 *   settings page reads.
 * - **Invisible to employers in every representation** — no wire field, no
 *   notification, no exclusion-count arm (absence is the contract; the count
 *   silence is pinned in `match-eligibility.test.ts`).
 * - Any org may be refused — the candidate session's context org is an
 *   arbitrary conversation anchor, never "the person's employer", so no
 *   own-organization rule exists here (unlike the intent-visibility twin).
 *
 * API shape = `intent-visibility.ts`: idempotent add (race-safe on the
 * partial uniques), one-shot revoke, a re-add appends a NEW row so history
 * stays readable, and no verb is an existence oracle.
 */

/** Why {@link addCandidateRefusal} refused. Refusals write NOTHING. */
export type CandidateRefusalRefusalReason =
  /** The person does not exist (erased or garbage id — no existence oracle). */
  | "person_not_found"
  /** The refused org does not exist — org identity is public (the directory lists it), so this is no oracle. */
  | "refused_org_not_found";

/** Stable, non-leaky refusal safe to surface verbatim. */
export class CandidateRefusalRefusedError extends Error {
  override name = "CandidateRefusalRefusedError";
  constructor(
    readonly reason: CandidateRefusalRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<CandidateRefusalRefusalReason, string> = {
  person_not_found: "no such person",
  refused_org_not_found: "no such organization",
};

function refuse(reason: CandidateRefusalRefusalReason): never {
  throw new CandidateRefusalRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

/**
 * {@link addCandidateRefusal}'s two arms: pick a registered org by
 * id, or name a company in the person's own words. Exactly one of the two —
 * both entrances (the privacy page's action, `add_refusal`) gate the XOR
 * before the choke sees the input.
 */
export type AddCandidateRefusalInput =
  | {
      /** The refusing person (persons.id — the candidate realm session's own). */
      personId: string;
      /** The org the person refuses to be matched with (`organizations.id`). */
      refusedOrgId: string;
    }
  | {
      /** The refusing person (persons.id — the candidate realm session's own). */
      personId: string;
      /** The company in the person's own words (non-empty; boundaries trim and bound it). */
      companyName: string;
    };

/**
 * The active refusal row for `(personId, refusedOrgId)`, or undefined — the
 * ONE predicate behind the person's own door: an ACTIVE, org-bound
 * designation blocks the person from expressing interest in that organization's
 * jobs (`recordInterestCore`, `refused_organization`). Shared, never copied.
 */
export async function activeOrgRefusal(
  tx: Transaction,
  personId: string,
  refusedOrgId: string,
): Promise<CandidateRefusal | undefined> {
  const [row] = await tx
    .select()
    .from(candidateRefusals)
    .where(
      and(
        eq(candidateRefusals.personId, personId),
        eq(candidateRefusals.refusedOrgId, refusedOrgId),
        isNull(candidateRefusals.revokedAt),
      ),
    )
    .limit(1);
  return row;
}

/**
 * The person's active NAME-ONLY rows whose spelling core equals `name`'s —
 * the SQL narrowing half of the certain match; the caller finishes form
 * agreement in TypeScript. An empty core (a bare legal form) matches nothing.
 */
async function activeNameOnlyCandidates(
  tx: Transaction,
  personId: string,
  name: string,
): Promise<CandidateRefusal[]> {
  const { core } = companyNameCoreForm(companyNameKey(name));
  if (core === "") return [];
  return await tx
    .select()
    .from(candidateRefusals)
    .where(
      and(
        eq(candidateRefusals.personId, personId),
        isNull(candidateRefusals.refusedOrgId),
        isNull(candidateRefusals.revokedAt),
        sql`mw_company_name_core(${candidateRefusals.companyName}) = ${core}`,
      ),
    )
    .orderBy(candidateRefusals.createdAt, candidateRefusals.id);
}

/**
 * Resolve only certain matches against official or known names. Bind the oldest matching
 * row across all names and keep the person's wording. Break timestamp ties by ID.
 */
async function bindCertainNameOnlyRow(
  tx: Transaction,
  personId: string,
  orgId: string,
  orgNames: readonly string[],
): Promise<CandidateRefusal | undefined> {
  const collected = new Map<string, CandidateRefusal>();
  const probedCores = new Set<string>();
  for (const name of orgNames) {
    const { core } = companyNameCoreForm(companyNameKey(name));
    if (core === "" || probedCores.has(core)) continue;
    probedCores.add(core);
    for (const row of await activeNameOnlyCandidates(tx, personId, name)) {
      collected.set(row.id, row);
    }
  }
  const match = [...collected.values()]
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id))
    .find((row) => orgNames.some((name) => isCertainCompanyNameMatch(row.companyName, name)));
  if (match === undefined) return undefined;
  const [bound] = await tx
    .update(candidateRefusals)
    .set({ refusedOrgId: orgId })
    .where(eq(candidateRefusals.id, match.id))
    .returning();
  return bound;
}

/**
 * Add one company to the person's refusal list — org arm (a pick) or name
 * arm (typed words), one certain-match fold at add time, and the same-company
 * folding across both:
 *
 * - **org arm**: an active row bound to that org → no-op returning it; else
 *   an active name-only row certainly matching the org's official name is
 *   BOUND (no new row, the person's words kept); else a new bound row with
 *   `company_name` = the official name the person chose at this moment.
 * - **name arm**: exactly ONE registered org certainly matches → treated as
 *   that org (bound row / promotion / new bound row with `company_name` = the
 *   typed words). Zero, several, or form-disagreeing matches → a NAME-ONLY
 *   row; an active name-only row certainly matching the typed words is the
 *   no-op instead of a second row.
 *
 * Idempotent. The INSERT legs are race-safe on the two partial uniques (org
 * pair / name-spelling key) — a concurrent duplicate insert loses and the
 * winner is re-read; the bind UPDATE has no conflict leg, so a torn race
 * against a concurrent bound insert of the same pair fails loud on the org
 * partial unique rather than writing a duplicate.
 * Typed refusals, nothing written: a missing person refuses
 * `person_not_found`; a malformed or nonexistent org id refuses
 * `refused_org_not_found` instead of surfacing a raw FK violation. The
 * result carries `officialName` (the bound org's LIVE name, known in-tx)
 * so callers render the same shape {@link listCandidateRefusals} reads.
 */
export async function addCandidateRefusal(
  db: AnyDb,
  input: AddCandidateRefusalInput,
): Promise<CandidateRefusalListRow> {
  if ("refusedOrgId" in input && !UUID_PATTERN.test(input.refusedOrgId)) {
    refuse("refused_org_not_found");
  }
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) refuse("person_not_found");

    if ("refusedOrgId" in input) {
      const [refusedOrg] = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(eq(organizations.id, input.refusedOrgId))
        .limit(1);
      if (refusedOrg === undefined) refuse("refused_org_not_found");
      return await addBoundRefusal(tx, input.personId, refusedOrg, refusedOrg.name);
    }

    const typedName = input.companyName.trim();
    if (typedName === "") {
      // Both entrances gate emptiness before the choke; reaching here is a
      // programming error, not a person-facing refusal.
      throw new Error("candidate refusal name arm requires a non-empty company name");
    }
    const resolved = await resolveCertainOrg(tx, typedName);
    if (resolved !== undefined) {
      return await addBoundRefusal(tx, input.personId, resolved, typedName);
    }
    return await addNameOnlyRefusal(tx, input.personId, typedName);
  });
}

/**
 * Resolve the typed name to a registered org exactly when the certain match
 * is unique. The match itself is the shared certain-match read
 * (`resolveOrganizationsByName` — official name AND declared known names, one hit per
 * organization); this keeps only the verdict: a typed
 * name certainly matching one org's declaration binds like the official
 * name does, a declaration two orgs share makes the match ambiguous, and
 * zero or several certainly-matched ORGANIZATIONS → undefined (the row
 * stays name-only; disambiguation is the suggestion lane, never a
 * guess). The read's cap cannot move this verdict: one certain match sits
 * inside any cap, and two make the match ambiguous inside the cap as well.
 */
async function resolveCertainOrg(
  tx: Transaction,
  typedName: string,
): Promise<{ id: string; name: string } | undefined> {
  const hits = await resolveOrganizationsByName(tx, { name: typedName });
  const [only] = hits;
  if (hits.length !== 1 || only === undefined) return undefined;
  return { id: only.id, name: only.name };
}

/**
 * The late certain match (ADR-0203 ruling 3's second and third
 * moments): an organization's registration or rename re-runs the add-time
 * resolution over EVERY person's active name-only rows whose spelling core
 * equals one of `names`' — the new official name, plus the old one on a
 * rename, because losing a same-named twin can make ANOTHER organization the
 * unique certain match for words that were ambiguous until now. Each row
 * resolves on its own words exactly as a typed add does
 * ({@link resolveCertainOrg}: official name and declared known names,
 * deduplicated by organization, exactly one) and binds when it resolves —
 * `refused_org_id` set, the words kept, no new row, no notification (the
 * person has nothing to act on; the list shows the connection). A row whose
 * person already holds an active bound row for the resolved organization is
 * left untouched (the bound row gates; folding the pair is not this lane's).
 * Runs inside the caller's transaction so the block holds from the same
 * commit that registered or renamed the organization, and a failure rolls
 * that write back with it. Returns the rows it bound, oldest first. The
 * probe rides `candidate_refusals_name_only_core_idx`.
 */
export async function bindLateCertainMatches(
  tx: Transaction,
  names: readonly string[],
): Promise<CandidateRefusal[]> {
  const cores = new Set<string>(
    names
      .map((name) => companyNameCoreForm(companyNameKey(name)))
      .filter(({ core }) => core !== "")
      .map(({ core }) => core),
  );
  if (cores.size === 0) return [];
  const rows = await tx
    .select()
    .from(candidateRefusals)
    .where(
      and(
        isNull(candidateRefusals.refusedOrgId),
        isNull(candidateRefusals.revokedAt),
        inArray(sql`mw_company_name_core(${candidateRefusals.companyName})`, [...cores]),
      ),
    )
    .orderBy(candidateRefusals.createdAt, candidateRefusals.id);
  const resolvedByWords = new Map<string, { id: string; name: string } | undefined>();
  const bound: CandidateRefusal[] = [];
  for (const row of rows) {
    if (!resolvedByWords.has(row.companyName)) {
      resolvedByWords.set(row.companyName, await resolveCertainOrg(tx, row.companyName));
    }
    const resolved = resolvedByWords.get(row.companyName);
    if (resolved === undefined) continue;
    if ((await activeOrgRefusal(tx, row.personId, resolved.id)) !== undefined) continue;
    // The person rejected this suggestion: the machine's
    // binding yields to it; the row stays name-only.
    if (await isSuggestionDismissed(tx, row.personId, resolved.id)) continue;
    const [updated] = await tx
      .update(candidateRefusals)
      .set({ refusedOrgId: resolved.id })
      .where(and(eq(candidateRefusals.id, row.id), isNull(candidateRefusals.refusedOrgId)))
      .returning();
    if (updated !== undefined) bound.push(updated);
  }
  return bound;
}

/**
 * The bound-row folding shared by both arms once an org is known:
 * active bound row → no-op; certainly-matching name-only row → bind it
 * (words kept); else insert a new bound row carrying `personWords`.
 */
async function addBoundRefusal(
  tx: Transaction,
  personId: string,
  org: { id: string; name: string },
  personWords: string,
): Promise<CandidateRefusalListRow> {
  // `org.name` was read in THIS transaction, so it is the live official name.
  const already = await activeOrgRefusal(tx, personId, org.id);
  if (already !== undefined) return { ...already, officialName: org.name };
  // The promotion probe spans the official name and the org's declared known
  // names — a name-only row holding a declared name binds on pick.
  const knownNames = await listOrganizationKnownNames(tx, { organizationId: org.id });
  const bound = await bindCertainNameOnlyRow(tx, personId, org.id, [
    org.name,
    ...knownNames.map((row) => row.name),
  ]);
  if (bound !== undefined) return { ...bound, officialName: org.name };
  const [inserted] = await tx
    .insert(candidateRefusals)
    .values({ personId, refusedOrgId: org.id, companyName: personWords })
    .onConflictDoNothing()
    .returning();
  if (inserted !== undefined) return { ...inserted, officialName: org.name };
  const existing = await activeOrgRefusal(tx, personId, org.id);
  if (existing === undefined) {
    // Unreachable outside a torn race with a concurrent revoke; fail loud.
    throw new Error("candidate refusal add lost a revoke race — retry");
  }
  return { ...existing, officialName: org.name };
}

/**
 * The name-only leg: an active name-only row certainly matching the typed
 * words is the no-op; else insert, with the spelling-key backstop making the
 * same-spelling race safe (the loser re-reads the winner by key).
 */
async function addNameOnlyRefusal(
  tx: Transaction,
  personId: string,
  typedName: string,
): Promise<CandidateRefusalListRow> {
  const candidates = await activeNameOnlyCandidates(tx, personId, typedName);
  const already = candidates.find((row) => isCertainCompanyNameMatch(row.companyName, typedName));
  if (already !== undefined) return { ...already, officialName: null };
  const [inserted] = await tx
    .insert(candidateRefusals)
    .values({ personId, refusedOrgId: null, companyName: typedName })
    .onConflictDoNothing()
    .returning();
  if (inserted !== undefined) return { ...inserted, officialName: null };
  const key = companyNameKey(typedName);
  const [existing] = await tx
    .select()
    .from(candidateRefusals)
    .where(
      and(
        eq(candidateRefusals.personId, personId),
        isNull(candidateRefusals.refusedOrgId),
        isNull(candidateRefusals.revokedAt),
        sql`mw_company_name_key(${candidateRefusals.companyName}) = ${key}`,
      ),
    )
    .limit(1);
  if (existing === undefined) {
    // Unreachable outside a torn race with a concurrent revoke; fail loud.
    throw new Error("candidate refusal add lost a revoke race — retry");
  }
  return { ...existing, officialName: null };
}

export interface CandidateRefusalRef {
  /** The refusing person (persons.id — the candidate realm session's own). */
  personId: string;
  /** The refusal row to revoke (`candidate_refusals.id`). */
  refusalId: string;
}

/**
 * Revoke one refusal by its ROW id (a name-only row leaves by the
 * same door as a bound one; the pair may match again) — one-shot:
 * `revoked_at` is set once and never cleared; a later add appends a NEW row,
 * so the history stays readable. The person predicate scopes the write to
 * the caller's own rows. Idempotent: revoking a row that is not the person's
 * own active refusal is a no-op returning null (missing persons and foreign
 * rows land here too — no existence oracle), and a malformed `refusalId` is
 * the same no-op instead of a raw uuid-cast error.
 */
export async function revokeCandidateRefusal(
  db: AnyDb,
  input: CandidateRefusalRef,
): Promise<CandidateRefusal | null> {
  if (!UUID_PATTERN.test(input.refusalId)) return null;
  return await withTransaction(db, async (tx) => {
    const [revoked] = await tx
      .update(candidateRefusals)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(candidateRefusals.id, input.refusalId),
          eq(candidateRefusals.personId, input.personId),
          isNull(candidateRefusals.revokedAt),
        ),
      )
      .returning();
    return revoked ?? null;
  });
}

/** How many near registrations one name-only row offers at most. */
const CANDIDATE_REFUSAL_SUGGESTIONS_PER_ROW = 3;

/** One near registration offered for a name-only row — ask whether this is the company the person meant. */
export interface CandidateRefusalSuggestion {
  /** The near registered org (`organizations.id`) — the key for either answer. */
  organizationId: string;
  /** The org's LIVE official name — always the primary display (ADR-0203 ruling 4). */
  officialName: string;
  /** The declared known name the nearness came through, only when the official name is not itself near. */
  matchedName?: string;
}

/** One name-only row with at least one suggestion; rows with none are not listed. */
export interface CandidateRefusalSuggestionRow {
  /** The name-only refusal row (`candidate_refusals.id`). */
  refusalId: string;
  /** At most {@link CANDIDATE_REFUSAL_SUGGESTIONS_PER_ROW}, in the near read's order (`name` asc, `id` asc). */
  suggestions: CandidateRefusalSuggestion[];
}

async function isSuggestionDismissed(
  tx: Transaction,
  personId: string,
  organizationId: string,
): Promise<boolean> {
  const [row] = await tx
    .select({ id: candidateRefusalSuggestionDismissals.id })
    .from(candidateRefusalSuggestionDismissals)
    .where(
      and(
        eq(candidateRefusalSuggestionDismissals.personId, personId),
        eq(candidateRefusalSuggestionDismissals.dismissedOrgId, organizationId),
      ),
    )
    .limit(1);
  return row !== undefined;
}

/**
 * The suggestion lane's read: for each of the person's active
 * NAME-ONLY rows, the registrations NEAR the person's words
 * (`listNearOrganizationsByName` — same core with the legal form free to
 * differ, or a lexical containment either way), minus the organizations the
 * person already answered — dismissed pairs, and organizations they hold an
 * active BOUND row for — cut to {@link CANDIDATE_REFUSAL_SUGGESTIONS_PER_ROW}
 * per row, rows without a suggestion omitted. Nothing is stored: nearness is
 * re-derived on every read, so whatever created it (a registration, a
 * rename, a declared name) surfaces on the next load and a stale
 * suggestion cannot linger. Two same-named twins that kept a row unbound
 * both appear here — the disambiguation the certain match refused to guess
 * is the person's. Rows come oldest first; the near read's cap bounds each
 * row's candidate set before the subtraction.
 */
export async function listCandidateRefusalSuggestions(
  db: AnyDb,
  personId: string,
): Promise<CandidateRefusalSuggestionRow[]> {
  return await withTransaction(db, async (tx) => {
    const nameOnlyRows = await tx
      .select({ id: candidateRefusals.id, companyName: candidateRefusals.companyName })
      .from(candidateRefusals)
      .where(
        and(
          eq(candidateRefusals.personId, personId),
          isNull(candidateRefusals.refusedOrgId),
          isNull(candidateRefusals.revokedAt),
        ),
      )
      .orderBy(candidateRefusals.createdAt, candidateRefusals.id);
    if (nameOnlyRows.length === 0) return [];
    const answered = new Set<string>();
    for (const { orgId } of await tx
      .select({ orgId: candidateRefusalSuggestionDismissals.dismissedOrgId })
      .from(candidateRefusalSuggestionDismissals)
      .where(eq(candidateRefusalSuggestionDismissals.personId, personId))) {
      answered.add(orgId);
    }
    for (const { orgId } of await tx
      .select({ orgId: candidateRefusals.refusedOrgId })
      .from(candidateRefusals)
      .where(and(eq(candidateRefusals.personId, personId), isNull(candidateRefusals.revokedAt)))) {
      if (orgId !== null) answered.add(orgId);
    }
    const rows: CandidateRefusalSuggestionRow[] = [];
    for (const row of nameOnlyRows) {
      const hits = await listNearOrganizationsByName(tx, { name: row.companyName });
      const suggestions = hits
        .filter((hit) => !answered.has(hit.id))
        .slice(0, CANDIDATE_REFUSAL_SUGGESTIONS_PER_ROW)
        .map((hit) => ({
          organizationId: hit.id,
          officialName: hit.name,
          ...(hit.matchedName === undefined ? {} : { matchedName: hit.matchedName }),
        }));
      if (suggestions.length > 0) rows.push({ refusalId: row.id, suggestions });
    }
    return rows;
  });
}

export interface ConfirmCandidateRefusalSuggestionInput {
  /** The answering person (persons.id — the candidate realm session's own). */
  personId: string;
  /** The name-only row the suggestion sat under (`candidate_refusals.id`). */
  refusalId: string;
  /** The suggested org the person confirmed (`organizations.id`). */
  organizationId: string;
}

/**
 * Confirmation: bind the person’s name-only row to the suggested
 * organization — `refused_org_id` set, `company_name` (their words) kept,
 * no new row — from which moment the pair is blocked in both directions,
 * exactly as a pick would. Nearness is NOT re-verified: the answer is an
 * explicit designation with a pick's weight, and the org's identity is
 * public. Typed refusal, nothing written: a malformed or nonexistent org
 * refuses `refused_org_not_found` (the pick arm's rule). Silent no-op
 * returning null: a row that is not the person's own ACTIVE NAME-ONLY row —
 * foreign, already bound, revoked, missing, or a malformed id (no existence
 * oracle). When the person already holds an active BOUND row for that org,
 * the two rows fold into one: the name-only row is revoked and the bound
 * row returned, so the org partial unique is never hit. The result carries
 * the org's live `officialName` in the list's shape.
 */
export async function confirmCandidateRefusalSuggestion(
  db: AnyDb,
  input: ConfirmCandidateRefusalSuggestionInput,
): Promise<CandidateRefusalListRow | null> {
  if (!UUID_PATTERN.test(input.organizationId)) refuse("refused_org_not_found");
  if (!UUID_PATTERN.test(input.refusalId)) return null;
  return await withTransaction(db, async (tx) => {
    const [org] = await tx
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(eq(organizations.id, input.organizationId))
      .limit(1);
    if (org === undefined) refuse("refused_org_not_found");
    const [row] = await tx
      .select({ id: candidateRefusals.id })
      .from(candidateRefusals)
      .where(
        and(
          eq(candidateRefusals.id, input.refusalId),
          eq(candidateRefusals.personId, input.personId),
          isNull(candidateRefusals.refusedOrgId),
          isNull(candidateRefusals.revokedAt),
        ),
      )
      .limit(1);
    if (row === undefined) return null;
    const already = await activeOrgRefusal(tx, input.personId, org.id);
    if (already !== undefined) {
      await tx
        .update(candidateRefusals)
        .set({ revokedAt: new Date() })
        .where(and(eq(candidateRefusals.id, row.id), isNull(candidateRefusals.revokedAt)));
      return { ...already, officialName: org.name };
    }
    const [bound] = await tx
      .update(candidateRefusals)
      .set({ refusedOrgId: org.id })
      .where(and(eq(candidateRefusals.id, row.id), isNull(candidateRefusals.refusedOrgId)))
      .returning();
    // Unreachable outside a torn race with a concurrent bind of the same row.
    if (bound === undefined) return null;
    return { ...bound, officialName: org.name };
  });
}

export interface DismissCandidateRefusalSuggestionInput {
  /** The answering person (persons.id — the candidate realm session's own). */
  personId: string;
  /** The suggested org the person rejected (`organizations.id`). */
  organizationId: string;
  /** Injectable clock for tests; absent, the database clock stamps the row. */
  now?: Date;
}

/**
 * Rejection: record the PAIR (person, organization) so
 * that organization is never suggested to them again — on this row, on any
 * other name-only row, on one added later under another spelling — and the
 * late certain match ({@link bindLateCertainMatches}) leaves the pair alone.
 * The rejection applies to the company across all spellings. Idempotent (ON CONFLICT DO
 * NOTHING on the pair unique) and the person's own add is never gated by it
 * — a later pick or a typed name's unique certain match binds as before.
 * Typed refusals, nothing written: `person_not_found`,
 * `refused_org_not_found` (malformed ids included). Returns the record.
 */
export async function dismissCandidateRefusalSuggestion(
  db: AnyDb,
  input: DismissCandidateRefusalSuggestionInput,
): Promise<CandidateRefusalSuggestionDismissal> {
  if (!UUID_PATTERN.test(input.organizationId)) refuse("refused_org_not_found");
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) refuse("person_not_found");
    const [org] = await tx
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.id, input.organizationId))
      .limit(1);
    if (org === undefined) refuse("refused_org_not_found");
    const [inserted] = await tx
      .insert(candidateRefusalSuggestionDismissals)
      .values({ personId: input.personId, dismissedOrgId: org.id, dismissedAt: input.now })
      .onConflictDoNothing()
      .returning();
    if (inserted !== undefined) return inserted;
    const [existing] = await tx
      .select()
      .from(candidateRefusalSuggestionDismissals)
      .where(
        and(
          eq(candidateRefusalSuggestionDismissals.personId, input.personId),
          eq(candidateRefusalSuggestionDismissals.dismissedOrgId, org.id),
        ),
      )
      .limit(1);
    if (existing === undefined) {
      // Unreachable outside a torn race with the person's own erasure; fail loud.
      throw new Error("candidate refusal suggestion dismissal lost an erasure race — retry");
    }
    return existing;
  });
}

/**
 * One active refusal as the settings section and `list_refusals` read it:
 * the row plus the bound org's LIVE official name (ADR-0203 ruling 2 — the
 * person's words are the stored snapshot, the annotation follows a rename).
 * `officialName` is null exactly on name-only rows.
 */
export type CandidateRefusalListRow = CandidateRefusal & { officialName: string | null };

/** The person's active refusals, oldest first — the settings section's read. */
export async function listCandidateRefusals(
  db: AnyDb,
  personId: string,
): Promise<CandidateRefusalListRow[]> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({ refusal: candidateRefusals, officialName: organizations.name })
      .from(candidateRefusals)
      .leftJoin(organizations, eq(candidateRefusals.refusedOrgId, organizations.id))
      .where(and(eq(candidateRefusals.personId, personId), isNull(candidateRefusals.revokedAt)))
      .orderBy(candidateRefusals.createdAt, candidateRefusals.id);
    return rows.map((row) => ({ ...row.refusal, officialName: row.officialName }));
  });
}

/** One designation as the person's own ledger reads it: the words they used, at the instant they used them. */
export interface CandidateRefusalHistoryRow {
  id: string;
  companyName: string;
  createdAt: Date;
}

/**
 * The person's EVERY designation, newest first — revoked rows included,
 * because the /privacy ledger records that a designation HAPPENED
 * (`created_at`), not that one stands: a revocation adds no row (the ③ list
 * tells the present), and a re-designation is a new row of its own. One row
 * = one fact, carried in the person's words (`company_name`), never the
 * bound org's live name.
 */
export async function listCandidateRefusalHistoryForPerson(
  db: AnyDb,
  personId: string,
): Promise<CandidateRefusalHistoryRow[]> {
  if (!UUID_PATTERN.test(personId)) return [];
  return await db
    .select({
      id: candidateRefusals.id,
      companyName: candidateRefusals.companyName,
      createdAt: candidateRefusals.createdAt,
    })
    .from(candidateRefusals)
    .where(eq(candidateRefusals.personId, personId))
    .orderBy(desc(candidateRefusals.createdAt), desc(candidateRefusals.id));
}

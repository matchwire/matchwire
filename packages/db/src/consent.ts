import {
  ACTIVE_CANDIDACY_STATES,
  type ConsentEvent,
  type ConsentEventKind,
  disclosurePolicyFor,
  FIT_EXPOSURE_SURFACES,
  FIT_EXPOSURE_WINDOW_DAYS,
  type GrantConsentInput,
  grantConsentInputSchema,
  type IdentityGrantTrigger,
  type IdentityRecordForPair,
  JOB_FIT_REJUDGE_MAX_ATTEMPTS,
  JOB_FIT_REJUDGE_TASK,
  jobFitRejudgeJobKey,
  type MaterialMilestone,
  milestoneReachAtLeast,
  policyMilestone,
  resolveConsentState,
  type SharingEndTrigger,
  type VisibilityLevel,
  type WithdrawConsentInput,
  withdrawConsentInputSchema,
} from "@matchwire/schema";
import { and, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { foldDisclosurePolicies } from "./disclosure-policy";
import { UUID_PATTERN } from "./ids";
import { interestedJobIdsForPersonInTx } from "./job-fit-interest-pairs";
import { personTokenInTx } from "./person-token";
import { compareJobIdsForRejudge, enqueueJobInTx } from "./queue";
import {
  candidacies,
  consentRecords,
  impressions,
  organizations,
  persons,
  requisitions,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The consent seam contains the choke points every consent grant and
 * withdrawal flows through — the ONLY application writers of
 * `consent_records` (ADR-0067's append-only stream). Granting an
 * organization's request for the name calls {@link grantConsent}, on the
 * web by the person and over MCP by their own AI; today no page and no
 * tool calls {@link withdrawConsent}, its kept counterpart; the milestone
 * auto-open seam calls {@link recordIdentityAutoOpen} (revised
 * ADR-0200 — applying and mutual interest are both reaches of the person's
 * own standing policy); the sharing-end clock calls
 * {@link recordSharingEndConsentClosure}; nothing else inserts rows. Mirrors
 * the `recordInterest` / `publishNotification` posture:
 *
 * - The pair Zod-parses its input BEFORE touching the DB; every refusal is
 *   the typed {@link ConsentRefusedError} and writes NOTHING. The seam arm
 *   takes no untrusted input at all: its caller hands it values the
 *   milestone transaction already resolved, and a refused transition never
 *   reaches it.
 * - The choke point itself requires actor = subject: `actorPersonId` must
 *   equal `personId` (ADR-0093 — consent grant/withdrawal is the person's own
 *   act, by hand or through their own AI; no actor ≠ subject caller exists).
 *   Mismatch refuses `not_self` by pure string comparison BEFORE any DB
 *   access, so it leaks no existence signal. The callers take the person from
 *   the session or from the AI's credential, which is the SECOND defense
 *   layer, not the only one.
 * - Person resolution is global (persons are organization-less) and
 *   oracle-free: nonexistent and garbage `personId` are indistinguishable
 *   (`person_not_found`).
 * - Every call appends — no dedupe, no no-op suppression: the
 *   permutation-invariant fold `resolveConsentState` absorbs re-grants and
 *   redundant withdrawals, and history-as-actions is the honest receipt.
 * - Every row is a consent, or the end of one: same-organization access is
 *   automatic inside `canDisclose` and never a row. `occurred_at` is
 *   server-fixed; the client never supplies time.
 * - Reading one's own settings is a same-organization read: NO `disclosure_events`
 *   row and no impressions (ADR-0067 — only cross-organization crossings are
 *   recorded).
 * - Every append re-judges the pair's fit reports: the stored
 *   judgment is stamped with the disclosure stage its materials were
 *   projected at, so a stage that moved is a stale report. Each writer below
 *   enqueues `agent:job_fit_rejudge` for the jobs the (grantee, person) pair
 *   reaches in the scan's own universe ({@link enqueueFitRejudgeForPair}) in
 *   the SAME transaction — no dedupe on "did the fold actually move": the
 *   scan's digest short-circuit folds a no-op append into zero LLM calls.
 */

/** Why {@link grantConsent} or {@link withdrawConsent} refused. Refusals write NOTHING. */
export type ConsentRefusalReason =
  /** The operator is not the subject (`actorPersonId !== personId`) — pure comparison before any DB access, so it never becomes an existence oracle (ADR-0093: consent changes are the person's own act). */
  | "not_self"
  /** The person id resolves to no person (garbage / missing are indistinguishable — no existence oracle). */
  | "person_not_found"
  /** The grantee is not an existing organization (garbage / missing are indistinguishable). */
  | "grantee_not_found";

/** Stable, non-leaky refusal — safe to surface verbatim (the web form maps these). */
export class ConsentRefusedError extends Error {
  override name = "ConsentRefusedError";
  constructor(
    readonly reason: ConsentRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<ConsentRefusalReason, string> = {
  not_self: "consent can only be changed by the person themself",
  person_not_found: "no such person",
  grantee_not_found: "no such grantee organization",
};

function refuse(reason: ConsentRefusalReason): never {
  throw new ConsentRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

/**
 * Grantee validation: existence only (garbage = missing). There is no
 * own-organization arm: the subject of a consent record is a candidate, who
 * belongs to no organization (ADR-0070), so every grantee is a third party.
 */
async function assertGrantee(tx: Transaction, granteeOrganizationId: string): Promise<void> {
  if (!UUID_PATTERN.test(granteeOrganizationId)) refuse("grantee_not_found");
  const [org] = await tx
    .select({ id: organizations.id })
    .from(organizations)
    .where(eq(organizations.id, granteeOrganizationId))
    .limit(1);
  if (org === undefined) refuse("grantee_not_found");
}

/** The appended event, echoed back — `id` is the future `consentRef`. */
export interface ConsentWriteResult {
  id: string;
  kind: ConsentEventKind;
  /** The granted level; null on `withdrawn` events. */
  level: VisibilityLevel | null;
  /** Server-fixed (web parity — the client never supplies time). */
  occurredAt: Date;
}

/** Shared mapper from a `consent_records` row to the pure fold's camelCase event. */
export function toConsentEvent(row: typeof consentRecords.$inferSelect): ConsentEvent {
  return {
    id: row.id,
    personToken: row.personToken,
    granteeOrganizationId: row.granteeOrganizationId,
    kind: row.kind,
    level: row.level,
    grantTrigger: row.grantTrigger,
    endTrigger: row.endTrigger,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

/**
 * Serialize every writer of one (person, grantee) consent pair for the rest
 * of its transaction — the `recordInterest` posture. The seam's emptiness
 * condition is a read-then-insert, so without this two concurrent milestone
 * transactions could both see an empty stream and double-write, and an
 * explicit verb racing the seam could be read-skipped; under the shared lock
 * the seam and the person's own verbs commit in a strict order per pair.
 */
export async function lockConsentPair(
  tx: Transaction,
  personToken: string,
  granteeOrganizationId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`consent:${personToken}:${granteeOrganizationId}`}, 42))`,
  );
}

/**
 * Re-judge the fit reports a changed disclosure stage reaches:
 * one `agent:job_fit_rejudge` per job the (grantee organization, person)
 * pair is in the fit-scan universe for — the jobs of the person's ACTIVE
 * candidacies at the grantee, and the jobs the grantee's staff saw the
 * person served for on any matched-candidates surface
 * (`FIT_EXPOSURE_SURFACES`) within the exposure window, plus the
 * jobs the person's own interest stands on unanswered (no proposal, no live
 * decline) — the scan's own three legs narrowed to one person, so
 * a re-judge can never reach a pair the daily walk would not. Folded per job by `jobKey` (the
 * `candidacies.ts` / `impressions.ts` posture); a pair with no job in the
 * universe enqueues nothing. Called inside the writer's transaction after
 * the row is appended: a failed enqueue fails the append.
 *
 * `rejudgeAlongsideJobIds` is the compound writers' own job: a milestone
 * writer that will enqueue its job's key later in the same transaction
 * names it here, and the seam takes the UNION of the pair's universe and
 * that job in the one shared order — so the writer's own key can never fall
 * outside the order when its job is not in the universe (the key row is the
 * lock resource, `compareJobIdsForRejudge`). The writer's later enqueue is
 * then a DO UPDATE on a row this transaction already holds. The person's
 * explicit verbs and the sharing-end closure name nothing.
 */
async function enqueueFitRejudgeForPair(
  tx: Transaction,
  input: {
    personToken: string;
    granteeOrganizationId: string;
    now: Date;
    rejudgeAlongsideJobIds?: readonly string[];
  },
): Promise<void> {
  const candidacyJobs = await tx
    .select({ jobId: requisitions.jobId })
    .from(candidacies)
    .innerJoin(persons, eq(persons.id, candidacies.personId))
    .innerJoin(
      requisitions,
      and(
        eq(requisitions.id, candidacies.requisitionId),
        eq(requisitions.organizationId, candidacies.organizationId),
      ),
    )
    .where(
      and(
        eq(persons.subjectToken, input.personToken),
        eq(candidacies.organizationId, input.granteeOrganizationId),
        inArray(candidacies.state, [...ACTIVE_CANDIDACY_STATES]),
      ),
    );
  const since = new Date(input.now.getTime() - FIT_EXPOSURE_WINDOW_DAYS * DAY_MS);
  const exposureJobs = await tx
    .select({ jobId: sql<string>`${impressions.context} ->> 'jobId'` })
    .from(impressions)
    .where(
      and(
        eq(impressions.organizationId, input.granteeOrganizationId),
        inArray(impressions.surface, [...FIT_EXPOSURE_SURFACES]),
        eq(impressions.itemKind, "person"),
        eq(impressions.itemRef, input.personToken),
        gt(impressions.occurredAt, since),
        sql`${impressions.context} ->> 'jobId' IS NOT NULL`,
      ),
    );
  const interestJobs = await interestedJobIdsForPersonInTx(
    tx,
    { organizationId: input.granteeOrganizationId },
    { personToken: input.personToken, now: input.now },
  );
  // An agreement seat names no job (`requisitions.job_id` null) and a fit
  // report is the job's — nothing to re-judge there (the candidacy choke's
  // own posture); the exposure stamp is validated as the scan validates it.
  const jobIds = new Set<string>();
  for (const row of [...candidacyJobs, ...exposureJobs]) {
    if (row.jobId !== null && UUID_PATTERN.test(row.jobId)) jobIds.add(row.jobId);
  }
  for (const jobId of interestJobs) jobIds.add(jobId);
  for (const jobId of input.rejudgeAlongsideJobIds ?? []) jobIds.add(jobId);
  // Several job keys in one transaction: the shared order.
  for (const jobId of [...jobIds].sort(compareJobIdsForRejudge)) {
    await enqueueJobInTx(
      tx,
      JOB_FIT_REJUDGE_TASK,
      { organizationId: input.granteeOrganizationId, jobId },
      { maxAttempts: JOB_FIT_REJUDGE_MAX_ATTEMPTS, jobKey: jobFitRejudgeJobKey(jobId) },
    );
  }
}

/**
 * The shared write core: require actor = subject, resolve person, validate
 * grantee, append ONE row. The `not_self` check is a pure string comparison
 * that runs BEFORE the transaction opens: on a mismatch the refusal is always
 * `not_self` regardless of whether either id exists (no existence oracle).
 */
async function appendConsentEvent(
  db: AnyDb,
  input: { personId: string; actorPersonId: string; granteeOrganizationId: string },
  event: { kind: ConsentEventKind; level: VisibilityLevel | null },
): Promise<ConsentWriteResult> {
  if (input.actorPersonId !== input.personId) refuse("not_self");
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) refuse("person_not_found");
    await assertGrantee(tx, input.granteeOrganizationId);
    await lockConsentPair(tx, personToken, input.granteeOrganizationId);
    const [row] = await tx
      .insert(consentRecords)
      .values({
        provenance: "provided",
        occurredAt: new Date(),
        personToken,
        granteeOrganizationId: input.granteeOrganizationId,
        kind: event.kind,
        level: event.level,
      })
      .returning();
    if (row === undefined) {
      throw new Error("consent insert returned no row");
    }
    await enqueueFitRejudgeForPair(tx, {
      personToken,
      granteeOrganizationId: input.granteeOrganizationId,
      now: row.occurredAt,
    });
    return { id: row.id, kind: row.kind, level: row.level, occurredAt: row.occurredAt };
  });
}

/**
 * Grant the grantee organization visibility at `level` (`anonymous` | `full`
 * — `"none"` is unrepresentable as a grant; removing visibility is
 * {@link withdrawConsent}). Appends one `granted` event; the fold makes the
 * newest event win.
 */
export async function grantConsent(
  db: AnyDb,
  input: GrantConsentInput,
): Promise<ConsentWriteResult> {
  const parsed = grantConsentInputSchema.parse(input);
  return await appendConsentEvent(db, parsed, { kind: "granted", level: parsed.level });
}

/**
 * Withdraw the grantee organization's visibility. Appends one `withdrawn`
 * event (no level). Redundant withdrawals append too: history is actions, the
 * fold absorbs them.
 */
export async function withdrawConsent(
  db: AnyDb,
  input: WithdrawConsentInput,
): Promise<ConsentWriteResult> {
  const parsed = withdrawConsentInputSchema.parse(input);
  return await appendConsentEvent(db, parsed, { kind: "withdrawn", level: null });
}

/**
 * The identity arm of the ONE milestone auto-open seam (revised
 * ADR-0200): at every pair-milestone transaction point the seam evaluates
 * the person's folded identity policy and, when the reached stage satisfies
 * it, appends ONE `granted`/`full` row — the same row shape as
 * {@link grantConsent}, plus `grant_trigger` so the record rail can name why
 * it fired. Applying is one such reach (trigger `application` — the
 * confirmation screen still names the disclosure under the default policy),
 * mutual interest is another (trigger `mutual_interest` — the promise the
 * job page makes where the person expresses interest,
 * `search:job.interestedConsequenceMutualOpens`, which the implementation keeps).
 *
 * Writes NOTHING when the pair's consent stream holds an event the person
 * (or a previous epoch's grant) authored — with ONE re-arming exception: a stream whose LATEST
 * event is a clock-written withdrawal
 * (`end_trigger` set) reads as empty, because the sharing-end clock closed a
 * finished relationship and a post-grace re-match starts a new epoch. The
 * person's own explicit withdrawal (no `end_trigger`) still blocks forever —
 * the ADR-0109 posture (automation never passes over the person's explicit
 * acts; reopening is the person's own act alone) is untouched, and the one
 * emptiness-or-rearmed condition stays both idempotence and that posture.
 * actor = subject holds by construction: every trigger is the person's own
 * act or a stage their standing policy pre-answered, and the caller hands
 * ids the milestone transaction already resolved. `occurredAt` is
 * server-fixed at the reach's own instant, so a later withdrawal wins the
 * fold. Called ONLY via `recordMaterialAutoOpens` (the seam runs this arm
 * FIRST, so a fresh identity grant lifts the pair to `full` before the
 * material gate reads the level). `rejudgeAlongsideJobIds` is the calling
 * writer's own job for the re-judge enqueue's shared order
 * ({@link enqueueFitRejudgeForPair}); it is read only when this arm writes.
 */
export async function recordIdentityAutoOpen(
  tx: Transaction,
  input: {
    personId: string;
    granteeOrganizationId: string;
    reachedMilestone: MaterialMilestone;
    trigger: IdentityGrantTrigger;
    rejudgeAlongsideJobIds?: readonly string[];
  },
): Promise<{ granted: boolean }> {
  const personToken = await personTokenInTx(tx, input.personId);
  if (personToken === null) return { granted: false };
  const policy = disclosurePolicyFor(await foldDisclosurePolicies(tx, personToken), "identity");
  const required = policyMilestone(policy);
  if (required === null || !milestoneReachAtLeast(input.reachedMilestone, required)) {
    return { granted: false };
  }
  // The emptiness read below decides a write: take the pair's lock first so
  // a concurrent reach (or the person's own explicit verb) cannot slip
  // between the read and the insert.
  await lockConsentPair(tx, personToken, input.granteeOrganizationId);
  // The fold's own total order (occurredAt, createdAt, id), inverted: the
  // stream's latest event decides whether the arm is armed — absent (empty
  // stream) or a clock-written withdrawal both arm it; anything else is an
  // act the arm must not pass over.
  const [latest] = await tx
    .select({ kind: consentRecords.kind, endTrigger: consentRecords.endTrigger })
    .from(consentRecords)
    .where(
      and(
        eq(consentRecords.personToken, personToken),
        eq(consentRecords.granteeOrganizationId, input.granteeOrganizationId),
      ),
    )
    .orderBy(
      desc(consentRecords.occurredAt),
      desc(consentRecords.createdAt),
      desc(consentRecords.id),
    )
    .limit(1);
  if (latest !== undefined && !(latest.kind === "withdrawn" && latest.endTrigger !== null)) {
    return { granted: false };
  }
  const [row] = await tx
    .insert(consentRecords)
    .values({
      provenance: "provided",
      occurredAt: new Date(),
      personToken,
      granteeOrganizationId: input.granteeOrganizationId,
      kind: "granted",
      level: "full",
      grantTrigger: input.trigger,
    })
    .returning();
  if (row === undefined) {
    throw new Error("consent insert returned no row");
  }
  await enqueueFitRejudgeForPair(tx, {
    personToken,
    granteeOrganizationId: input.granteeOrganizationId,
    now: row.occurredAt,
    ...(input.rejudgeAlongsideJobIds !== undefined && {
      rejudgeAlongsideJobIds: input.rejudgeAlongsideJobIds,
    }),
  });
  return { granted: true };
}

/**
 * The consent leg of the sharing-end clock's closure transaction —
 * a tx-taking system arm in the `recordIdentityAutoOpen` posture: no actor
 * check (the sweep is nobody's hand — the trigger names the provenance), the
 * caller hands it values its own transaction already resolved, and the pair
 * lock serializes it against the person's explicit verbs and the milestone
 * seam. Appends ONE `withdrawn` row carrying `end_trigger` iff the pair's
 * fold currently holds a `full` grant — an already-withdrawn pair (the
 * person's own act, or an earlier closure) appends nothing, which is both
 * idempotence and the no-duplicate-row acceptance criterion. `occurredAt` is
 * the sweep's own instant, passed in so every leg of one closure carries one
 * timestamp.
 */
export async function recordSharingEndConsentClosure(
  tx: Transaction,
  input: { personToken: string; granteeOrganizationId: string; occurredAt: Date },
): Promise<{ withdrawn: boolean }> {
  await lockConsentPair(tx, input.personToken, input.granteeOrganizationId);
  const rows = await tx
    .select()
    .from(consentRecords)
    .where(eq(consentRecords.personToken, input.personToken));
  const grant = resolveConsentState(rows.map(toConsentEvent)).get(input.granteeOrganizationId);
  if (grant?.level !== "full") return { withdrawn: false };
  const [row] = await tx
    .insert(consentRecords)
    .values({
      provenance: "provided",
      occurredAt: input.occurredAt,
      personToken: input.personToken,
      granteeOrganizationId: input.granteeOrganizationId,
      kind: "withdrawn",
      level: null,
      endTrigger: "engagement_ended",
    })
    .returning();
  if (row === undefined) {
    throw new Error("consent insert returned no row");
  }
  await enqueueFitRejudgeForPair(tx, {
    personToken: input.personToken,
    granteeOrganizationId: input.granteeOrganizationId,
    now: input.occurredAt,
  });
  return { withdrawn: true };
}

/**
 * What the pair's consent stream says about the name, for the person's OWN
 * screens (ADR-0200's "copy reads the record before the policy"),
 * read for SEVERAL companies in one transaction: `full` — the fold opens the
 * name now; `anonymous` — an active grant keeps the name hidden;
 * `withdrawn` — the stream's latest event is the person's own
 * withdrawal (no `end_trigger`), which the milestone seam never passes over;
 * `none` — nothing recorded, or a clock-written closure the seam re-arms
 * on. The fold is per grantee (`resolveConsentState` keys by organization),
 * never across organizations. A non-UUID organization id reads `none`
 * (garbage = nothing recorded, no existence oracle); an empty set reads an
 * empty map without touching the database. The vocabulary lives in
 * `@matchwire/schema` ({@link IdentityRecordForPair}), beside the rule the
 * screens judge it by (`mutualOpensName`).
 */
export async function readIdentityRecordsForPairs(
  db: AnyDb,
  input: { personId: string; organizationIds: readonly string[] },
): Promise<Map<string, IdentityRecordForPair>> {
  const records = new Map<string, IdentityRecordForPair>();
  const wanted = [...new Set(input.organizationIds)];
  for (const organizationId of wanted) records.set(organizationId, "none");
  const valid = wanted.filter((organizationId) => UUID_PATTERN.test(organizationId));
  if (valid.length === 0) return records;
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, input.personId);
    if (personToken === null) return records;
    const rows = await tx
      .select()
      .from(consentRecords)
      .where(
        and(
          eq(consentRecords.personToken, personToken),
          inArray(consentRecords.granteeOrganizationId, valid),
        ),
      )
      .orderBy(
        desc(consentRecords.occurredAt),
        desc(consentRecords.createdAt),
        desc(consentRecords.id),
      );
    const state = resolveConsentState(rows.map(toConsentEvent));
    // Newest-first, so the first row met per organization is its latest event.
    const latestByOrganization = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      if (!latestByOrganization.has(row.granteeOrganizationId)) {
        latestByOrganization.set(row.granteeOrganizationId, row);
      }
    }
    for (const organizationId of valid) {
      const level = state.get(organizationId)?.level;
      if (level === "full" || level === "anonymous") {
        records.set(organizationId, level);
        continue;
      }
      const latest = latestByOrganization.get(organizationId);
      const isOwnWithdrawal =
        latest !== undefined && latest.kind === "withdrawn" && latest.endTrigger === null;
      if (isOwnWithdrawal) {
        records.set(organizationId, "withdrawn");
      }
    }
    return records;
  });
}

/** The one-company read — a thin skin over {@link readIdentityRecordsForPairs}, so the rule has one home. */
export async function readIdentityRecordForPair(
  db: AnyDb,
  input: { personId: string; organizationId: string },
): Promise<IdentityRecordForPair> {
  const records = await readIdentityRecordsForPairs(db, {
    personId: input.personId,
    organizationIds: [input.organizationId],
  });
  return records.get(input.organizationId) ?? "none";
}

/** One organization on the candidate's visibility-settings list, with its folded level. */
export interface ConsentGranteeEntry {
  organizationId: string;
  organizationName: string;
  /** The folded active level; `"none"` = deny-by-default rendered, not implied. */
  activeLevel: VisibilityLevel;
  /** `consent_records.id` of the winning grant, when one is active. */
  consentRef?: string;
}

/** One consent-history row — the demonstrable receipt, newest-first. */
export interface ConsentHistoryEntry {
  id: string;
  organizationId: string;
  organizationName: string;
  kind: ConsentEventKind;
  level: VisibilityLevel | null;
  /** Why a seam-written grant fired; null/absent on withdrawals and hand-written grants. */
  grantTrigger?: IdentityGrantTrigger | null;
  /** Why a clock-written withdrawal fired; null/absent on the person's own acts. */
  endTrigger?: SharingEndTrigger | null;
  occurredAt: Date;
}

export interface ConsentOverview {
  /** Every organization ever touched by this person's consent stream. */
  grantees: ConsentGranteeEntry[];
  /** Newest-first under the fold's total order, inverted. */
  history: ConsentHistoryEntry[];
}

/**
 * The candidate-facing consent read uses one query and one fold.
 * Grantee names inner-join `organizations` (the FK is NO ACTION, so a
 * referenced organization cannot disappear). Same oracle-free posture as the
 * writes: nonexistent / cross-organization / garbage `personId` → `null`. A person
 * reading their own settings is a same-organization read — no `disclosure_events`
 * row, no impressions.
 */
export async function getConsentOverviewForPerson(
  db: AnyDb,
  personId: string,
): Promise<ConsentOverview | null> {
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, personId);
    if (personToken === null) return null;

    // Newest-first = the fold's total tiebreak (occurredAt, createdAt, id), inverted.
    const rows = await tx
      .select({ record: consentRecords, organizationName: organizations.name })
      .from(consentRecords)
      .innerJoin(organizations, eq(organizations.id, consentRecords.granteeOrganizationId))
      .where(eq(consentRecords.personToken, personToken))
      .orderBy(
        desc(consentRecords.occurredAt),
        desc(consentRecords.createdAt),
        desc(consentRecords.id),
      );

    const state = resolveConsentState(rows.map(({ record }) => toConsentEvent(record)));
    const names = new Map<string, string>(
      rows.map(({ record, organizationName }) => [record.granteeOrganizationId, organizationName]),
    );
    const grantees = [...names.entries()]
      .map(([organizationId, organizationName]): ConsentGranteeEntry => {
        const grant = state.get(organizationId);
        return {
          organizationId,
          organizationName,
          activeLevel: grant?.level ?? "none",
          ...(grant !== undefined && { consentRef: grant.consentRef }),
        };
      })
      .sort(
        (a, b) =>
          a.organizationName.localeCompare(b.organizationName) ||
          a.organizationId.localeCompare(b.organizationId),
      );
    const history = rows.map(
      ({ record, organizationName }): ConsentHistoryEntry => ({
        id: record.id,
        organizationId: record.granteeOrganizationId,
        organizationName,
        kind: record.kind,
        level: record.level,
        grantTrigger: record.grantTrigger,
        endTrigger: record.endTrigger,
        occurredAt: record.occurredAt,
      }),
    );
    return { grantees, history };
  });
}

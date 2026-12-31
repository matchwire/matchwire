import {
  canDiscloseMaterial,
  defaultMaterialConsentMaterialState,
  type DisclosureContext,
  type IdentityGrantTrigger,
  type MaterialCompanyShareState,
  type MaterialConsentEvent,
  type MaterialConsentEventKind,
  type MaterialDisclosurePolicy,
  type MaterialMilestone,
  type MaterialMilestoneReach,
  type MaterialShareInput,
  materialShareInputSchema,
  isDeliverableMaterial,
  isLaterEvent,
  isMaterialDisclosureSourceKind,
  MATERIAL_DISCLOSURE_SOURCE_KINDS,
  type MaterialDisclosureSourceKind,
  NOTIFICATION_EVENT_VERSION,
  type NotificationChannel,
  milestoneReachAtLeast,
  policyMilestone,
  resolveConsentState,
  resolveMaterialConsentState,
  type SetMaterialDisclosurePolicyInput,
  setMaterialDisclosurePolicyInputSchema,
  type SharingEndTrigger,
  type VisibilityLevel,
} from "@matchwire/schema";
import { and, desc, eq, exists, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { recordIdentityAutoOpen, toConsentEvent } from "./consent";
import { pairSharingClockClosedAt } from "./sharing-clock";
import { recordContactAutoOpens } from "./contact-share";
import { UUID_PATTERN } from "./ids";
import { personTokenInTx } from "./person-token";
import { listDeliverableMaterials, materialDeliveryColumns } from "./material-deliverability";
import { evaluateDeclaredMaterialRequests, fileCompanyStageRequests } from "./material-requests";
import { publishNotification } from "./notifications";
import { type RequisitionSeat, seatNotificationSubject } from "./seat";
import {
  candidacies,
  consentRecords,
  candidacyTransitions,
  disclosureEvents,
  interviewSlots,
  matchOutcomes,
  type MaterialGrantTrigger,
  materialConsentRecords,
  organizations,
  persons,
  profileImportSources,
} from "./schema";
import { type AnyDb, type Transaction, withTransaction } from "./transaction";
import { defaultChannels } from "./notification-channels";

/**
 * The material disclosure seam (ADR-0159) — the ONLY application writer of
 * `material_consent_records`, and a registered writer of `disclosure_events`
 * (the explicit grant appends its `opened` row in the same transaction).
 * Mirrors the `grantConsent`/`withdrawConsent` posture:
 *
 * - Every write Zod-parses its input BEFORE touching the DB; every refusal is
 *   the typed {@link MaterialConsentRefusedError} and writes NOTHING.
 * - The choke itself requires actor = subject: `actorPersonId` must equal
 *   `personId` (ADR-0093 — consent moves are the person's own, human-UI act).
 *   Mismatch refuses `not_self` by pure string comparison BEFORE any DB
 *   access. The web route's session-only sourcing is the second defense
 *   layer, not the only one. The three consent verbs are the person's own
 *   act on the screen AND over MCP with the same argument shape (ADR-0159;
 *   `docs/product-canon.md` §2): `setMaterialDisclosurePolicy` is
 *   `set_material_disclosure_policy`, `grantMaterialShare` is
 *   `grant_material_share` (the grantee resolved from the person's own
 *   conversation, never taken as input — {@link assertGrantee} checks
 *   existence only), `withdrawMaterialShare` is `withdraw_material_share`.
 *   Distinct from all three is the request-answer lane —
 *   `fulfillMaterialRequestByGrant` → {@link grantMaterialShareByAnswer} —
 *   which is the person's explicit grant written as the answer to a request
 *   (`grant_trigger='request'`), on the screen and over MCP
 *   (`share_material`) alike: it reads no policy and no recorded opening,
 *   because the answer IS the person widening disclosure.
 * - The subject material must be the person's own EXISTING row with something
 *   to hand over (`isDeliverableMaterial`) — garbage, missing, foreign and
 *   undeliverable ids are indistinguishable (`material_not_found`, no
 *   existence oracle). Withdrawal alone accepts an undeliverable row: a share
 *   on record stays the person's to close. Every read on this seam applies
 *   the same judgement, so such a row is never opened, counted or listed. Deleting a material is the fold-side kill switch:
 *   its events survive pseudonymously but no read lists a row that is gone.
 * - Every call appends — no dedupe, no no-op suppression: the
 *   permutation-invariant fold `resolveMaterialConsentState` absorbs
 *   redundancy, and history-as-actions is the honest receipt.
 */

/** Why a material consent verb refused. Refusals write NOTHING. */
export type MaterialConsentRefusalReason =
  /** The operator is not the subject (`actorPersonId !== personId`) — pure comparison before any DB access. */
  | "not_self"
  /** The person id resolves to no person (garbage / missing are indistinguishable). */
  | "person_not_found"
  /** The material is not this person's existing row (garbage / missing / foreign are indistinguishable). */
  | "material_not_found"
  /** The grantee is not an existing organization (garbage / missing are indistinguishable). */
  | "grantee_not_found";

/** Stable, non-leaky refusal — safe to surface verbatim (the web form maps these). */
export class MaterialConsentRefusedError extends Error {
  override name = "MaterialConsentRefusedError";
  constructor(
    readonly reason: MaterialConsentRefusalReason,
    message: string,
  ) {
    super(message);
  }
}

const REFUSAL_MESSAGES: Record<MaterialConsentRefusalReason, string> = {
  not_self: "material sharing can only be changed by the person themself",
  person_not_found: "no such person in this organization",
  material_not_found: "no such material for this person",
  grantee_not_found: "no such grantee organization",
};

function refuse(reason: MaterialConsentRefusalReason): never {
  throw new MaterialConsentRefusedError(reason, REFUSAL_MESSAGES[reason]);
}

/** Shared mapper from a `material_consent_records` row to the pure fold's camelCase event. */
export function toMaterialConsentEvent(
  row: typeof materialConsentRecords.$inferSelect,
): MaterialConsentEvent {
  return {
    id: row.id,
    personToken: row.personToken,
    materialId: row.materialId,
    kind: row.kind,
    policy: row.policy,
    granteeOrganizationId: row.granteeOrganizationId,
    endTrigger: row.endTrigger,
    occurredAt: row.occurredAt,
    createdAt: row.createdAt,
  };
}

/** The appended event, echoed back. */
export interface MaterialConsentWriteResult {
  id: string;
  /** Server-fixed (web parity — the client never supplies time). */
  occurredAt: Date;
}

/**
 * Pair-scoped advisory lock over the material share axis — the
 * `lockConsentPair` posture, one namespace over: every writer whose READ
 * decides a write (the fire point's empty-axis read, and the explicit verbs
 * the fire point must not pass over) takes it first, so a concurrent fire
 * and a person's own verb serialize instead of interleaving (ADR-0109).
 */
async function lockMaterialConsentPair(
  tx: Transaction,
  personToken: string,
  granteeOrganizationId: string,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`material-consent:${personToken}:${granteeOrganizationId}`}, 42))`,
  );
}

/**
 * The material must be the person's own existing row — the ownership
 * predicate lives in the SQL (the profile-import-sources grammar), so
 * foreign, missing, and garbage ids are one refusal. A verb that makes or
 * promises a share (`sharing: "opens"` — the response policy, the explicit
 * grant, the request answer) also requires something to hand over, and an
 * undeliverable row speaks the same `material_not_found`: recording it as
 * shared would tell both sides a material crossed when nothing can. The
 * closing verb (`"closes"`) asks for ownership alone.
 */
async function assertOwnMaterial(
  tx: Transaction,
  personId: string,
  materialId: string,
  sharing: "opens" | "closes",
): Promise<void> {
  if (!UUID_PATTERN.test(materialId)) refuse("material_not_found");
  const [row] = await tx
    .select(materialDeliveryColumns)
    .from(profileImportSources)
    .where(
      and(
        eq(profileImportSources.id, materialId),
        eq(profileImportSources.personId, personId),
        inArray(profileImportSources.kind, MATERIAL_DISCLOSURE_SOURCE_KINDS),
      ),
    )
    .limit(1);
  if (row === undefined) refuse("material_not_found");
  if (sharing === "opens" && !isDeliverableMaterial(row)) refuse("material_not_found");
}

/**
 * Candidates do not belong to an organization. Verify the grantee exists, then require
 * the same recorded access for every organization. Malformed and missing references must
 * give the same result.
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

/**
 * Set the material's disclosure policy. Appends one `policy_set` event and
 * writes NOTHING else — a policy change is never retroactive in either
 * direction (the `setDisclosurePolicy` posture): loosening opens
 * nothing toward already-reached pairs (the next fire point, or ADR-0163's
 * request grammar, is their door), and narrowing closes nothing already
 * opened (`withdrawMaterialShare` is the closing verb). Widening
 * confirmation (the two-warning consent screen) is the web tier's job
 * BEFORE calling — this verb records the already-confirmed decision; the
 * fold makes the newest event win.
 */
export async function setMaterialDisclosurePolicy(
  db: AnyDb,
  input: SetMaterialDisclosurePolicyInput,
): Promise<MaterialConsentWriteResult> {
  const parsed = setMaterialDisclosurePolicyInputSchema.parse(input);
  if (parsed.actorPersonId !== parsed.personId) refuse("not_self");
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, parsed.personId);
    if (personToken === null) refuse("person_not_found");
    await assertOwnMaterial(tx, parsed.personId, parsed.materialId, "opens");
    const occurredAt = new Date();
    const [row] = await tx
      .insert(materialConsentRecords)
      .values({
        provenance: "provided",
        occurredAt,
        personToken,
        materialId: parsed.materialId,
        kind: "policy_set",
        policy: parsed.policy,
      })
      .returning();
    if (row === undefined) throw new Error("material consent insert returned no row");
    return { id: row.id, occurredAt: row.occurredAt };
  });
}

/**
 * The pair's CURRENT whole-profile visibility level toward one organization
 * — the ADR-0067 cross-organization consent fold, read in the SAME
 * transaction. Materials deliberately never ride the intra-entity arm: the
 * person is org-less and an engaging employer is always a third party, so
 * the level is exactly what `consent_records` grants (`none` by default).
 * Every material composition point passes this as the gate's required
 * `level` input — below `full` nothing opens, records, lists, or serves
 * (materials must never reveal a name while the candidate is anonymous). The
 * identity share request and the offer floor read the SAME fold:
 * "is the name open toward this organization" has one answer.
 */
export async function pairWholeProfileLevel(
  tx: Transaction,
  organizationId: string,
  personToken: string,
): Promise<VisibilityLevel> {
  const rows = await tx
    .select()
    .from(consentRecords)
    .where(eq(consentRecords.personToken, personToken));
  return resolveConsentState(rows.map(toConsentEvent)).get(organizationId)?.level ?? "none";
}

/**
 * Grant one organization explicit access to the material. Appends one
 * `company_granted` event and, when the pair's whole-profile level is `full`,
 * the access-began `disclosure_events` row (`opened`) in the same
 * transaction. Below `full` that row waits for the fire point that sees the
 * level reach `full` ({@link recordAutoOpensCore}). No notification fires: the
 * open executes the person's own explicit act (R4).
 */
export async function grantMaterialShare(
  db: AnyDb,
  input: MaterialShareInput,
): Promise<MaterialConsentWriteResult> {
  return await appendShareEvent(db, input, "company_granted");
}

/**
 * The request answer arm's grant: the same `company_granted` +
 * receipt as {@link grantMaterialShare}, stamped `grant_trigger='request'`
 * so the person's ledger can say WHY the share opened — the
 * `recordContactGrantByAnswer` posture on the material column. Only the
 * request choke's answer verbs call it; the shelf's own grant stays bare.
 */
export async function grantMaterialShareByAnswer(
  db: AnyDb,
  input: MaterialShareInput,
): Promise<MaterialConsentWriteResult> {
  return await appendShareEvent(db, input, "company_granted", "request");
}

/**
 * Withdraw one organization's explicit access. Appends one
 * `company_withdrawn` event; the fold closes future access (downloads
 * already made are outside the system's reach — the consent screen says so).
 * A standing withdrawal also blocks milestone auto-opens until a new
 * explicit grant (the fire point's empty-axis condition, ADR-0109).
 */
export async function withdrawMaterialShare(
  db: AnyDb,
  input: MaterialShareInput,
): Promise<MaterialConsentWriteResult> {
  return await appendShareEvent(db, input, "company_withdrawn");
}

async function appendShareEvent(
  db: AnyDb,
  input: MaterialShareInput,
  kind: "company_granted" | "company_withdrawn",
  grantTrigger: MaterialGrantTrigger | null = null,
): Promise<MaterialConsentWriteResult> {
  const parsed = materialShareInputSchema.parse(input);
  if (parsed.actorPersonId !== parsed.personId) refuse("not_self");
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, parsed.personId);
    if (personToken === null) refuse("person_not_found");
    await assertOwnMaterial(
      tx,
      parsed.personId,
      parsed.materialId,
      kind === "company_granted" ? "opens" : "closes",
    );
    await assertGrantee(tx, parsed.granteeOrganizationId);
    // Serialize with the fire point's empty-axis read: a withdrawal (or
    // grant) landing mid-fire must fold AFTER the fire's rows, never be
    // passed over by them (ADR-0109).
    await lockMaterialConsentPair(tx, personToken, parsed.granteeOrganizationId);
    const occurredAt = new Date();
    const [row] = await tx
      .insert(materialConsentRecords)
      .values({
        provenance: "provided",
        occurredAt,
        personToken,
        materialId: parsed.materialId,
        kind,
        granteeOrganizationId: parsed.granteeOrganizationId,
        grantTrigger,
      })
      .returning();
    if (row === undefined) throw new Error("material consent insert returned no row");
    if (kind === "company_granted") {
      // The receipt records access BEGINNING — which the gate only allows
      // under whole-profile `full` (a material grant never bypasses the R3
      // floor). Below full the consent event still appends; the receipt
      // arrives when the pair's level reaches full and the milestone fire
      // point (`recordAutoOpensCore`) observes the standing grant.
      const level = await pairWholeProfileLevel(tx, parsed.granteeOrganizationId, personToken);
      if (level === "full") {
        await tx.insert(disclosureEvents).values({
          provenance: "observed",
          occurredAt,
          personToken,
          granteeOrganizationId: parsed.granteeOrganizationId,
          materialId: parsed.materialId,
          materialAction: "opened",
        });
      }
    }
    return { id: row.id, occurredAt: row.occurredAt };
  });
}

/**
 * The material leg of the sharing-end clock's closure transaction
 * — a tx-taking system arm in the `recordIdentityAutoOpen` posture: no actor
 * check, resolved values in, pair lock first. Appends ONE `company_withdrawn`
 * row carrying `end_trigger` per material whose fold currently holds a
 * `company_granted` toward the organization. The fold is the scan set on
 * purpose — a DELETED material's grant rows survive pseudonymously and close
 * here too, and an already-withdrawn axis (the person's own act, or an
 * earlier closure) appends nothing: idempotence and the no-duplicate
 * acceptance criterion in one condition. `occurredAt` is the sweep's one
 * instant for every leg of the closure.
 */
export async function recordSharingEndMaterialClosures(
  tx: Transaction,
  input: { personToken: string; granteeOrganizationId: string; occurredAt: Date },
): Promise<{ closed: number }> {
  await lockMaterialConsentPair(tx, input.personToken, input.granteeOrganizationId);
  const events = await tx
    .select()
    .from(materialConsentRecords)
    .where(eq(materialConsentRecords.personToken, input.personToken));
  const consent = resolveMaterialConsentState(events.map(toMaterialConsentEvent));
  const toClose: string[] = [];
  for (const [materialId, material] of consent) {
    if (material.companies.get(input.granteeOrganizationId) === "granted") {
      toClose.push(materialId);
    }
  }
  if (toClose.length === 0) return { closed: 0 };
  await tx.insert(materialConsentRecords).values(
    toClose.map((materialId) => ({
      provenance: "provided" as const,
      occurredAt: input.occurredAt,
      personToken: input.personToken,
      materialId,
      kind: "company_withdrawn" as const,
      granteeOrganizationId: input.granteeOrganizationId,
      endTrigger: "engagement_ended" as const,
    })),
  );
  return { closed: toClose.length };
}

/** One organization's explicit share standing on a material, with its display name. */
export interface MaterialShareEntry {
  organizationId: string;
  organizationName: string;
  state: MaterialCompanyShareState;
}

/** The folded, name-resolved disclosure state of one material. */
export interface MaterialDisclosureSummary {
  policy: MaterialDisclosurePolicy;
  /** Explicit per-company standings, name-sorted (id tiebreak). */
  shares: MaterialShareEntry[];
}

/**
 * The candidate-facing disclosure read: one query, one fold, grantee names
 * left-joined (policy rows carry no grantee; the FK is NO ACTION, so a referenced organization cannot
 * disappear). Only the closed stored-original material vocabulary participates;
 * legacy consent history for URL/LAPRAS import inventory remains append-only but
 * cannot re-enter current disclosure state. A row with nothing to hand over
 * reads `private` whatever policy its history holds — a policy on it promises
 * nothing — while its share standings stay, because they are the person's
 * record and theirs to withdraw. Keyed by material id; a material
 * with no events is simply absent (the default `private` state). Oracle-free person resolution:
 * nonexistent / garbage `personId` → `null`. Reading one's own settings is a
 * same-side read — no `disclosure_events` row.
 */
export async function getMaterialDisclosureOverviewForPerson(
  db: AnyDb,
  personId: string,
): Promise<Map<string, MaterialDisclosureSummary> | null> {
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, personId);
    if (personToken === null) return null;
    const rows = await tx
      .select({
        record: materialConsentRecords,
        organizationName: organizations.name,
        material: materialDeliveryColumns,
      })
      .from(materialConsentRecords)
      .innerJoin(
        profileImportSources,
        eq(profileImportSources.id, materialConsentRecords.materialId),
      )
      .leftJoin(organizations, eq(organizations.id, materialConsentRecords.granteeOrganizationId))
      .where(
        and(
          eq(materialConsentRecords.personToken, personToken),
          inArray(profileImportSources.kind, MATERIAL_DISCLOSURE_SOURCE_KINDS),
        ),
      );
    const state = resolveMaterialConsentState(
      rows.map(({ record }) => toMaterialConsentEvent(record)),
    );
    const names = new Map<string, string>();
    const undeliverable = new Set<string>();
    for (const { record, organizationName, material } of rows) {
      if (record.granteeOrganizationId !== null && organizationName !== null) {
        names.set(record.granteeOrganizationId, organizationName);
      }
      if (!isDeliverableMaterial(material)) undeliverable.add(record.materialId);
    }
    const overview = new Map<string, MaterialDisclosureSummary>();
    for (const [materialId, material] of state) {
      const shares = [...material.companies.entries()]
        .map(
          ([organizationId, shareState]): MaterialShareEntry => ({
            organizationId,
            organizationName: names.get(organizationId) ?? "",
            state: shareState,
          }),
        )
        .sort(
          (a, b) =>
            a.organizationName.localeCompare(b.organizationName) ||
            a.organizationId.localeCompare(b.organizationId),
        );
      overview.set(materialId, {
        policy: undeliverable.has(materialId) ? "private" : material.policy,
        shares,
      });
    }
    return overview;
  });
}

/**
 * The ONE auto-open recording seam (ADR-0159, R4) — every selection-milestone
 * writer calls this INSIDE its own transaction; future milestones join here,
 * never a second enforcement point.
 *
 * The seam's FIRST arm is the person's identity (revised ADR-0200):
 * `recordIdentityAutoOpen` evaluates the folded identity policy against the
 * reached milestone and appends the pair's ONE `granted`/`full` consent row
 * when it is satisfied and the pair's consent stream is still empty —
 * `trigger` names the reach for the record rail. It runs BEFORE the material
 * arm on purpose: a fresh identity grant lifts the pair to `full` in this
 * same transaction, so materials whose policy the same reach satisfies open
 * in the same instant (the identity policy is the materials' floor, never a
 * separate clock).
 *
 * The material arm (the ONLY automatic writer of the material
 * stream's `company_granted` rows): for each of the person's materials with
 * something to hand over (`isDeliverableMaterial`) whose
 * folded policy the fired reach satisfies, whose material×organization share
 * axis is still EMPTY (idempotence and ADR-0109's no-override-of-explicit-
 * acts in one condition — a standing withdrawal is never passed over), and
 * with the pair's CURRENT whole-profile level — resolved from the ADR-0067
 * consent fold in this same transaction — at `full` (an anonymous-stage pair
 * reaching a milestone opens NOTHING and notifies nobody), appends the `company_granted` row
 * (stamped `grant_trigger`) plus
 * its `opened` `disclosure_events` receipt; when one or more opened,
 * publishes ONE `material_disclosure_opened` to the candidate — per pair
 * event, never per material. The gate reads the fold alone, so what this arm
 * records IS the opening — a policy loosened after a reach opens nothing
 * until the next fire point (non-retroactivity; ADR-0163's request grammar
 * receives the already-reached pair). Explicit grants never route here
 * (`grantMaterialShare` writes its own `opened` row, without a notification
 * — the person's own act).
 *
 * The same seam carries the material-REQUEST evaluation (ADR-0163): after
 * the policy-driven opens, the job's declared submission materials at every
 * covered milestone stage are evaluated in this same transaction
 * (`evaluateDeclaredMaterialRequests` — within-delegation declarations are
 * windless, beyond-delegation ones open a request). The evaluation runs
 * even when the person holds no materials or opens nothing — an
 * unanswerable ask is exactly the one that needs a decision (the upload
 * path on the card is its answer surface).
 *
 * The last arm is the organization's own stage for the name and for contact
 * details (`fileCompanyStageRequests`): on either seat it files a request
 * for an item that is still closed after the arms above. It only asks.
 */
export async function recordMaterialAutoOpens(
  tx: Transaction,
  context: DisclosureContext,
  input: {
    personId: string;
    /**
     * The seat the reach belongs to: a job, or the agreed terms (ADR-0229),
     * which declare no materials. The opening's notification names it.
     */
    seat: RequisitionSeat;
    reachedMilestone: MaterialMilestone;
    trigger: IdentityGrantTrigger;
    /**
     * The jobs whose `agent:job_fit_rejudge` key the CALLER enqueues later in
     * this same transaction — the identity arm takes them together with the
     * pair's universe in the one shared order (`consent.ts`), so the caller's
     * own key never falls outside it.
     */
    rejudgeAlongsideJobIds?: readonly string[];
    /**
     * The caller files the name's own request right after this seam (the
     * reach of `offered`): the organization's stage then asks for the contact
     * channels only, and the name is asked once, with the offer's reason.
     */
    nameHasItsOwnRequest?: boolean;
  },
  channels: readonly NotificationChannel[] = defaultChannels(),
): Promise<{ opened: number }> {
  await recordIdentityAutoOpen(tx, {
    personId: input.personId,
    granteeOrganizationId: context.organizationId,
    reachedMilestone: input.reachedMilestone,
    trigger: input.trigger,
    ...(input.rejudgeAlongsideJobIds !== undefined && {
      rejudgeAlongsideJobIds: input.rejudgeAlongsideJobIds,
    }),
  });
  // The contact arm: email and phone are evaluated per subject
  // against the same reach — independent of the identity level and of the
  // material gate (a contact channel is not profile content). Grant-only,
  // idempotent, non-retroactive; see contact-share.ts.
  await recordContactAutoOpens(tx, {
    personId: input.personId,
    granteeOrganizationId: context.organizationId,
    reachedMilestone: input.reachedMilestone,
    trigger: input.trigger,
  });
  const opened = await recordAutoOpensCore(tx, context, input, channels);
  // The declared-materials arm reads the job's posting: an agreement seat
  // has none, so the reach evaluates no declaration (ADR-0229).
  if (input.seat.kind === "job") {
    await evaluateDeclaredMaterialRequests(
      tx,
      context,
      { personId: input.personId, jobId: input.seat.jobId, reached: input.reachedMilestone },
      channels,
    );
  }
  // The organization's own stage for the name and for contact details: after
  // every opening above, so an item this reach already opened is not asked.
  await fileCompanyStageRequests(
    tx,
    context,
    {
      personId: input.personId,
      seat: input.seat,
      reached: input.reachedMilestone,
      nameHasItsOwnRequest: input.nameHasItsOwnRequest,
    },
    channels,
  );
  return opened;
}

/**
 * The ADR-0159 auto-open half of the seam — see
 * {@link recordMaterialAutoOpens}. The fire point is the ONLY automatic
 * writer of `company_granted` rows: a material opens here exactly
 * when the fold's policy names a stage the fired reach satisfies, the
 * material×organization share axis holds NO event yet — one condition
 * carrying both idempotence (a re-fired reach finds the granted row) and the
 * ADR-0109 posture (a standing withdrawal, or any explicit act, is never
 * passed over) — and the pair's whole-profile level is `full`. Each opening appends the `company_granted` row (stamped with the
 * firing reach) AND its `opened` receipt in this same transaction, so the
 * gate's fold and the accountability trail advance in one instant. The fire
 * point also completes DEFERRED receipts: an explicit grant made below
 * `full` opens only when the level reaches `full`, and this seam is where
 * that opening is observed and receipted.
 */
async function recordAutoOpensCore(
  tx: Transaction,
  context: DisclosureContext,
  input: {
    personId: string;
    seat: RequisitionSeat;
    reachedMilestone: MaterialMilestone;
    trigger: IdentityGrantTrigger;
  },
  channels: readonly NotificationChannel[],
): Promise<{ opened: number }> {
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  if (person === undefined) return { opened: 0 };
  // Deliverable rows only, for BOTH lists built below: a row with nothing to
  // hand over neither opens by policy nor has a deferred receipt completed —
  // dropping it from one list alone would still write a receipt and notify.
  const materials = await listDeliverableMaterials(tx, input.personId);
  if (materials.length === 0) return { opened: 0 };

  const level = await pairWholeProfileLevel(tx, context.organizationId, person.subjectToken);
  if (level !== "full") return { opened: 0 };
  // The empty-axis read below decides the grant writes: take the pair's
  // lock first so a concurrent fire — or a person's explicit verb — cannot
  // slip between the read and the inserts.
  await lockMaterialConsentPair(tx, person.subjectToken, context.organizationId);
  const events = await tx
    .select()
    .from(materialConsentRecords)
    .where(eq(materialConsentRecords.personToken, person.subjectToken));
  const consent = resolveMaterialConsentState(events.map(toMaterialConsentEvent));

  // The material×organization axis's LATEST event under the fold's own total
  // order: absent (empty axis) and a clock-written withdrawal (`end_trigger`
  // set) both arm the fire point (a post-grace re-match starts a
  // new epoch); the person's own explicit act still blocks forever
  // (ADR-0109).
  const latestAxisEvents = new Map<string, (typeof events)[number]>();
  for (const event of events) {
    if (event.kind === "policy_set" || event.granteeOrganizationId !== context.organizationId) {
      continue;
    }
    const current = latestAxisEvents.get(event.materialId);
    if (!current || isLaterEvent(event, current)) latestAxisEvents.set(event.materialId, event);
  }

  const toGrant: string[] = [];
  const standingGrants: string[] = [];
  for (const { id: materialId } of materials) {
    const state = consent.get(materialId) ?? defaultMaterialConsentMaterialState();
    const companyState = state.companies.get(context.organizationId);
    if (companyState === "granted") {
      standingGrants.push(materialId);
      continue;
    }
    const latestAxis = latestAxisEvents.get(materialId);
    if (
      latestAxis !== undefined &&
      !(latestAxis.kind === "company_withdrawn" && latestAxis.endTrigger !== null)
    ) {
      continue;
    }
    const required = policyMilestone(state.policy);
    if (required !== null && milestoneReachAtLeast(input.reachedMilestone, required)) {
      toGrant.push(materialId);
    }
  }
  // A grant below full disclosure has no receipt yet. Record the receipt when the
  // organization first gains access.
  const withReceipt = new Set<string>();
  if (standingGrants.length > 0) {
    const recorded = await tx
      .select({ materialId: disclosureEvents.materialId })
      .from(disclosureEvents)
      .where(
        and(
          eq(disclosureEvents.personToken, person.subjectToken),
          eq(disclosureEvents.granteeOrganizationId, context.organizationId),
          eq(disclosureEvents.materialAction, "opened"),
          inArray(disclosureEvents.materialId, standingGrants),
        ),
      );
    for (const row of recorded) {
      if (row.materialId !== null) withReceipt.add(row.materialId);
    }
  }
  const toReceipt = [
    ...toGrant,
    ...standingGrants.filter((materialId) => !withReceipt.has(materialId)),
  ];
  if (toReceipt.length === 0) return { opened: 0 };

  const occurredAt = new Date();
  if (toGrant.length > 0) {
    await tx.insert(materialConsentRecords).values(
      toGrant.map((materialId) => ({
        provenance: "provided" as const,
        occurredAt,
        personToken: person.subjectToken,
        materialId,
        kind: "company_granted" as const,
        granteeOrganizationId: context.organizationId,
        grantTrigger: input.trigger,
      })),
    );
  }
  await tx.insert(disclosureEvents).values(
    toReceipt.map((materialId) => ({
      provenance: "observed" as const,
      occurredAt,
      personToken: person.subjectToken,
      granteeOrganizationId: context.organizationId,
      materialId,
      materialAction: "opened" as const,
    })),
  );
  await publishNotification(
    tx,
    {
      schemaVersion: NOTIFICATION_EVENT_VERSION,
      kind: "material_disclosure_opened",
      organizationId: context.organizationId,
      recipientToken: person.subjectToken,
      addressedTo: "candidate",
      // The seat of the milestone that opened them: the row names the
      // organization, and a staff read of the log judges it by this.
      subject: {
        kind: "organization",
        ref: context.organizationId,
        seat: seatNotificationSubject(input.seat),
      },
      occurredAt,
    },
    channels,
  );
  return { opened: toReceipt.length };
}

/** One organization a material's gate currently opens to. */
export interface MaterialOpenOrganization {
  organizationId: string;
  organizationName: string;
}

/** One row of the /privacy read-only material summary. */
export interface MaterialPrivacySummaryEntry {
  materialId: string;
  label: string;
  policy: MaterialDisclosurePolicy;
  /** Organizations whose access the gate currently opens (recorded grants under `full`). */
  openOrganizationCount: number;
  /** The same open set, name-resolved and name-sorted (id tiebreak). */
  openOrganizations: MaterialOpenOrganization[];
}

/**
 * The /privacy material disclosure summary: per existing material that
 * has something to hand over (`isDeliverableMaterial`), the
 * current policy and how many organizations the gate opens RIGHT NOW —
 * evaluated with the same pure gate the employer read composes, INCLUDING
 * the pair's whole-profile level. The gate reads recorded
 * openings only, so the candidate organizations are exactly the
 * material's folded share axes — no milestone resolution, no receipt scan.
 * Read-only — the controls live on the shelf.
 * Oracle-free: nonexistent / garbage `personId` → `null`.
 */
export async function getMaterialPrivacySummaryForPerson(
  db: AnyDb,
  personId: string,
): Promise<MaterialPrivacySummaryEntry[] | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return null;
    const materials = await listDeliverableMaterials(tx, personId);
    if (materials.length === 0) return [];
    const events = await tx
      .select()
      .from(materialConsentRecords)
      .where(eq(materialConsentRecords.personToken, person.subjectToken));
    const consent = resolveMaterialConsentState(events.map(toMaterialConsentEvent));
    // The pair's whole-profile levels (the R3 floor) — one fold, reused per org.
    const wholeProfileRows = await tx
      .select()
      .from(consentRecords)
      .where(eq(consentRecords.personToken, person.subjectToken));
    const wholeProfile = resolveConsentState(wholeProfileRows.map(toConsentEvent));
    const openIdsByMaterial = new Map<string, string[]>(
      materials.map((material) => {
        const state = consent.get(material.id) ?? defaultMaterialConsentMaterialState();
        // Candidate orgs = exactly the folded share axes: the gate opens only
        // on a recorded `granted`, so no other organization can be open.
        const openIds = [...state.companies.keys()].filter(
          (organizationId) =>
            canDiscloseMaterial({
              level: wholeProfile.get(organizationId)?.level ?? "none",
              companyState: state.companies.get(organizationId),
            }).open,
        );
        return [material.id, openIds];
      }),
    );
    // Resolve every open org's name in one read, then sort each material's
    // open set by name (id tiebreak) — the shape per-organization views group.
    const allOpenIds = [...new Set([...openIdsByMaterial.values()].flat())];
    const names = new Map<string, string>();
    if (allOpenIds.length > 0) {
      const nameRows = await tx
        .select({ id: organizations.id, name: organizations.name })
        .from(organizations)
        .where(inArray(organizations.id, allOpenIds));
      for (const row of nameRows) names.set(row.id, row.name);
    }
    return materials.map((material): MaterialPrivacySummaryEntry => {
      const state = consent.get(material.id) ?? defaultMaterialConsentMaterialState();
      const openOrganizations = (openIdsByMaterial.get(material.id) ?? [])
        .map(
          (organizationId): MaterialOpenOrganization => ({
            organizationId,
            organizationName: names.get(organizationId) ?? "",
          }),
        )
        .sort(
          (a, b) =>
            a.organizationName.localeCompare(b.organizationName) ||
            a.organizationId.localeCompare(b.organizationId),
        );
      return {
        materialId: material.id,
        label: material.label,
        policy: state.policy,
        openOrganizationCount: openOrganizations.length,
        openOrganizations,
      };
    });
  });
}

/** One material consent act as the /privacy history renders it. */
export interface MaterialConsentHistoryEntry {
  id: string;
  kind: MaterialConsentEventKind;
  materialId: string;
  /** The grantee — `company_*` rows only (a `policy_set` row names no company). */
  granteeOrganizationId: string | null;
  /** The set policy — `policy_set` rows only. */
  policy: MaterialDisclosurePolicy | null;
  /** The grantee's name — `company_*` rows only. */
  organizationName: string | null;
  /** The material's current label; null = the material was deleted (fallback copy). */
  materialLabel: string | null;
  /** Why a fire-point or answer-arm grant fired; null on the person's own shelf acts and migration rows. */
  grantTrigger: MaterialGrantTrigger | null;
  /** Why a clock-written withdrawal fired; null on the person's own acts. */
  endTrigger: SharingEndTrigger | null;
  occurredAt: Date;
}

/**
 * The person's material consent acts (policy moves, explicit shares and
 * withdrawals), newest first, with grantee and material names resolved —
 * label null when the material is gone (the events survive it, ADR-0159).
 */
export async function listMaterialConsentHistoryForPerson(
  db: AnyDb,
  personId: string,
): Promise<MaterialConsentHistoryEntry[] | null> {
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, personId);
    if (personToken === null) return null;
    const rows = await tx
      .select({
        record: materialConsentRecords,
        organizationName: organizations.name,
        materialLabel: profileImportSources.label,
      })
      .from(materialConsentRecords)
      .leftJoin(organizations, eq(organizations.id, materialConsentRecords.granteeOrganizationId))
      .leftJoin(
        profileImportSources,
        eq(profileImportSources.id, materialConsentRecords.materialId),
      )
      .where(eq(materialConsentRecords.personToken, personToken))
      .orderBy(
        desc(materialConsentRecords.occurredAt),
        desc(materialConsentRecords.createdAt),
        desc(materialConsentRecords.id),
      );
    return rows.map(({ record, organizationName, materialLabel }) => ({
      id: record.id,
      kind: record.kind,
      materialId: record.materialId,
      granteeOrganizationId: record.granteeOrganizationId,
      policy: record.policy,
      organizationName,
      materialLabel,
      grantTrigger: record.grantTrigger,
      endTrigger: record.endTrigger,
      occurredAt: record.occurredAt,
    }));
  });
}

/** One recorded material access/open as the /privacy history renders it. */
export interface MaterialDisclosureHistoryEntry {
  id: string;
  action: NonNullable<(typeof disclosureEvents.$inferSelect)["materialAction"]>;
  materialId: string;
  granteeOrganizationId: string;
  organizationName: string;
  /** The material's current label; null = the material was deleted (fallback copy). */
  materialLabel: string | null;
  occurredAt: Date;
}

/**
 * The person's material `disclosure_events` rows — opened, viewed,
 * downloaded — newest first with names resolved. Every recorded material
 * action is told in the history: an `opened` row that a
 * share wrote at its own instant is told by that share's sentence, which
 * the /privacy page shows in its place. The grantee join is
 * inner (the FK is NO ACTION); the material join is left (records outlive
 * deletion).
 */
export async function listMaterialDisclosureHistoryForPerson(
  db: AnyDb,
  personId: string,
): Promise<MaterialDisclosureHistoryEntry[] | null> {
  return await withTransaction(db, async (tx) => {
    const personToken = await personTokenInTx(tx, personId);
    if (personToken === null) return null;
    const rows = await tx
      .select({
        record: disclosureEvents,
        organizationName: organizations.name,
        materialLabel: profileImportSources.label,
      })
      .from(disclosureEvents)
      .innerJoin(organizations, eq(organizations.id, disclosureEvents.granteeOrganizationId))
      .leftJoin(profileImportSources, eq(profileImportSources.id, disclosureEvents.materialId))
      .where(
        and(
          eq(disclosureEvents.personToken, personToken),
          isNotNull(disclosureEvents.materialAction),
        ),
      )
      .orderBy(
        desc(disclosureEvents.occurredAt),
        desc(disclosureEvents.createdAt),
        desc(disclosureEvents.id),
      );
    return rows.flatMap(({ record, organizationName, materialLabel }) =>
      // The CHECK pairs the two columns (a material action always names its
      // material); the second test only narrows the type.
      record.materialAction === null || record.materialId === null
        ? []
        : [
            {
              id: record.id,
              action: record.materialAction,
              materialId: record.materialId,
              granteeOrganizationId: record.granteeOrganizationId,
              organizationName,
              materialLabel,
              occurredAt: record.occurredAt,
            },
          ],
    );
  });
}

/** One material the gate opened toward the viewer, with the serving metadata. */
export interface DisclosedMaterial {
  id: string;
  kind: MaterialDisclosureSourceKind;
  label: string;
  /** Stored-object key for files, or empty for pasted text — a reference, never bytes. */
  ref: string;
  /**
   * The pasted body itself, from Postgres; null on every referenced kind. It
   * reaches a viewer only through the recorded serve — a projection that puts
   * it on a LIST answer hands out content with no access row behind it.
   */
  content: string | null;
  createdAt: Date;
}

/**
 * The employer-side material read (ADR-0159): ONLY the materials the pure
 * gate opens toward `context.organizationId` — the gate composes INSIDE this
 * choke (the fold's recorded grants under the pair's CURRENT whole-profile
 * level from the ADR-0067 consent fold; the `level` parameter is the calling
 * surface's own posture and an additional ceiling), so no caller can list
 * past either. Below `full` the answer is always empty; a person
 * with no open materials and a person with none at all are indistinguishable
 * (the room hides the section — no existence oracle). Registration order,
 * the shelf's own ordering.
 */
export async function listDisclosedMaterialsForOrganization(
  db: AnyDb,
  context: DisclosureContext,
  input: { personId: string; level: VisibilityLevel },
): Promise<DisclosedMaterial[]> {
  if (input.level !== "full" || !UUID_PATTERN.test(input.personId)) return [];
  return await withTransaction(db, async (tx) => {
    const openIds = await discloseableMaterialIds(tx, context, input.personId);
    if (openIds === null || openIds.size === 0) return [];
    const rows = await tx
      .select({
        id: profileImportSources.id,
        kind: profileImportSources.kind,
        label: profileImportSources.label,
        ref: profileImportSources.ref,
        content: profileImportSources.content,
        createdAt: profileImportSources.createdAt,
      })
      .from(profileImportSources)
      .where(
        and(
          eq(profileImportSources.personId, input.personId),
          inArray(profileImportSources.kind, MATERIAL_DISCLOSURE_SOURCE_KINDS),
        ),
      )
      .orderBy(profileImportSources.createdAt, profileImportSources.id);
    return rows.filter(
      (row): row is typeof row & { kind: MaterialDisclosureSourceKind } =>
        openIds.has(row.id) && isMaterialDisclosureSourceKind(row.kind),
    );
  });
}

/**
 * Record one employer access to a disclosed material: re-judges the gate and
 * appends the `viewed`/`downloaded` `disclosure_events` row (the grantee
 * organization, never the viewing employee) in one transaction — the recorded
 * route calls this BEFORE redirecting, so no access exists without its row.
 * Returns false — recording nothing — when the gate is closed, the material
 * is gone, or any id fails to resolve (the route's one indistinguishable
 * 404).
 */
export async function recordMaterialAccess(
  db: AnyDb,
  context: DisclosureContext,
  input: {
    personId: string;
    materialId: string;
    level: VisibilityLevel;
    action: "viewed" | "downloaded";
  },
): Promise<boolean> {
  if (
    input.level !== "full" ||
    !UUID_PATTERN.test(input.personId) ||
    !UUID_PATTERN.test(input.materialId)
  ) {
    return false;
  }
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1);
    if (person === undefined) return false;
    const openIds = await discloseableMaterialIds(tx, context, input.personId);
    if (openIds === null || !openIds.has(input.materialId)) return false;
    await tx.insert(disclosureEvents).values({
      provenance: "observed",
      occurredAt: new Date(),
      personToken: person.subjectToken,
      granteeOrganizationId: context.organizationId,
      materialId: input.materialId,
      materialAction: input.action,
    });
    return true;
  });
}

/**
 * The ids of the person's materials the gate currently opens toward the
 * context organization at the room's `full` surface level — the shared core
 * of the list read, the access recorder, and the pipeline pair summary
 * (`summarizePairMaterialStatusForJob`, whose `disclosed` bit must never
 * drift from what the room's list serves), and of the request seam's
 * "already open" reads. Only rows with something to hand over
 * (`isDeliverableMaterial`) can be in it. `null` = no such person.
 */
export async function discloseableMaterialIds(
  tx: Transaction,
  context: DisclosureContext,
  personId: string,
): Promise<Set<string> | null> {
  const [person] = await tx
    .select({ subjectToken: persons.subjectToken })
    .from(persons)
    .where(eq(persons.id, personId))
    .limit(1);
  if (person === undefined) return null;
  // A granted row with nothing to hand over is not open: listing it would
  // show the employer a name with nothing behind it, and counting it would
  // answer a later request as "already shared".
  const materials = await listDeliverableMaterials(tx, personId);
  if (materials.length === 0) return new Set();
  const events = await tx
    .select()
    .from(materialConsentRecords)
    .where(eq(materialConsentRecords.personToken, person.subjectToken));
  const consent = resolveMaterialConsentState(events.map(toMaterialConsentEvent));
  // The R3 floor: the pair's CURRENT whole-profile level (the ADR-0067
  // consent fold) composes here too — a below-full pair lists and serves
  // NOTHING, whatever the surface passed.
  const level = await pairWholeProfileLevel(tx, context.organizationId, person.subjectToken);
  return new Set(
    materials
      .map((material) => material.id)
      .filter((materialId) => {
        const state = consent.get(materialId) ?? defaultMaterialConsentMaterialState();
        return canDiscloseMaterial({
          level,
          companyState: state.companies.get(context.organizationId),
        }).open;
      }),
  );
}

/**
 * The pair's reached selection milestone (ADR-0159) — a MONOTONE CLOSURE:
 * every leg is an existence/history read, so selection regressions
 * (withdrawn/declined candidacies, cancelled slots) never lower the answer.
 * Returns the furthest reach; `milestoneReachAtLeast` orders it against a
 * policy's requirement, so a forward jump (scout straight to offer) opens
 * every lower policy monotonically.
 *
 * - `match`: a mutual `match_outcomes` row, or ANY candidacy of the pair
 *   (all states — an application is the candidate-initiated disclosure
 *   intent, and terminal states keep history open).
 * - `scheduling`: any `interview_slots` row of the pair's candidacies —
 *   every slot is born `proposed` and cancelled rows survive, so row
 *   existence IS "a slot was ever proposed".
 * - `interview_passed`: a `passed` employer verdict on such a slot, or a
 *   transition-history row into offered/accepted/converted
 *   (`candidacies.state` is live and forward jumps skip capture, so the
 *   append-only `candidacy_transitions` is the evidence).
 *
 * The closure is monotone WITHIN an epoch: every leg windows to
 * history AFTER the pair's last sharing-clock closure
 * ({@link pairSharingClockClosedAt}), so a post-grace re-match starts from
 * `match` again instead of inheriting the ended relationship's reach.
 * Selection regressions inside an epoch still never lower the answer.
 *
 * Nonexistent persons resolve `"none"` (no existence oracle).
 */
export async function resolveMaterialMilestone(
  db: AnyDb | Transaction,
  context: DisclosureContext,
  personId: string,
): Promise<MaterialMilestoneReach> {
  if (!UUID_PATTERN.test(personId)) return "none";
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return "none";

    // The epoch boundary: legs below count only history after the
    // pair's last clock closure; `null` = no closure, full history counts.
    const epochBoundary = await pairSharingClockClosedAt(tx, {
      personId,
      personToken: person.subjectToken,
      granteeOrganizationId: context.organizationId,
    });

    // Each leg builds a FRESH subquery (drizzle builders mutate on .where).
    const pairCandidacy = () =>
      and(
        eq(candidacies.organizationId, context.organizationId),
        eq(candidacies.personId, personId),
        ...(epochBoundary === null ? [] : [gt(candidacies.appliedAt, epochBoundary)]),
      );
    const slotWindow = () =>
      epochBoundary === null ? [] : [gt(interviewSlots.createdAt, epochBoundary)];
    const slotViaCandidacy = (verdictPassed: boolean) =>
      tx
        .select({ one: interviewSlots.id })
        .from(interviewSlots)
        .innerJoin(candidacies, eq(candidacies.id, interviewSlots.candidacyId))
        .where(
          verdictPassed
            ? and(pairCandidacy(), eq(interviewSlots.employerVerdict, "passed"), ...slotWindow())
            : and(pairCandidacy(), ...slotWindow()),
        );

    const hasNoClockClosure = epochBoundary === null;
    const [reach] = await tx
      .select({
        offeredReach: exists(
          tx
            .select({ one: candidacyTransitions.id })
            .from(candidacyTransitions)
            .where(
              and(
                eq(candidacyTransitions.organizationId, context.organizationId),
                eq(candidacyTransitions.subjectToken, person.subjectToken),
                inArray(candidacyTransitions.toState, ["offered", "accepted", "converted"]),
                ...(hasNoClockClosure ? [] : [gt(candidacyTransitions.occurredAt, epochBoundary)]),
              ),
            ),
        ),
        passedVerdictViaCandidacy: exists(slotViaCandidacy(true)),
        schedulingViaCandidacy: exists(slotViaCandidacy(false)),
        mutual: exists(
          tx
            .select({ one: matchOutcomes.id })
            .from(matchOutcomes)
            .where(
              and(
                eq(matchOutcomes.organizationId, context.organizationId),
                eq(matchOutcomes.personToken, person.subjectToken),
                eq(matchOutcomes.kind, "mutual_interest"),
                ...(hasNoClockClosure ? [] : [gt(matchOutcomes.occurredAt, epochBoundary)]),
              ),
            ),
        ),
        anyCandidacy: exists(
          tx.select({ one: candidacies.id }).from(candidacies).where(pairCandidacy()),
        ),
      })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (reach === undefined) return "none";
    const hasReachedInterviewPassed = reach.offeredReach || reach.passedVerdictViaCandidacy;
    if (hasReachedInterviewPassed) return "interview_passed";
    if (reach.schedulingViaCandidacy) return "scheduling";
    if (reach.mutual || reach.anyCandidacy) return "match";
    return "none";
  });
}

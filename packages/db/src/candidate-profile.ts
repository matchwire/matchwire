import { beginProfileCommit, type ProfileOrigin } from "./candidate-profile-commit";
import {
  dismissFrameConsultation,
  FRAME_PREFERENCE,
  requireFrameAnswerInTx,
} from "./frame-consultation";
import { UUID_PATTERN } from "./ids";
import { isUniqueViolation } from "./pg-errors";
import {
  type AnonymousCandidateProfile,
  anonymousHandleOf,
  CANDIDATE_PROFILE_VERSION,
  type CandidateProfile,
  type CandidateProfileSections,
  type CandidateSalaryFacetRow,
  type CandidateSkillFacetEntry,
  candidateSalaryFacetRowSchema,
  applyDerivedOpenToWork,
  avatarRefSchema,
  BASICS_NAME_REQUIRED_MESSAGE,
  candidateProfileSchema,
  candidateProfileSectionsSchema,
  candidateProfileWriteSchema,
  type DesiredOfficeFrequency,
  type DisclosureContext,
  type JobFrameAxis,
  type OccupationRefInput,
  type IntentFieldKey,
  type IntentStripped,
  projectCandidateProfile,
  stripIntentFields,
  type EmploymentType,
  employmentTypeSchema,
  mergeProfileSections,
  type MobilityLevel,
  normalizeEducation,
  normalizeLanguages,
  normalizeLocationContainment,
  normalizeMobility,
  normalizePeriods,
  normalizeSkillTerm,
  OFFICE_FREQUENCY_LEVELS,
  officeFrequencyIndex,
  PERSON_CYCLE_TASK,
  personCycleJobKey,
  personDisplayNameSchema,
  pruneSalaryRowsAfterLocationChange,
  REINDEX_PERSON_TASK,
  RENDER_AVATAR_DISPLAY_MAX_ATTEMPTS,
  RENDER_AVATAR_DISPLAY_TASK,
  type InterviewLeadTime,
  interviewLeadTimeSchema,
  type SupportedLocale,
  supportedLocaleSchema,
  timeZoneSchema,
  withOccupationNumbersOnly,
} from "@matchwire/schema";
import { and, desc, eq, getTableName, inArray, max, type SQL, sql } from "drizzle-orm";
import { z } from "zod";
import { recordWrittenFacts } from "./candidate-suggestions";
import { resolveCandidateIdentityForOrganization } from "./candidate-visibility";
import { lapseMatchDeclinesForProfileChange } from "./match-declines";
import { personMatchProjection } from "./match-relevant-projection";
import { requireOccupationRows, resolveOrCreateOccupationRefs } from "./occupations";
import { enqueueProfileSaveReactions } from "./profile-save-reactions";
import { enqueueJobInTx } from "./queue";
import { orgMemberships, persons, profileVersions } from "./schema";
import { recountPersonTerms, statedTermColumns } from "./term-aggregates";
import { type AnyDb, type Transaction, withTransaction, writeTime } from "./transaction";

const CANDIDATE_PROFILES_PAGE_MAX_LIMIT = 100;
const PG_INVALID_DATETIME_FORMAT = "22007";
const PG_DATETIME_FIELD_OVERFLOW = "22008";

/**
 * Candidate-profile choke points: the read and write path of canonical
 * profiles. The web editor and profile MCP tools both call these. Outside
 * tests and migrations, no other module inserts a `profile_versions` row, and
 * only the occupation merge's repoint (`repointOccupationReferences`) also
 * writes `persons.resume`.
 *
 * Conventions enforced here:
 * - Every document is parsed with `candidateProfileWriteSchema` BEFORE it is
 *   written (ADR-0065; reject = no write). A section save reports the failure
 *   as {@link ProfileSectionsInvalidError}, every other write as the ZodError.
 * - Every read and write of a profile runs inside one `withTransaction`
 *   transaction. A read treats an unknown person as absent, and a write to one
 *   throws a `RangeError`.
 * - Saves serialize per person via `SELECT … FOR UPDATE` on the person row
 *   and append `profile_versions` rows —
 *   append-only history, `UNIQUE(person_id, version)` as the backstop.
 * - Reindex pairing rides the choke point's own transaction (ADR-0082):
 *   every save/create enqueues `rag:reindex_person` via raw SQL
 *   `graphile_worker.add_job` inside
 *   the same `withTransaction` transaction, so the write and its job commit or
 *   roll back atomically — a lost enqueue after a committed write is
 *   structurally impossible, and an enqueue failure fails the whole write.
 */

/** Optimistic-concurrency reject: the profile changed since the caller loaded it. */
export class ProfileVersionConflictError extends Error {
  override name = "ProfileVersionConflictError";
  readonly expectedVersion: number;
  readonly latestVersion: number;

  constructor(expectedVersion: number, latestVersion: number) {
    super(
      `profile changed elsewhere — expected version ${expectedVersion}, latest is ${latestVersion}; reload and retry`,
    );
    this.expectedVersion = expectedVersion;
    this.latestVersion = latestVersion;
  }
}

/**
 * Section-merge reject: the merged document failed
 * `candidateProfileSchema` — a caller bug (e.g. duplicate desiredOccupations
 * after a wholesale array replace), refused with the caller's own issues and
 * ZERO writes. Distinct from a raw ZodError so transport tiers translate it
 * to a typed refusal instead of a 500.
 */
export class ProfileSectionsInvalidError extends Error {
  override name = "ProfileSectionsInvalidError";
  /**
   * One entry per Zod issue, path pre-joined for display. `code` carries the
   * Zod issue code so copy layers can tell a write-boundary length ceiling
   * (`custom` + a ruled path) from a shape violation on the same path.
   */
  readonly issues: readonly { path: string; message: string; code: string }[];
  /** The issues joined for human-facing refusal text ("path: message; …"). */
  readonly issuesText: string;

  constructor(error: z.ZodError) {
    const issues = error.issues.map((issue) => ({
      path: issue.path.join("."),
      message: issue.message,
      code: issue.code,
    }));
    const issuesText = issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ");
    super(`the merged profile is invalid — ${issuesText}`);
    this.issues = issues;
    this.issuesText = issuesText;
  }
}

/** `persons.email` identity collision surfaced as a typed error, never a raw PG error. */
export class DuplicatePersonEmailError extends Error {
  override name = "DuplicatePersonEmailError";
  constructor() {
    super("another person already uses that identity email");
  }
}

/** What {@link getCandidateProfile} returns for an existing, visible person. */
export interface CandidateProfileRecord {
  personId: string;
  resume: CandidateProfile;
  /** Latest `profile_versions.version` (0 when no version row exists yet). */
  version: number;
  updatedAt: Date;
}

export interface SaveCandidateProfileInput {
  personId: string;
  resume: CandidateProfile;
  /** The version the caller loaded — the optimistic-concurrency token. */
  expectedVersion: number;
}

export interface CreateCandidateProfileInput {
  resume: CandidateProfile;
  /** Realm-verified identity email, stored outside the profile document. */
  identityEmail?: string | null;
  /**
   * The recipient locale this person starts with — notification mail reads
   * `persons.locale` at send time and there is no request to fall back on
   * (ADR-0164). Omitted keeps the column default, so a creation path with no
   * request (org-side seeding, CLI) stays at the product default rather than
   * guessing.
   */
  locale?: SupportedLocale;
}

/**
 * What a section save hands the choke — the sections themselves, or an edit
 * of the stored document; {@link saveCandidateProfileSections} says when each
 * is right.
 */
export type SaveCandidateProfileSectionsInput = {
  personId: string;
} & (
  | {
      /** The sections to change; omitted keys keep their stored value. */
      sections: CandidateProfileSections;
      frameAnswer?: {
        axis: JobFrameAxis;
        /** Resolve new names inside the save so a failed answer creates no occupation. */
        desiredOccupations?: readonly OccupationRefInput[];
      };
      /** The version the caller loaded — the optimistic-concurrency token. */
      expectedVersion: number;
      edit?: never;
    }
  | {
      frameAnswer?: never;
      /**
       * From the document read under the person's row lock to the sections
       * to change, or `null` to write nothing. Synchronous, and reads no
       * database: the lock is held while it runs.
       */
      edit: (current: CandidateProfile) => CandidateProfileSections | null;
      /** Optional here: when given, checked under the lock before `edit` runs. */
      expectedVersion?: number;
      sections?: never;
    }
);

export interface SaveCandidateProfileSectionsResult {
  personId: string;
  /** The newly appended `profile_versions.version` — the current one when an `edit` wrote nothing. */
  version: number;
  /** The stored document BEFORE the merge (the caller's diff base, e.g. verbatim-chip diffing). */
  previous: CandidateProfile;
  /** The saved document AFTER merge + normalization (what `persons.resume` now holds; `previous` itself when an `edit` wrote nothing). */
  resume: CandidateProfile;
}

const identityEmailSchema = z.string().trim().toLowerCase().pipe(z.email());

/**
 * Read one person's canonical profile RAW — the person's own document as
 * stored. Returns `null` when the person does not exist. The stored document
 * is re-`parse`d on the way out, so callers always hold a valid
 * {@link CandidateProfile}.
 *
 * This raw read is the person's OWN surface (self reads, seeds, internal
 * derivations). An employer-facing surface must not take it (ADR-0200):
 * organization viewers read through
 * {@link getCandidateProfileForOrganization}, which resolves the consent
 * fold and returns `basics` only under an active `full` grant.
 */
export async function getCandidateProfile(
  db: AnyDb,
  personId: string,
): Promise<CandidateProfileRecord | null> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({
        id: persons.id,
        resume: persons.resume,
        version: personRowLatestVersion(),
        updatedAt: persons.updatedAt,
      })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return null;
    return {
      personId: person.id,
      resume: candidateProfileSchema.parse(person.resume),
      version: person.version,
      updatedAt: person.updatedAt,
    };
  });
}

/**
 * One person's profile as ONE organization is allowed to see it — the
 * employer-facing read choke (ADR-0200). The arms are a discriminated union
 * in ADR-0158's pattern: only the `full` arm has a `basics` seat (name,
 * contacts, avatar ref ride the document), and the `anonymous` arm carries a
 * stable pseudonymous {@link anonymousHandleOf handle} plus the
 * `basics`-omitted document. BOTH arms are intent-stripped (ADR-0117 —
 * intent reaches a non-self viewer only through the viewer-scoped intent
 * gate, fed by the separate `intentFields` seat).
 */
export type OrganizationCandidateProfileRecord = {
  personId: string;
  /**
   * The four ADR-0084 intent fields as the SEPARATE gate input on BOTH
   * arms: they never ride the document served to an organization viewer
   * (ADR-0117), and the surface feeds them to the viewer-scoped
   * `disclosedIntent` gate — intent stays readable at anonymous too
   * (ADR-0143: an employer judges the anonymous card).
   */
  intentFields: Pick<CandidateProfile, IntentFieldKey>;
  version: number;
  updatedAt: Date;
} & (
  | {
      level: "full";
      resume: IntentStripped<CandidateProfile>;
    }
  | {
      level: "anonymous";
      /** Stable pseudonymous call-name ({@link anonymousHandleOf}). */
      handle: string;
      resume: IntentStripped<AnonymousCandidateProfile>;
    }
);

/**
 * Read one person's profile through an organization's eyes: resolve the
 * consent fold for `context.organizationId` and project the document to the
 * fold's answer (ADR-0200). Full only under an active `full` grant — an
 * application or the person's explicit on-screen consent wrote it, and a
 * later withdrawal wins the fold — otherwise the anonymous arm, whose type
 * has no `basics` seat. Returns `null` when the person does not exist.
 * Reads write nothing (the grant row is the record; a render is a
 * projection, not a crossing).
 */
export async function getCandidateProfileForOrganization(
  db: AnyDb,
  context: DisclosureContext,
  personId: string,
): Promise<OrganizationCandidateProfileRecord | null> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({
        id: persons.id,
        subjectToken: persons.subjectToken,
        resume: persons.resume,
        version: personRowLatestVersion(),
        updatedAt: persons.updatedAt,
      })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined) return null;
    const resume = candidateProfileSchema.parse(person.resume);
    const version = person.version;
    const identity = await resolveCandidateIdentityForOrganization(
      tx,
      context,
      person.subjectToken,
    );
    const intentFields: Pick<CandidateProfile, IntentFieldKey> = {
      ...(resume.mobility !== undefined && { mobility: resume.mobility }),
      ...(resume.sideJobDesire !== undefined && { sideJobDesire: resume.sideJobDesire }),
      ...(resume.availability !== undefined && { availability: resume.availability }),
      ...(resume.openToWork !== undefined && { openToWork: resume.openToWork }),
    };
    if (identity.level === "full") {
      return {
        level: "full",
        personId: person.id,
        resume: stripIntentFields(resume),
        intentFields,
        version,
        updatedAt: person.updatedAt,
      };
    }
    return {
      level: "anonymous",
      personId: person.id,
      handle: anonymousHandleOf(person.id),
      resume: stripIntentFields(projectCandidateProfile(resume, "anonymous")),
      intentFields,
      version,
      updatedAt: person.updatedAt,
    };
  });
}

/**
 * Lookup of a person's opaque `subject_token`: the
 * bridge from the MCP surface identity (`persons.id`) to the token
 * vocabulary (`persons.subject_token`). Returns `null` for a
 * nonexistent id (fail closed).
 */
export async function getPersonToken(db: AnyDb, personId: string): Promise<string | null> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ subjectToken: persons.subjectToken })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    return person?.subjectToken ?? null;
  });
}

/**
 * `subject_token` existence lookup: a garbage `personToken` refuses `not_found`
 * before any write. `false` for a nonexistent token, matching
 * {@link getPersonToken}.
 */
export async function hasPersonToken(db: AnyDb, subjectToken: string): Promise<boolean> {
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id })
      .from(persons)
      .where(eq(persons.subjectToken, subjectToken))
      .limit(1);
    return person !== undefined;
  });
}

/**
 * Read one person's IANA time-zone setting. `null` when unset (the
 * display layer infers from the device) AND when the person does not
 * exist — indistinguishable, fail closed.
 */
export async function getPersonTimeZone(db: AnyDb, personId: string): Promise<string | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ timeZone: persons.timeZone })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    return person?.timeZone ?? null;
  });
}

/**
 * Write one person's IANA time-zone setting. Lives here because
 * `candidate-profile.ts` is a registered owner of `persons` writes
 * (`CHOKE_WRITE_PROTECTION` stays unchanged). A setting, not profile
 * contract: `resume` is untouched and the profile version does NOT bump.
 * The value is `timeZoneSchema`-validated at this boundary (`null` clears —
 * back to device inference); an invisible person is one indistinguishable
 * refusal to avoid an existence oracle.
 */
export async function setPersonTimeZone(
  db: AnyDb,
  input: { personId: string; timeZone: string | null },
): Promise<void> {
  const timeZone = timeZoneSchema.nullable().parse(input.timeZone);
  await withTransaction(db, async (tx) => {
    const updated = UUID_PATTERN.test(input.personId)
      ? await tx
          .update(persons)
          .set({ timeZone, updatedAt: sql`now()` })
          .where(eq(persons.id, input.personId))
          .returning({ id: persons.id })
      : [];
    if (updated.length === 0) {
      throw new RangeError(`person ${input.personId} does not exist in the context's organization`);
    }
  });
}

/**
 * Read one person's interview lead-time setting. `null` when
 * unset — readers apply `DEFAULT_INTERVIEW_LEAD_TIME` — AND when the person
 * does not exist: indistinguishable, fail closed (no existence oracle).
 */
export async function getPersonInterviewLeadTime(
  db: AnyDb,
  personId: string,
): Promise<InterviewLeadTime | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({
        value: persons.interviewLeadTimeValue,
        unit: persons.interviewLeadTimeUnit,
      })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    if (person === undefined || person.value === null || person.unit === null) return null;
    return interviewLeadTimeSchema.parse({ value: person.value, unit: person.unit });
  });
}

/**
 * Write one person's interview lead-time setting. Lives here
 * because `candidate-profile.ts` is a registered owner of `persons` writes
 * (`CHOKE_WRITE_PROTECTION` stays unchanged). A setting, not profile
 * contract: `resume` is untouched and the profile version does NOT bump.
 * The pair is `interviewLeadTimeSchema`-validated at this boundary (`null`
 * clears — back to the product default); erasure is automatic with the
 * `persons` identity root (ADR-0068). An invisible person is one
 * indistinguishable refusal to avoid an existence oracle.
 */
export async function setPersonInterviewLeadTime(
  db: AnyDb,
  input: { personId: string; leadTime: InterviewLeadTime | null },
): Promise<void> {
  const leadTime = interviewLeadTimeSchema.nullable().parse(input.leadTime);
  await withTransaction(db, async (tx) => {
    const updated = UUID_PATTERN.test(input.personId)
      ? await tx
          .update(persons)
          .set({
            interviewLeadTimeValue: leadTime === null ? null : leadTime.value,
            interviewLeadTimeUnit: leadTime === null ? null : leadTime.unit,
            updatedAt: sql`now()`,
          })
          .where(eq(persons.id, input.personId))
          .returning({ id: persons.id })
      : [];
    if (updated.length === 0) {
      throw new RangeError(`person ${input.personId} does not exist in the context's organization`);
    }
  });
}

/**
 * Persist one person's explicit recipient locale. The setting is
 * schema-validated; it never changes the profile contract
 * or writes capture. Unknown ids refuse.
 */
export async function setPersonLocale(
  db: AnyDb,
  input: { personId: string; locale: SupportedLocale },
): Promise<void> {
  const locale = supportedLocaleSchema.parse(input.locale);
  await withTransaction(db, async (tx) => {
    const updated = UUID_PATTERN.test(input.personId)
      ? await tx
          .update(persons)
          .set({ locale, updatedAt: sql`now()` })
          .where(eq(persons.id, input.personId))
          .returning({ id: persons.id })
      : [];
    if (updated.length === 0) {
      throw new RangeError(`person ${input.personId} does not exist in the context's organization`);
    }
  });
}

/**
 * The person's saved locale (`persons.locale`) — the language the person
 * chose in their settings, which is the language their own agent reads
 * occupation names in (ADR-0237: the display name is the reader's-language
 * column). `null` when no row carries the id or the stored value is outside
 * the supported vocabulary; the caller owns the fallback (the MCP reader
 * falls to the connection's language). The pair of {@link setPersonLocale}.
 */
export async function getPersonLocale(
  db: AnyDb,
  input: { personId: string },
): Promise<SupportedLocale | null> {
  if (!UUID_PATTERN.test(input.personId)) return null;
  const [row] = await db
    .select({ locale: persons.locale })
    .from(persons)
    .where(eq(persons.id, input.personId))
    .limit(1);
  if (row === undefined) return null;
  const parsed = supportedLocaleSchema.safeParse(row.locale);
  return parsed.success ? parsed.data : null;
}

/**
 * Read the person's display name (`persons.name`) directly — the staff
 * shell's menu identity anchor and the staff account tab's name
 * prefill (the same string, so the row and the header never disagree).
 * Outside the `resume` contract:
 * a direct column read that never bumps the profile version, matching
 * {@link getPersonTimeZone}. `null` for a nameless person AND for a
 * missing one — indistinguishable and fail closed.
 */
export async function getPersonName(db: AnyDb, personId: string): Promise<string | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ name: persons.name })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    return person?.name ?? null;
  });
}

/**
 * Read when the person completed the first-run onboarding. `null`
 * when they have not onboarded yet (the redirect-guard chain keeps them in
 * the linear flow) AND when the person does not exist —
 * indistinguishable and fail closed, matching {@link getPersonTimeZone}.
 */
export async function getPersonOnboardedAt(db: AnyDb, personId: string): Promise<Date | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ onboardedAt: persons.onboardedAt })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    return person?.onboardedAt ?? null;
  });
}

/**
 * Mark the person as having completed the first-run onboarding. Lives HERE because `candidate-profile.ts` is a
 * registered owner of `persons` writes (`CHOKE_WRITE_PROTECTION` stays unchanged). A setting, not profile
 * contract: `resume` is untouched and the profile version does NOT bump, matching `setPersonTimeZone`.
 * Idempotent — the timestamp is set ONLY while `onboarded_at IS NULL`, so pressing "Go home" again keeps the
 * first-pass time (the `updated_at` column is deliberately untouched: this is a settings write, not a profile
 * edit). An invisible person is one indistinguishable refusal; an already-onboarded visible person is a silent
 * no-op, never a refusal. The first flip enqueues `agent:person_cycle` in the same transaction — completing
 * the flow is the person's own event, and their agent reacts to it; a repeated call writes nothing and wakes
 * nothing. Whether the profile carries enough material to actually run is the handler's no-run predicate to
 * judge, never this write's.
 */
export async function markPersonOnboarded(
  db: AnyDb,
  input: { personId: string },
  origin?: ProfileOrigin,
): Promise<void> {
  const commit = beginProfileCommit(db, origin);
  await withTransaction(db, async (tx) => {
    const visible = UUID_PATTERN.test(input.personId)
      ? await tx
          .select({ id: persons.id })
          .from(persons)
          .where(eq(persons.id, input.personId))
          .limit(1)
      : [];
    if (visible.length === 0) {
      throw new RangeError(`person ${input.personId} does not exist in the context's organization`);
    }
    // Idempotent: only the first pass writes the time. A concurrent second
    // pass simply matches zero rows and keeps the earlier timestamp.
    const update = tx
      .update(persons)
      .set({ onboardedAt: sql`now()` })
      .where(and(eq(persons.id, input.personId), sql`${persons.onboardedAt} IS NULL`));
    const observed = commit
      ? await update.returning({
          id: persons.id,
          resume: persons.resume,
          onboardedAt: persons.onboardedAt,
          writtenAt: writeTime,
        })
      : undefined;
    const flipped = observed ?? (await update.returning({ id: persons.id }));
    if (flipped.length) {
      const row = observed?.[0];
      if (commit && row) {
        // A separate statement sees the version committed by a writer we waited for.
        const [latest] = await tx
          .select({ version: profileVersions.version, versionId: profileVersions.id })
          .from(profileVersions)
          .where(eq(profileVersions.personId, row.id))
          .orderBy(desc(profileVersions.version))
          .limit(1);
        commit.record(
          {
            personId: row.id,
            version: latest?.version ?? 0,
            versionId: latest?.versionId ?? null,
            writtenAt: row.writtenAt,
          },
          row.resume,
          row.onboardedAt,
        );
      }
      await enqueueJobInTx(
        tx,
        PERSON_CYCLE_TASK,
        { personId: input.personId },
        { jobKey: personCycleJobKey(input.personId) },
      );
    }
  });
  commit?.announce();
}

/**
 * Read one person's avatar stored-object key. `null` when unset (the
 * initials chip) AND when the person does not exist — indistinguishable
 * and fail closed, matching {@link getPersonTimeZone}.
 */
export async function getPersonAvatarRef(db: AnyDb, personId: string): Promise<string | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ avatarRef: persons.avatarRef })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    return person?.avatarRef ?? null;
  });
}

/**
 * Swap one person's avatar stored-object key (`null` clears — back to the
 * initials chip) and return BOTH keys it replaced, so callers can reclaim
 * the old objects. Lives HERE because `candidate-profile.ts` is a registered
 * owner of `persons` writes (`CHOKE_WRITE_PROTECTION` stays unchanged). A
 * setting, not profile contract: `resume` is untouched and the profile
 * version does NOT bump, matching `setPersonTimeZone`. The read locks the
 * row (`FOR UPDATE`) inside the same transaction as the write, so the
 * previous keys are exactly the values this swap replaced — a concurrent
 * swap can never leak an unreturned key. An invisible person is one
 * indistinguishable refusal to avoid an existence oracle.
 *
 * The employer-display raster rides the swap (ADR-0158): every swap clears
 * `avatar_display_ref` in the SAME transaction (a display raster never
 * outlives the original it derives from), and a non-null new ref enqueues
 * `person_avatar:render_display` in-transaction — `jobKey` collapses rapid
 * re-uploads onto one pending render. A null set (removal) only clears:
 * there is nothing to render.
 */
export async function setPersonAvatarRef(
  db: AnyDb,
  input: { personId: string; avatarRef: string | null },
): Promise<{ previousRef: string | null; previousDisplayRef: string | null }> {
  const avatarRef = avatarRefSchema.nullable().parse(input.avatarRef);
  return await withTransaction(db, async (tx) => {
    const [person] = UUID_PATTERN.test(input.personId)
      ? await tx
          .select({ avatarRef: persons.avatarRef, avatarDisplayRef: persons.avatarDisplayRef })
          .from(persons)
          .where(eq(persons.id, input.personId))
          .limit(1)
          .for("update")
      : [];
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist in the context's organization`);
    }
    await tx
      .update(persons)
      .set({ avatarRef, avatarDisplayRef: null, updatedAt: sql`now()` })
      .where(eq(persons.id, input.personId));
    if (avatarRef !== null) {
      await enqueueJobInTx(
        tx,
        RENDER_AVATAR_DISPLAY_TASK,
        { personId: input.personId },
        {
          maxAttempts: RENDER_AVATAR_DISPLAY_MAX_ATTEMPTS,
          jobKey: `${RENDER_AVATAR_DISPLAY_TASK}:${input.personId}`,
        },
      );
    }
    return { previousRef: person.avatarRef, previousDisplayRef: person.avatarDisplayRef };
  });
}

/**
 * Read one person's avatar refs — the render worker's claim read (both
 * columns in ONE query, preserving the same-transaction pairing invariant:
 * a non-null `avatarDisplayRef` derives from THIS `avatarRef`). `null` when
 * the person does not exist (the worker stands down).
 */
export async function getPersonAvatarRefs(
  db: AnyDb,
  personId: string,
): Promise<{ avatarRef: string | null; avatarDisplayRef: string | null } | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ avatarRef: persons.avatarRef, avatarDisplayRef: persons.avatarDisplayRef })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    return person ?? null;
  });
}

/**
 * Read one person's employer-display avatar key (ADR-0158). The employer
 * read path takes THIS verb — never {@link getPersonAvatarRef} — so "an
 * employer surface presigns only the worker raster" stays visible at the
 * call site. `null` when unset AND when the person does not exist —
 * indistinguishable and fail closed, matching {@link getPersonAvatarRef}.
 */
export async function getPersonAvatarDisplayRef(
  db: AnyDb,
  personId: string,
): Promise<string | null> {
  if (!UUID_PATTERN.test(personId)) return null;
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ avatarDisplayRef: persons.avatarDisplayRef })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1);
    return person?.avatarDisplayRef ?? null;
  });
}

/**
 * The keyed batch sibling of {@link getPersonAvatarDisplayRef} (ADR-0100
 * bounded keyed shape, the {@link getPersonTokensByIds} pattern): person id →
 * `avatar_display_ref` for a whole surface's chips in ONE statement, reading
 * ONLY the worker raster's column — the ADR-0158 posture, applied to staff
 * chips too: no batch read path can reach `avatar_ref`. Unknown
 * ids are silently omitted (fail closed, same as the singular verb); a ref
 * can be `null` (no avatar / render pending). Empty input → empty map without
 * touching the DB; more than {@link CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS}
 * ids → `RangeError`.
 *
 * Also accepts a {@link Transaction} for composite reads.
 */
export async function getPersonAvatarDisplayRefsByIds(
  db: AnyDb | Transaction,
  personIds: readonly string[],
): Promise<Map<string, string | null>> {
  if (personIds.length > CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS) {
    throw new RangeError(
      `keyed fetch is bounded to ${CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS} ids (got ${personIds.length}); slice instead`,
    );
  }
  if (personIds.length === 0) return new Map();
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({ id: persons.id, avatarDisplayRef: persons.avatarDisplayRef })
      .from(persons)
      .where(inArray(persons.id, [...personIds]));
    return new Map(rows.map((row) => [row.id, row.avatarDisplayRef] as const));
  });
}

/**
 * Settle one render: store the worker raster's key, guarded against the
 * original moving mid-render. The `FOR UPDATE` read compares the CURRENT
 * `avatar_ref` to `expectedSourceRef` (the ref the worker rendered from) in
 * the same transaction as the write — on a mismatch nothing is written and
 * `{stale: true}` tells the worker to reclaim its own upload (the thumbnail
 * lane's lost-race posture). A missing person is the same indistinguishable
 * refusal as {@link setPersonAvatarRef}.
 */
export async function setPersonAvatarDisplayRef(
  db: AnyDb,
  input: { personId: string; expectedSourceRef: string; displayRef: string },
): Promise<{ stale: true } | { stale: false; previousDisplayRef: string | null }> {
  const displayRef = avatarRefSchema.parse(input.displayRef);
  const expectedSourceRef = avatarRefSchema.parse(input.expectedSourceRef);
  return await withTransaction(db, async (tx) => {
    const [person] = UUID_PATTERN.test(input.personId)
      ? await tx
          .select({ avatarRef: persons.avatarRef, avatarDisplayRef: persons.avatarDisplayRef })
          .from(persons)
          .where(eq(persons.id, input.personId))
          .limit(1)
          .for("update")
      : [];
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist in the context's organization`);
    }
    if (person.avatarRef !== expectedSourceRef) {
      return { stale: true };
    }
    await tx
      .update(persons)
      .set({ avatarDisplayRef: displayRef, updatedAt: sql`now()` })
      .where(eq(persons.id, input.personId));
    return { stale: false, previousDisplayRef: person.avatarDisplayRef };
  });
}

/** One person on the employer browse surface. */
export interface CandidateProfileListEntry {
  personId: string;
  /** Opaque `subject_token` — the impressions `itemRef`, never PII (ADR-0064). */
  personToken: string;
  name: string;
  /** The parsed canonical profile — callers apply the shared facet fold and the openToWork projection. */
  profile: CandidateProfile;
  updatedAt: Date;
}

/**
 * Person list for the employer browse surface:
 * ordered `updatedAt` desc with `id` tiebreak, each entry carrying the
 * parsed canonical profile so callers apply `matchesCandidateSearchFacets`
 * and the ADR-0084 openToWork intent projection without re-reading.
 * Read-only, no cap — the caller caps its display.
 *
 * Legacy (ADR-0100): this is an uncapped full scan that transfers and
 * Zod-parses every row. It has no production callers; the export remains as
 * the parity-test oracle. This small scan is
 * the executable specification of the legacy order and parse semantics the
 * pushdown reads must reproduce — the keyset-walk and facet-predicate
 * property parity tests fold over it,
 * and reimplementing it per test would let the oracle drift toward the
 * subject under test. Do not add callers: new list surfaces read through
 * the paged or keyed choke points (ADR-0100 reviewer policy; the web
 * loader carries a source-guard test).
 *
 * It also accepts a {@link Transaction} so a composite choke point can
 * run the read inside its transaction.
 */
export async function listCandidateProfiles(
  db: AnyDb | Transaction,
): Promise<CandidateProfileListEntry[]> {
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        id: persons.id,
        subjectToken: persons.subjectToken,
        name: persons.name,
        resume: persons.resume,
        updatedAt: persons.updatedAt,
      })
      .from(persons)
      .orderBy(desc(persons.updatedAt), persons.id);
    return rows.map((row) => ({
      personId: row.id,
      personToken: row.subjectToken,
      name: row.name,
      profile: candidateProfileSchema.parse(row.resume),
      updatedAt: row.updatedAt,
    }));
  });
}

/** Paged-list cursor reject: the token is not one this module minted. */
export class InvalidCursorError extends Error {
  override name = "InvalidCursorError";
  constructor() {
    super("invalid page cursor — restart from the first page");
  }
}

/**
 * Extensible SQL-pushed predicate set for {@link listCandidateProfilesPage}. Deliberately a named object (not
 * positional booleans) so facet predicates extend it without breaking callers.
 *
 * The facet predicates mirror the ADR-0100 search facets and the `candidateSearchFacetsSchema` keys
 * VERBATIM and push the exact `matchesCandidateSearchFacets` fold semantics into SQL — the fold stays the
 * parity oracle (see `candidate-profile-facets.property.integration.test.ts`). All provided predicates
 * AND-compose with each other and the keyset cursor. Case folding happens with PG
 * `lower()` on BOTH comparison sides (self-consistent by construction); parity with the JS `toLowerCase()` fold
 * is guaranteed over the documented property-corpus alphabet (ASCII + Kana/Kanji + Latin mixed case), not
 * exotic bicameral scripts — a documented caveat, not a behavior switch.
 */
export interface CandidateProfileListFilter {
  /**
   * Strict match on the stored `resume->>'openToWork'`: `true` returns only
   * explicitly open profiles, `false` only explicitly closed ones — a
   * profile without the field matches neither (the JS
   * `profile.openToWork === value` semantics, pushed down).
   */
  openToWork?: boolean;
  /**
   * Skill facet (all-of, normalized exact): every entry's name must be present in
   * `mw_normalized_skill_names(resume)` (migration 0075) after both sides fold through the shared
   * `normalizeSkillTerm` normalization — the column side in SQL, the facet parameters HERE before they bind.
   * A floored entry `{ name, minLevel }` additionally requires SOME same-normalized-name stored skill with
   * `proficiency.level >= minLevel` (an unrated skill never satisfies a floor) — the GIN containment still
   * prunes on the name, and the floor runs as an unindexed EXISTS residual over `resume->'skills'`.
   * Empty array → `RangeError` before any query (never a silent no-constraint).
   */
  skills?: readonly CandidateSkillFacetEntry[];
  /**
   * Desired-occupation facet (any-of over occupation numbers) via {@link desiredOccupationsContainAny} — the
   * same predicate the conditions surface's occupation axis runs, so the two reads can never split. Absent and
   * empty `desiredOccupations` are excluded (fail closed). Empty array → `RangeError`.
   */
  occupations?: readonly string[];
  /**
   * Office-frequency facet (inclusive range intersection on the 6-level scale) via
   * {@link desiredOfficeFrequencyIntersects} — the conditions surface's work-style predicate. An ABSENT
   * `desiredOfficeFrequency` matches (no preference = no constraint — the opposite polarity of occupations).
   */
  officeFrequency?: DesiredOfficeFrequency;
  /**
   * Per-currency desired-salary facet rows (conjunction) via {@link desiredSalariesOverlapFacetRow}: each row
   * must overlap the candidate's `desiredSalaries` row in that currency, and a candidate with no row in a
   * facet row's currency satisfies that row. Unindexed by design (selectivity rides the other facets, and
   * the browse page is capped). Empty array → `RangeError`.
   */
  desiredSalaries?: readonly CandidateSalaryFacetRow[];
  /**
   * Job-change-intent facet (any-of over the three-level scale), with the ADR-0084 fail-closed gate BUILT IN:
   * whose stored `openToWork` is `true` can match, and the gate is a constant SQL expression (never a bound
   * parameter) so the partial mobility index's predicate implication holds at plan time. Empty array →
   * `RangeError`.
   */
  mobility?: readonly MobilityLevel[];
  /**
   * Desired-location facet (any-overlap): `resume->'desiredLocations' ?|` the requested codes — an absent
   * field is SQL NULL and never matches (fail closed). Empty array → `RangeError`.
   */
  desiredLocation?: readonly string[];
  /**
   * Employment-types facet (any-of over the shared closed vocabulary) via
   * {@link desiredEmploymentTypesOverlap} — LENIENT on ABSENCE: an absent `desiredEmploymentTypes` matches
   * ("not limiting by employment type"); a present list is non-empty by contract and must intersect
   * the requested types. Empty array → `RangeError`.
   */
  employmentTypes?: readonly EmploymentType[];
  /**
   * Exclude self: `persons.id <> $id` — a discovery surface never shows the viewer their own card. Must be
   * UUID-shaped (`RangeError` otherwise — refuse before the database is touched, like an empty facet).
   */
  excludePersonId?: string;
  /**
   * Exclude org members who are not open to work: when `true`, a person with an `org_memberships` row is excluded
   * UNLESS their stored `openToWork` is `true` (`NOT EXISTS(membership) OR openToWork`). Non-members are never
   * affected, whatever their `openToWork` — this is hiring-team noise reduction, not an openToWork gate;
   * ADR-0091 staff-as-candidate stays intact (a member reappears the moment they opt in). `false` behaves like
   * absent: the OFF state must not add a predicate.
   */
  excludeClosedOrgMembers?: boolean;
}

/**
 * The filter-to-SQL translation: the single source of truth for the
 * pushed facet predicates, shared by {@link listCandidateProfilesPage} and
 * the planner-proof tests — an EXPLAIN over a fragment built here is proof
 * about the exact SQL production queries run, which is what keeps the index
 * expressions and the predicates mechanically agreeing.
 *
 * Throws `RangeError` when `skills`, `mobility`, or `desiredLocation` is an
 * empty array: an empty facet must never degrade into "no constraint" (the
 * same reason page limits are refused before the database is touched).
 */
export function candidateProfileFilterConditions(filter: CandidateProfileListFilter): SQL[] {
  const conditions: SQL[] = [];
  if (filter.openToWork !== undefined) {
    conditions.push(sql`(${persons.resume} ->> 'openToWork')::boolean = ${filter.openToWork}`);
  }
  if (filter.skills !== undefined) {
    if (filter.skills.length === 0) {
      throw new RangeError("skills filter must name at least one skill");
    }
    // The stored side folds in SQL (mw_normalize_skill_term inside
    // mw_normalized_skill_names, migration 0075); the wanted side folds HERE
    // through the shared normalizeSkillTerm before it binds — both sides one
    // definition each, parity pinned by the property corpus. Floored and
    // plain entries alike ride the GIN containment prune (one array, every
    // name); each floor then adds an EXISTS residual over the raw
    // `resume->'skills'` — unindexed by design (selectivity rides the name
    // prune), total over corrupt documents, and matching the fold's "any one
    // same-name entry at/above the floor". The level read is CASE-wrapped
    // (the migration-0075 posture): a bare typeof-guard AND-conjunct does
    // not guarantee evaluation order, and the cast must be provably
    // unreachable for a non-number level. One combined fragment, so every
    // caller keeps the one-axis shape.
    const containment = sql`mw_normalized_skill_names(${persons.resume}) @> ${sql.param(
      filter.skills.map((wanted) =>
        normalizeSkillTerm(typeof wanted === "string" ? wanted : wanted.name),
      ),
    )}::text[]`;
    const floors = filter.skills
      .filter(
        (wanted): wanted is Exclude<CandidateSkillFacetEntry, string> => typeof wanted !== "string",
      )
      .map(
        (wanted) =>
          sql`EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${persons.resume} -> 'skills') = 'array' THEN ${persons.resume} -> 'skills' ELSE '[]'::jsonb END) AS skill(entry) WHERE mw_normalize_skill_term(skill.entry ->> 'name') = ${normalizeSkillTerm(wanted.name)} AND CASE WHEN jsonb_typeof(skill.entry -> 'proficiency' -> 'level') = 'number' THEN (skill.entry -> 'proficiency' ->> 'level')::numeric >= ${wanted.minLevel} ELSE false END)`,
      );
    conditions.push(
      floors.length === 0 ? containment : sql`(${sql.join([containment, ...floors], sql` AND `)})`,
    );
  }
  if (filter.occupations !== undefined) {
    if (filter.occupations.length === 0) {
      throw new RangeError("occupations filter must name at least one occupation id");
    }
    const condition = desiredOccupationsContainAny(filter.occupations);
    // Non-empty input always yields a predicate; the undefined return only
    // covers the empty list refused above.
    if (condition !== undefined) conditions.push(condition);
  }
  if (filter.officeFrequency !== undefined) {
    conditions.push(
      desiredOfficeFrequencyIntersects({
        lo: officeFrequencyIndex(filter.officeFrequency.min),
        hi: officeFrequencyIndex(filter.officeFrequency.max),
      }),
    );
  }
  if (filter.desiredSalaries !== undefined) {
    if (filter.desiredSalaries.length === 0) {
      throw new RangeError("desiredSalaries filter must carry at least one row");
    }
    // Conjunction: one predicate per facet row, AND-composed with the rest.
    for (const row of filter.desiredSalaries) {
      conditions.push(desiredSalariesOverlapFacetRow(row));
    }
  }
  if (filter.mobility !== undefined) {
    if (filter.mobility.length === 0) {
      throw new RangeError("mobility filter must name at least one level");
    }
    // The openToWork gate is a CONSTANT expression (ADR-0084 fail-closed
    // semantics, not caller input) — also what lets the planner prove the
    // partial index predicate. The caller-facing `openToWork` filter above
    // stays the separate parameterized predicate it already is.
    conditions.push(
      sql`((${persons.resume} ->> 'openToWork')::boolean AND (${persons.resume} ->> 'mobility') = ANY(${sql.param([...filter.mobility])}::text[]))`,
    );
  }
  if (filter.desiredLocation !== undefined) {
    if (filter.desiredLocation.length === 0) {
      throw new RangeError("desiredLocation filter must name at least one region");
    }
    conditions.push(
      sql`(${persons.resume} -> 'desiredLocations') ?| ${sql.param([...filter.desiredLocation])}::text[]`,
    );
  }
  if (filter.employmentTypes !== undefined) {
    if (filter.employmentTypes.length === 0) {
      throw new RangeError("employmentTypes filter must name at least one type");
    }
    conditions.push(desiredEmploymentTypesOverlap(filter.employmentTypes));
  }
  if (filter.excludePersonId !== undefined) {
    if (!UUID_PATTERN.test(filter.excludePersonId)) {
      throw new RangeError("excludePersonId must be a UUID");
    }
    conditions.push(sql`${persons.id} <> ${filter.excludePersonId}::uuid`);
  }
  if (filter.excludeClosedOrgMembers === true) {
    // Membership in any organization via NOT EXISTS over org_memberships; the
    // openToWork override uses the jsonb equality — total over a corrupt
    // non-boolean value, exactly the JS `profile.openToWork === true`
    // semantics for schema-valid rows.
    conditions.push(
      sql`(NOT EXISTS (SELECT 1 FROM ${orgMemberships} WHERE ${orgMemberships.personId} = ${persons.id}) OR ${persons.resume} -> 'openToWork' = 'true'::jsonb)`,
    );
  }
  return conditions;
}

const desiredOccupationIdsInputSchema = z
  .array(z.uuid())
  .describe("Occupation IDs for the job (`occupations.id`) used in stored references.");

/**
 * Compare only occupation IDs so a name change cannot affect matching. Keep the OR of
 * JSON containment tests compatible with the GIN index and the opposite job filter
 * (ADR-0237). Omit the filter for an empty list.
 */
export function desiredOccupationsContainAny(occupationIds: readonly string[]): SQL | undefined {
  const ids = desiredOccupationIdsInputSchema.parse(occupationIds);
  if (ids.length === 0) return undefined;
  const arms = ids.map(
    (id) =>
      sql`${persons.resume} -> 'desiredOccupations' @> ${sql.param(
        JSON.stringify([{ id }]),
      )}::jsonb`,
  );
  return sql`(${sql.join(arms, sql` OR `)})`;
}

/**
 * The six-level office-frequency ordinal, lowered to SQL as
 * `officeFrequencyIndex`'s CASE expression over a TEXT expression (a level
 * name read off any JSONB — this module's `persons.resume` facet below, the
 * eligibility seam's per-row `mw_*_person.resume` alias in
 * `jobConditionRejectSql`). An out-of-vocabulary value yields NULL,
 * which makes every comparison unknown → the row does not match (fail-closed
 * on corrupt data, never a crash). The level list is the locked vocabulary,
 * so the ordinal and `officeFrequencyIndex` cannot drift apart.
 */
export function officeFrequencyOrdinalSql(value: SQL): SQL {
  const arms = OFFICE_FREQUENCY_LEVELS.map(
    (level, index) => sql`WHEN ${sql.param(level)} THEN ${sql.param(index)}::int`,
  );
  return sql`(CASE ${value} ${sql.join(arms, sql` `)} END)`;
}

/** The facet's own read of one end of `persons.resume -> desiredOfficeFrequency` as an ordinal. */
function desiredOfficeFrequencyEndSql(path: "min" | "max"): SQL {
  return officeFrequencyOrdinalSql(
    sql`${persons.resume} #>> ${sql.param(`{desiredOfficeFrequency,${path}}`)}`,
  );
}

const officeFrequencyRangeInputSchema = z
  .strictObject({ lo: z.int().min(0).max(5), hi: z.int().min(0).max(5) })
  .refine((range) => range.lo <= range.hi, { message: "lo must not exceed hi" })
  .describe("Inclusive ordinal range on the 6-level office-frequency scale (0 = remote_only).");

/**
 * "Does the candidate's accepted office-frequency range intersect this range?" One range-intersection predicate
 * covers both the actual posting range and the legacy `remote` enum's implied ranges (`full`→[0,1],
 * `hybrid`→[1,4], `none`→[5,5]). Reading the `officeFrequencyMatchesRemote` table backwards means a range ending
 * at `office_daily_remote_ok` does not intersect `none`.
 *
 * A candidate whose `desiredOfficeFrequency` is ABSENT matches (no preference). This is deliberately
 * the opposite behavior from the occupation axis because each axis follows its own shipped canon).
 */
export function desiredOfficeFrequencyIntersects(range: { lo: number; hi: number }): SQL {
  const parsed = officeFrequencyRangeInputSchema.parse(range);
  return sql`(${persons.resume} -> 'desiredOfficeFrequency' IS NULL OR (${desiredOfficeFrequencyEndSql(
    "min",
  )} <= ${sql.param(parsed.hi)}::int AND ${desiredOfficeFrequencyEndSql("max")} >= ${sql.param(
    parsed.lo,
  )}::int))`;
}

/**
 * "Does the candidate's desired-salary state satisfy this ONE per-currency facet row?" — the SQL lowering of
 * `resolveDesiredSalaryRows` + `desiredSalariesWithinFacetRow` (`@matchwire/schema`, the audited TS mirror;
 * predicate-alignment db-int tests pin SQL ≡ TS row by row): satisfied unless the `desiredSalaries` row in
 * the facet's currency exists AND fails the overlap — facet `[min ?? 0, max ?? ∞]` × candidate
 * `[min ?? max, max ?? min]`. No row in that currency, an empty list, and an absent list all mean no condition
 * (conversion does not exist) — the `jsonb_typeof` guard reads a missing or non-array value as "no rows", so
 * the semantics stay "no row = that facet row is satisfied".
 *
 * Unindexed by design: the salary axis rides the other facets' selectivity. Corrupt-JSONB posture: a
 * non-numeric string bound raises a `::numeric` cast error, while a bound-less row's NULL overlap verdict lets
 * the row escape the NOT EXISTS — that row states no condition (only a raw write can store either shape). One
 * further raw-only shape splits the twins: duplicate-currency rows make this NOT EXISTS quantify over ALL of
 * them while the TS mirror reads the first (`rows.find`) — unreachable through the choke points, whose
 * `rowCurrenciesAreUnique` refine guards every write. Input parses at the boundary
 * (`candidateSalaryFacetRowSchema`).
 */
export function desiredSalariesOverlapFacetRow(row: CandidateSalaryFacetRow): SQL {
  const parsed = candidateSalaryFacetRowSchema.parse(row);
  const rowValue = sql`occurrence.value`;
  const rowLow = sql`coalesce((${rowValue} ->> 'min')::numeric, (${rowValue} ->> 'max')::numeric)`;
  const rowHigh = sql`coalesce((${rowValue} ->> 'max')::numeric, (${rowValue} ->> 'min')::numeric)`;
  const rowOverlap = overlapConditions(rowLow, rowHigh, parsed);
  return sql`NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${persons.resume} -> 'desiredSalaries') = 'array' THEN ${persons.resume} -> 'desiredSalaries' ELSE '[]'::jsonb END) AS occurrence(value)
    WHERE ${rowValue} ->> 'currency' = ${sql.param(parsed.currency)}
      AND NOT (${rowOverlap})
  )`;
}

const employmentTypesInputSchema = z
  .array(employmentTypeSchema)
  .min(1)
  .describe("Employment-types facet input (any-of over the shared closed vocabulary).");

/**
 * Mirror `desiredEmploymentTypesWithinFacet`. An omitted list imposes no limit. A present
 * list must overlap. Empty arrays are invalid and must never behave like an omitted
 * preference.
 */
function desiredEmploymentTypesOverlap(types: readonly EmploymentType[]): SQL {
  const parsed = employmentTypesInputSchema.parse(types);
  return sql`(CASE WHEN jsonb_typeof(${persons.resume} -> 'desiredEmploymentTypes') = 'array' THEN (${persons.resume} -> 'desiredEmploymentTypes') ?| ${sql.param([...parsed])}::text[] ELSE true END)`;
}

/**
 * The overlap conjuncts of one salary facet row over a candidate row's `[low, high]`: only the bounds the
 * facet row actually carries participate — an absent facet `min` is 0 and an absent `max` is ∞, and against
 * non-negative candidate bounds those conjuncts are tautologies, so they are simply omitted. The schema
 * guarantees at least one bound.
 */
function overlapConditions(low: SQL, high: SQL, facetRow: CandidateSalaryFacetRow): SQL {
  const conjuncts: SQL[] = [];
  if (facetRow.max !== undefined)
    conjuncts.push(sql`${low} <= ${sql.param(facetRow.max)}::numeric`);
  if (facetRow.min !== undefined) {
    conjuncts.push(sql`${high} >= ${sql.param(facetRow.min)}::numeric`);
  }
  return sql.join(conjuncts, sql` AND `);
}

export interface ListCandidateProfilesPageInput {
  /** Page size, `1..100` — outside the range is a `RangeError`, never a silent clamp. */
  limit: number;
  /** Opaque continuation token from the previous page's `nextCursor`. */
  cursor?: string;
  filter?: CandidateProfileListFilter;
}

export interface CandidateProfilesPage {
  entries: CandidateProfileListEntry[];
  /** Continuation token, or `null` on the final page. */
  nextCursor: string | null;
}

/**
 * Boundary row carried by a page cursor. `updatedAt` is the Postgres TEXT
 * form (`updated_at::text`, µs precision) — NEVER a JS `Date`, whose ms
 * truncation would make the keyset comparison skip or repeat boundary rows.
 */
interface CursorPayload {
  updatedAt: string;
  id: string;
}
/**
 * Postgres ISO text form of a `timestamptz`: `YYYY-MM-DD HH:MM:SS[.ffffff]±TZ`.
 * Shared (package-internal) with the other keyset-paged readers — every
 * ADR-0100 cursor that carries a timestamptz boundary validates with this.
 */
export const PG_TIMESTAMPTZ_TEXT_PATTERN =
  /^\d{4,}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?[+-]\d{2}(:\d{2}(:\d{2})?)?$/;

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

/**
 * Decode + validate a cursor token; any shape failure is the typed
 * {@link InvalidCursorError} (a raw SQL/JSON error must never escape). A
 * syntactically valid but stale token is NOT rejected here — it
 * simply selects from that keyset position.
 */
function decodeCursor(cursor: string): CursorPayload {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new InvalidCursorError();
  }
  if (typeof parsed !== "object" || parsed === null) throw new InvalidCursorError();
  const { updatedAt, id } = parsed as { updatedAt?: unknown; id?: unknown };
  const hasCursorShapeFailure =
    typeof updatedAt !== "string" ||
    !PG_TIMESTAMPTZ_TEXT_PATTERN.test(updatedAt) ||
    typeof id !== "string" ||
    !UUID_PATTERN.test(id);
  if (hasCursorShapeFailure) {
    throw new InvalidCursorError();
  }
  return { updatedAt, id };
}

function isOutsidePageSizeRange(limit: number) {
  return !Number.isInteger(limit) || limit < 1 || limit > CANDIDATE_PROFILES_PAGE_MAX_LIMIT;
}

/**
 * The paged person list (ADR-0100): keyset pagination in
 * `(updated_at DESC, id ASC)` order — identical to
 * {@link listCandidateProfiles}, so a migrated surface sees the same
 * sequence — with `LIMIT` and every predicate applied in SQL and ONLY the
 * fetched rows Zod-parsed. Served by `persons_updated_at_id_idx`.
 * New list surfaces read through this (or the keyed
 * {@link getCandidateProfilesByIds}), never the legacy full scan.
 *
 * The continuation predicate is the OR form
 * `updated_at < $u OR (updated_at = $u AND id > $id)` — the sort mixes
 * directions, so a row-value comparison cannot express it. The cursor
 * carries the boundary row's `updated_at::text` (µs preserved; see
 * {@link CursorPayload}) and round-trips losslessly via `::timestamptz`.
 *
 * Also accepts a {@link Transaction} for composite reads.
 */
export async function listCandidateProfilesPage(
  db: AnyDb | Transaction,
  input: ListCandidateProfilesPageInput,
): Promise<CandidateProfilesPage> {
  const { limit, cursor, filter } = input;
  if (isOutsidePageSizeRange(limit)) {
    throw new RangeError("limit must be an integer in 1..100");
  }
  const boundary = cursor === undefined ? null : decodeCursor(cursor);
  // May throw RangeError (empty facet array) — deliberately BEFORE withTransaction,
  // so a refused filter never opens a transaction or touches the DB.
  const filterConditions = candidateProfileFilterConditions(filter ?? {});
  return await withTransaction(db, async (tx) => {
    const conditions: SQL[] = [...filterConditions];
    if (boundary !== null) {
      conditions.push(
        sql`(${persons.updatedAt} < ${boundary.updatedAt}::timestamptz OR (${persons.updatedAt} = ${boundary.updatedAt}::timestamptz AND ${persons.id} > ${boundary.id}::uuid))`,
      );
    }
    // limit + 1 probes for a next page without a second query; the extra
    // row is never parsed or returned.
    const rows = await tx
      .select({
        id: persons.id,
        subjectToken: persons.subjectToken,
        name: persons.name,
        resume: persons.resume,
        updatedAt: persons.updatedAt,
        updatedAtText: sql<string>`${persons.updatedAt}::text`,
      })
      .from(persons)
      .where(and(...conditions))
      .orderBy(desc(persons.updatedAt), persons.id)
      .limit(limit + 1)
      .catch((error: unknown) => {
        throw boundary !== null ? translateCursorCast(error) : error;
      });
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    return {
      entries: pageRows.map((row) => ({
        personId: row.id,
        personToken: row.subjectToken,
        name: row.name,
        profile: candidateProfileSchema.parse(row.resume),
        updatedAt: row.updatedAt,
      })),
      nextCursor:
        rows.length > limit && last !== undefined
          ? encodeCursor({ updatedAt: last.updatedAtText, id: last.id })
          : null,
    };
  });
}

/**
 * The filter-match total: one `SELECT count(*)` over exactly the
 * predicates {@link listCandidateProfilesPage} applies — both reads build
 * their WHERE from the shared {@link candidateProfileFilterConditions}, so
 * the total and the page can never disagree about what matches (the
 * ADR-0084 fail-closed mobility→openToWork gate included). The ADR-0100
 * bounded aggregate shape: O(matching set) in SQL, no row transfer, no
 * Zod parse. The total is
 * display-only in the result header; it never drives pagination (ADR-0100
 * rejects offset paging).
 *
 * Also accepts a {@link Transaction} for composite reads.
 */
export async function countCandidateProfiles(
  db: AnyDb | Transaction,
  filter: CandidateProfileListFilter = {},
): Promise<number> {
  // May throw RangeError (empty facet array) — deliberately BEFORE
  // withTransaction, so a refused filter never opens a transaction.
  const filterConditions = candidateProfileFilterConditions(filter);
  return await withTransaction(db, async (tx) => {
    const [row] = await tx
      .select({ count: sql<number>`count(*)::int` })
      .from(persons)
      .where(and(...filterConditions));
    return row?.count ?? 0;
  });
}

/**
 * Map a Postgres datetime-cast failure (codes 22007/22008, anywhere in the
 * error's `cause` chain — Drizzle wraps the pg error) to the typed
 * {@link InvalidCursorError}; anything else passes through. The cursor's
 * `::timestamptz` cast is the ONLY untrusted cast in the page query (the id
 * is regex-validated to uuid shape before casting), so a shape-valid but
 * semantically invalid timestamp (month 13, Feb 30, hour 25) refuses typed
 * instead of leaking a raw SQL error. Shared (package-internal) with the
 * other keyset-paged readers, same rationale.
 */
export function translateCursorCast(error: unknown): unknown {
  let current: unknown = error;
  while (current instanceof Error) {
    const { code } = current as { code?: unknown };
    if (code === PG_INVALID_DATETIME_FORMAT || code === PG_DATETIME_FIELD_OVERFLOW)
      return new InvalidCursorError();
    current = current.cause;
  }
  return error;
}

/** {@link getCandidateProfilesByIds} refuses more ids than this — a keyed fetch is for bounded sets; a caller wanting the corpus must page. */
export const CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS = 500;

/**
 * The bounded keyed fetch (ADR-0100): exactly
 * `WHERE id IN (…)`, same `(updated_at DESC, id ASC)`
 * order as the list reads, only fetched rows Zod-parsed. Unknown
 * ids are silently omitted — the
 * fail-closed behavior of {@link getPersonToken}. `[]` → `[]` without touching the DB; more
 * than {@link CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS} ids → `RangeError`.
 *
 * Also accepts a {@link Transaction} for composite reads.
 */
export async function getCandidateProfilesByIds(
  db: AnyDb | Transaction,
  personIds: readonly string[],
): Promise<CandidateProfileListEntry[]> {
  if (personIds.length > CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS) {
    throw new RangeError(
      `keyed fetch is bounded to ${CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS} ids (got ${personIds.length}); page instead`,
    );
  }
  if (personIds.length === 0) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        id: persons.id,
        subjectToken: persons.subjectToken,
        name: persons.name,
        resume: persons.resume,
        updatedAt: persons.updatedAt,
      })
      .from(persons)
      .where(inArray(persons.id, [...personIds]))
      .orderBy(desc(persons.updatedAt), persons.id);
    return rows.map((row) => ({
      personId: row.id,
      personToken: row.subjectToken,
      name: row.name,
      profile: candidateProfileSchema.parse(row.resume),
      updatedAt: row.updatedAt,
    }));
  });
}

/**
 * The minimal person-id → `subject_token` keyed projection uses the
 * ADR-0100 bounded keyed shape and the {@link listJobPostingSelectors}
 * projection rationale: plain columns only, no JSONB, no Zod parse. This is the
 * bridge a chunk-returning surface needs to log impressions (`itemRef` =
 * `subject_token`, never `persons.id` — ADR-0064) without hauling whole
 * profiles. Unknown ids are silently omitted from the
 * returned map — matching {@link getPersonToken}'s fail-closed behavior.
 * Empty input → empty map without touching the DB; more than
 * {@link CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS} ids → `RangeError`.
 *
 * Also accepts a {@link Transaction} for composite reads.
 */
export async function getPersonTokensByIds(
  db: AnyDb | Transaction,
  personIds: readonly string[],
): Promise<Map<string, string>> {
  if (personIds.length > CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS) {
    throw new RangeError(
      `keyed fetch is bounded to ${CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS} ids (got ${personIds.length}); slice instead`,
    );
  }
  if (personIds.length === 0) return new Map();
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({ id: persons.id, subjectToken: persons.subjectToken })
      .from(persons)
      .where(inArray(persons.id, [...personIds]));
    return new Map(rows.map((row) => [row.id, row.subjectToken] as const));
  });
}

/**
 * The `subject_token`-keyed sibling of {@link getCandidateProfilesByIds}
 * uses the ADR-0100 shape: exactly `WHERE subject_token IN (…)`,
 * same `(updated_at DESC, id ASC)` order, only fetched rows Zod-parsed.
 * Unknown tokens are silently omitted —
 * the fail-closed behavior of {@link hasPersonToken}. `[]` → `[]` without touching the DB; more
 * than {@link CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS} tokens → `RangeError`.
 *
 * Also accepts a {@link Transaction} for composite reads.
 */
export async function getCandidateProfilesByTokens(
  db: AnyDb | Transaction,
  subjectTokens: readonly string[],
): Promise<CandidateProfileListEntry[]> {
  if (subjectTokens.length > CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS) {
    throw new RangeError(
      `keyed fetch is bounded to ${CANDIDATE_PROFILE_KEYED_FETCH_MAX_IDS} tokens (got ${subjectTokens.length}); page instead`,
    );
  }
  if (subjectTokens.length === 0) return [];
  return await withTransaction(db, async (tx) => {
    const rows = await tx
      .select({
        id: persons.id,
        subjectToken: persons.subjectToken,
        name: persons.name,
        resume: persons.resume,
        updatedAt: persons.updatedAt,
      })
      .from(persons)
      .where(inArray(persons.subjectToken, [...subjectTokens]))
      .orderBy(desc(persons.updatedAt), persons.id);
    return rows.map((row) => ({
      personId: row.id,
      personToken: row.subjectToken,
      name: row.name,
      profile: candidateProfileSchema.parse(row.resume),
      updatedAt: row.updatedAt,
    }));
  });
}

/**
 * Normalize legacy mobility, language (ADR-0174), education (ADR-0176) and period
 * fields before parsing so an
 * unrelated edit can still save the document. Resolve overlapping locations, retain the
 * document's version and disable disclosure for intent that forbids it. Apply the write
 * limits to full imports and section updates. Older documents must remain readable even
 * if they exceed a current limit.
 */
function normalizeResumeForWrite(input: CandidateProfile): CandidateProfile {
  const parsed = candidateProfileWriteSchema.parse(
    normalizeLocationContainment(
      normalizePeriods(normalizeEducation(normalizeLanguages(normalizeMobility(input)))),
    ),
  );
  // The occupation strip (ADR-0237): a stored reference is the number alone.
  // A writer's display name is dropped here, after the parse, so the stored
  // document = parsed + stripped, and a re-save of the same numbers in another
  // language cannot move the match-relevant projection. The strip is the
  // schema's `withOccupationNumbersOnly` — the same function the self-export's
  // round-trip is defined on (ADR-0065), so what this choke keeps and what
  // that round-trip returns to can never be two definitions.
  return applyDerivedOpenToWork(withOccupationNumbersOnly(parsed));
}

// Validate the original length before folding whitespace (ADR-0188). Account
// closure only copies the existing identity, so it uses normalizeResumeForWrite directly.
function normalizeProfileForSave(input: CandidateProfile): CandidateProfile {
  const resume = normalizeResumeForWrite(input);
  const { name } = resume.basics;
  if (name === undefined) return resume;
  return { ...resume, basics: { ...resume.basics, name: personDisplayNameSchema.parse(name) } };
}

/**
 * THE profile write path for existing persons. In order:
 *
 * 1. {@link normalizeProfileForSave}: parse and normalize before storage. Only `saveIntent` refuses an
 *    explicitly contradictory `openToWork` input instead of normalizing it.
 * 2. In one `withTransaction` transaction, lock the person `FOR UPDATE`, verify `expectedVersion`, update the resume
 *    and denormalized name, then append `profile_versions` with `latest + 1`.
 *
 * The background work a save asks for (`profile-save-reactions.ts`) is enqueued in the same
 * transaction; see the module documentation. Identity email is deliberately outside this profile-save path.
 *
 * Also accepts a {@link Transaction} so `saveIntent` rides this choke point inside ITS transaction so the
 * profile save and the `availability_signals` echo commit or roll back together.
 */
export async function saveCandidateProfile(
  db: AnyDb | Transaction,
  input: SaveCandidateProfileInput,
  origin?: ProfileOrigin,
): Promise<{ version: number; resume: CandidateProfile }> {
  const commit = beginProfileCommit(db, origin);
  const saved = await writeCandidateProfile(db, input, commit);
  commit?.announce();
  return saved;
}

/** The outer writer retains this savepoint's transitions until its own transaction commits. */
export async function writeCandidateProfile(
  db: AnyDb,
  input: SaveCandidateProfileInput,
  commit: ReturnType<typeof beginProfileCommit>,
) {
  const resume = normalizeProfileForSave(input.resume);
  try {
    return await withTransaction(db, async (tx) => {
      const [person] = await tx
        .select({
          id: persons.id,
          resume: persons.resume,
          onboardedAt: persons.onboardedAt,
          stated: statedTermColumns,
        })
        .from(persons)
        .where(eq(persons.id, input.personId))
        .limit(1)
        .for("update");
      if (person === undefined) {
        throw new RangeError(
          `person ${input.personId} does not exist in the context's organization`,
        );
      }

      const latest = await latestVersion(tx, input.personId);
      if (latest !== input.expectedVersion) {
        throw new ProfileVersionConflictError(input.expectedVersion, latest);
      }
      // Every desired-occupation number must name a row (ADR-0237): after
      // the version check (a stale caller re-reads first, and its numbers
      // come along) and before any write, in this transaction.
      await requireOccupationRows(tx, { refs: resume.desiredOccupations ?? [] });

      // NOT NULL identity column: an absent name stores as "" (the
      // column's "not entered" spelling — never the email address).
      const name = resume.basics.name ?? "";

      const [stated] = await tx
        .update(persons)
        .set({
          resume,
          name,
          updatedAt: sql`now()`,
        })
        .where(eq(persons.id, input.personId))
        .returning(statedTermColumns);

      // The requirements_unmet lapse hook (ADR-0137): every profile write
      // funnels through this single point, so the scoped projection
      // comparison here observes ALL edit paths (web editor, sections/MCP,
      // intent and conditions saves). The one deliberate exception is the
      // nightly occupation merge's repoint (repointOccupationReferences in
      // occupations.ts): it replaces a merged-away occupation number with
      // the surviving one inside resume->'desiredOccupations' by raw SQL —
      // the same occupation under a new number, no edit by the person — so
      // no version, no lapse and no updated_at. Old row courtesy of the FOR
      // UPDATE lock; only a matching-relevant change lapses, in the same
      // transaction — an unrelated edit never re-admits a declined pair.
      const previous = candidateProfileSchema.parse(person.resume);
      if (personMatchProjection(previous) !== personMatchProjection(resume)) {
        await lapseMatchDeclinesForProfileChange(tx, input.personId);
      }

      const version = latest + 1;
      const insert = tx.insert(profileVersions).values({
        personId: input.personId,
        version,
        resume,
      });
      if (commit) {
        const [stamp] = await insert.returning({
          personId: profileVersions.personId,
          version: profileVersions.version,
          versionId: profileVersions.id,
          writtenAt: writeTime,
        });
        if (stamp) commit.record(stamp, resume, person.onboardedAt, previous);
      } else {
        await insert;
      }
      // The coordinator's record that a fact was written: every
      // profile door funnels through this one point, so a request settled
      // by this save — whichever door wrote it — lands one `written` row in
      // the same transaction. Reads nothing when no fact-bearing section
      // changed.
      await recordWrittenFacts(tx, { personId: input.personId, previous, resume });
      // What the save sets in motion — the reindex, the person's own
      // reaction cycle and the rest — is enqueued in this transaction by the
      // one module that owns those reactions, so the save and its enqueues
      // commit or roll back together, and every profile door (web editor,
      // sections/MCP, intent and conditions saves) is covered at this point.
      await enqueueProfileSaveReactions(tx, { personId: input.personId, previous, next: resume });
      // Last, because it can take the vocabulary lock (ADR-0155). At this
      // choke, so that a section save and a whole-document save both count
      // the names they add and the names they remove.
      await recountPersonTerms(tx, { before: person.stated, after: stated, resume });
      // Return the normalized document so callers that need
      // "what was actually stored" (e.g. the sections choke's diff) never
      // re-run the normalization pipeline themselves.
      return { version, resume };
    });
  } catch (error) {
    throw translateUniqueEmail(error);
  }
}

function parseProfileSections(handed: CandidateProfileSections) {
  const sections = candidateProfileSectionsSchema.safeParse(handed);
  if (!sections.success) {
    throw new ProfileSectionsInvalidError(sections.error);
  }
  return sections;
}

/**
 * Lock the person before checking the loaded version or computing an edit. A null edit
 * must leave versions and queued work unchanged. Employer settings cannot restrict the
 * candidate's own profile (ADR-0121). Require a name in replacement basics only if one is already
 * stored. Normalize periods and locations after merging, then drop salary rows whose
 * currency the location change invalidated. Validate the document and commit the save
 * and queued work together. Return both versions so callers can detect new skills
 * without rereading.
 */
export async function saveCandidateProfileSections(
  db: AnyDb | Transaction,
  input: SaveCandidateProfileSectionsInput,
  origin?: ProfileOrigin,
): Promise<SaveCandidateProfileSectionsResult> {
  const commit = beginProfileCommit(db, origin);
  const saved = await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id, resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1)
      .for("update");
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist in the context's organization`);
    }
    const latest = await latestVersion(tx, input.personId);
    // Only an edit may leave the version out: its merge base is the read above.
    const expected =
      input.edit === undefined ? input.expectedVersion : (input.expectedVersion ?? latest);
    if (latest !== expected) {
      throw new ProfileVersionConflictError(expected, latest);
    }
    const previous = candidateProfileSchema.parse(person.resume);
    // A copy: an edit that writes on what it was handed must not reach the
    // read every later step compares with.
    const handed =
      input.edit === undefined ? input.sections : input.edit(structuredClone(previous));
    if (handed === null) {
      return { personId: input.personId, version: latest, previous, resume: previous };
    }
    // The section boundary's own contract runs FIRST: callers hand
    // this choke raw JSON cast to the type (the web entry path), so the
    // sections schema is enforced here, not just at the MCP wire. Failures
    // are the same typed, zero-write field errors the merged parse reports.
    const { frameAnswer } = input;
    const sections = parseProfileSections(
      frameAnswer?.desiredOccupations === undefined
        ? handed
        : {
            ...handed,
            desiredOccupations: await resolveOrCreateOccupationRefs(tx, {
              refs: frameAnswer.desiredOccupations,
            }),
          },
    );
    // Replacing basics without a name would erase an existing one. Refuse before merging,
    // using the message the web app translates. A person who has never supplied a name
    // may still omit it.
    if (
      sections.data.basics !== undefined &&
      sections.data.basics.name === undefined &&
      (previous.basics.name ?? "").trim() !== ""
    ) {
      throw new ProfileSectionsInvalidError(
        new z.ZodError([
          {
            code: "custom",
            path: ["basics", "name"],
            message: BASICS_NAME_REQUIRED_MESSAGE,
            input: undefined,
          },
        ]),
      );
    }

    // The same WRITE schema the shared normalization stage applies, run here
    // first so a ceiling breach surfaces as a typed field error instead of the
    // raw parse throw the whole-document path reports. Period healing precedes
    // it so a merged document carrying stored start-only entries
    // saves as `current: true` instead of failing the completion rule, and
    // location-containment resolution folds a merged country+region
    // cohabitation to the country before the gate reads the list. Last, the
    // desired-locations edit prunes the desired-salary rows: a row
    // whose currency the PREVIOUS locations derived and the merged ones no
    // longer do falls, value and all, whichever door the write came through
    // (the web action sends already-pruned rows, so its pruning here is
    // idempotent; MCP `save_conditions` / `update_candidate_profile` relied
    // on nothing and left the row behind). On-demand rows stay.
    const merged = candidateProfileWriteSchema.safeParse(
      pruneSalaryRowsAfterLocationChange(
        previous.desiredLocations ?? [],
        normalizeLocationContainment(
          normalizePeriods(mergeProfileSections(previous, sections.data)),
        ),
      ),
    );
    if (!merged.success) {
      throw new ProfileSectionsInvalidError(merged.error);
    }
    if (frameAnswer !== undefined) {
      const field = FRAME_PREFERENCE[frameAnswer.axis];
      if (sections.data[field] === undefined) {
        throw new ProfileSectionsInvalidError(
          new z.ZodError([
            {
              code: "custom",
              path: [field],
              message: "Missing preference for frame answer",
              input: undefined,
            },
          ]),
        );
      }
      await requireFrameAnswerInTx(tx, person.id, frameAnswer.axis);
    }
    const { version, resume } = await writeCandidateProfile(
      tx,
      {
        personId: input.personId,
        resume: merged.data,
        expectedVersion: latest,
      },
      commit,
    );
    if (frameAnswer !== undefined) {
      await dismissFrameConsultation(tx, { personId: person.id, axis: frameAnswer.axis });
    }
    return { personId: input.personId, version, previous, resume };
  });
  commit?.announce();
  return saved;
}

/**
 * Create a person + their version-1 profile in ONE `withTransaction`
 * transaction (fresh `subject_token` by column
 * default). Same normalization stage ({@link normalizeProfileForSave}),
 * identity-email translation, and same-transaction reindex enqueue as
 * {@link saveCandidateProfile}.
 *
 * Also accepts a {@link Transaction}: `addOrgMember` rides this choke
 * point inside its transaction so
 * the person creation and the membership insert commit or roll back
 * together.
 */
export async function createCandidateProfile(
  db: AnyDb | Transaction,
  input: CreateCandidateProfileInput,
): Promise<{ personId: string; version: 1 }> {
  const resume = normalizeProfileForSave(input.resume);
  const identityEmail =
    input.identityEmail === undefined || input.identityEmail === null
      ? null
      : identityEmailSchema.parse(input.identityEmail);
  try {
    return await withTransaction(db, async (tx) => {
      // The same row check as the save path; a sign-up's empty document
      // carries no list and issues no statement.
      await requireOccupationRows(tx, { refs: resume.desiredOccupations ?? [] });
      const [person] = await tx
        .insert(persons)
        .values({
          // NOT NULL identity column: "" spells "not entered" (mirrors the
          // save path above).
          name: resume.basics.name ?? "",
          email: identityEmail,
          resume,
          ...(input.locale === undefined ? {} : { locale: input.locale }),
        })
        .returning({ id: persons.id });
      if (person === undefined) {
        throw new Error("person insert returned no row");
      }
      await tx.insert(profileVersions).values({
        personId: person.id,
        version: 1,
        resume,
      });
      // Enqueue inside the same transaction; see saveCandidateProfile.
      await enqueueJobInTx(tx, REINDEX_PERSON_TASK, { personId: person.id });
      return { personId: person.id, version: 1 as const };
    });
  } catch (error) {
    throw translateUniqueEmail(error);
  }
}

/**
 * Write the display name (ADR-0188) — the name-entry wrapper over
 * {@link saveCandidateProfile}, the ONE write of `persons.name` /
 * `resume.basics.name` for a surface that edits the name outside the
 * profile document (the staff account tab). The name is parsed through the
 * shared display-name contract (`personDisplayNameSchema`, the same one the
 * web action reads). In ONE transaction: lock the person, read the stored
 * document and version, set `basics.name`, and save through the profile
 * choke, exactly as every other writer — so the denormalized name, the
 * contract document, the version history, and the reindex all move together
 * (a separate UPDATE would be rolled back by the next profile
 * save). A blank name is refused (`RangeError`): a surface clears a name
 * through the profile document, never here. A missing person is the
 * choke's usual `RangeError`.
 */
export async function savePersonName(
  db: AnyDb | Transaction,
  input: { personId: string; name: string },
): Promise<{ version: number; name: string }> {
  if (input.name.trim() === "") {
    throw new RangeError("a display name needs at least one non-blank character");
  }
  const name = personDisplayNameSchema.parse(input.name);
  return await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ id: persons.id, resume: persons.resume })
      .from(persons)
      .where(eq(persons.id, input.personId))
      .limit(1)
      .for("update");
    if (person === undefined) {
      throw new RangeError(`person ${input.personId} does not exist in the context's organization`);
    }
    const stored = candidateProfileSchema.parse(person.resume);
    const { version } = await saveCandidateProfile(tx, {
      personId: input.personId,
      resume: { ...stored, basics: { ...stored.basics, name } },
      expectedVersion: await latestVersion(tx, input.personId),
    });
    return { version, name };
  });
}

/**
 * The latest profile version as a column of the statement that reads the
 * `persons` row (0 when there is no version row). A save writes the document
 * and the version row in one transaction, and under READ COMMITTED one
 * statement sees one snapshot, so a read taking both from this one statement
 * gets a pair from the same save. A second statement for the version could
 * see a save that committed after the first read the document, and that stale
 * document with the newer version would pass a save's version check. The save
 * path keeps {@link latestVersion}: it reads after taking the row lock that
 * every version writer holds.
 *
 * Every column is qualified by hand: a single-table select renders its
 * columns bare, and a bare `id` inside the subquery would bind to the version
 * table's own key.
 */
function personRowLatestVersion(): SQL<number> {
  const column = (table: ReturnType<typeof sql.identifier>, name: string) =>
    sql`${table}.${sql.identifier(name)}`;
  const versions = sql.identifier(getTableName(profileVersions));
  const person = sql.identifier(getTableName(persons));
  return sql<number>`(select coalesce(max(${column(versions, profileVersions.version.name)}), 0) from ${profileVersions} where ${column(versions, profileVersions.personId.name)} = ${column(person, persons.id.name)})`.mapWith(
    Number,
  );
}

/** Latest appended version for a person; 0 when no version row exists yet. */
async function latestVersion(tx: Transaction, personId: string): Promise<number> {
  const [row] = await tx
    .select({ latest: max(profileVersions.version) })
    .from(profileVersions)
    .where(eq(profileVersions.personId, personId));
  return row?.latest ?? 0;
}

/**
 * Map a `persons_email_unique` violation (anywhere in the error's
 * `cause` chain — Drizzle wraps the pg error) to the typed
 * {@link DuplicatePersonEmailError}; anything else passes through.
 */
function translateUniqueEmail(error: unknown): unknown {
  return isUniqueViolation(error, "persons_email_unique") ? new DuplicatePersonEmailError() : error;
}

/**
 * Return a person's candidate side to the state a seat-only staff member
 * has (ADR-0219): the profile becomes the identity-only document every
 * staff person carries (`basics.name` from `persons.name`, nothing else),
 * the version history restarts at 1, and the candidate-only settings on the
 * identity row — onboarding, the interview lead time — clear. Identity
 * (name, email, locale, time zone, avatar) is the person's, not the candidate
 * account's, and stays. Lives here because this module owns
 * `persons` and `profile_versions` writes. No reindex is paired: the close
 * sweeps the chunks, and an identity-only document has nothing to index.
 */
export async function resetCandidateProfileToIdentity(db: AnyDb, personId: string): Promise<void> {
  await withTransaction(db, async (tx) => {
    const [person] = await tx
      .select({ name: persons.name, stated: statedTermColumns })
      .from(persons)
      .where(eq(persons.id, personId))
      .limit(1)
      .for("update");
    if (person === undefined) {
      throw new RangeError(`person ${personId} does not exist`);
    }
    const resume = normalizeResumeForWrite({
      schemaVersion: CANDIDATE_PROFILE_VERSION,
      basics: person.name === "" ? {} : { name: person.name },
    });
    await tx
      .update(persons)
      .set({
        resume,
        onboardedAt: null,
        interviewLeadTimeValue: null,
        interviewLeadTimeUnit: null,
        updatedAt: sql`now()`,
      })
      .where(eq(persons.id, personId));
    await tx.delete(profileVersions).where(eq(profileVersions.personId, personId));
    await tx.insert(profileVersions).values({ personId, version: 1, resume });
    // Last, because it can take the vocabulary lock. The identity-only
    // document states none of these names (ADR-0155).
    await recountPersonTerms(tx, { before: person.stated });
  });
}
